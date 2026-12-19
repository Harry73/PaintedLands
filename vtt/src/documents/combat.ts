/**
 * PaintedLandsCombat:
 * - Turn order is Poise descending (highest Poise goes first; rollInitiative sets initiative = current Poise).
 * - Every round begins in a Planning Phase (`turn === null`, nobody's turn yet) so combatants can secretly lock in
 *   their actions in Blind Round Planning before turn order starts. Clicking "Reveal & Start Round" (or Next Turn)
 *   begins turn 0 with the highest-Poise combatant.
 * - On combat start (and when combatants join mid-combat): snapshots pre-combat Poise, applies combat-start Poise
 *   modifiers (Light Armor -10, Heavy Armor -15) and combat-start Tokens (Shield +1 Armor Token), and sets turn order.
 * - On nextRound: grants +5 * round Poise to living combatants (clamped 0..100 and guarded by lastRampRound so
 *   rewinding/re-advancing never double-grants), re-syncs Poise initiatives, clears blind-planning readyList, posts an
 *   undoable round-ramp card, and enters the next round's Planning Phase (`turn === null`).
 * - At start of turn: ticks any active Bleed effects on the acting combatant (bypassing AC and hit DR), skipped while
 *   still in Planning Phase.
 * - On combat end (or when a combatant leaves mid-combat): restores pre-combat Poise, clears all Accuracy & Armor
 *   Tokens, and removes endsWithCombat effects.
 */
import { SYSTEM_ID } from "../config.ts";
import { esc } from "../chat/html.ts";
import type { ActorUndoDelta, UndoRecord } from "../chat/undo.ts";
import type { CharacterModel } from "../data/actor.ts";
import type { PaintedLandsEffectModel } from "../data/effect.ts";
import { applyHitToActor } from "../effects/apply.ts";
import { clampPoise, roundEndPoiseGain } from "../rules/dice.ts";
import { applyTokenDelta } from "../rules/tokens.ts";
import { deleteExisting } from "./delete-existing.ts";

async function applyCombatStartToActor(actor: Actor.Implementation): Promise<void> {
    const sys = actor.system as unknown as CharacterModel;
    if (sys.poise.preCombat !== null && sys.poise.preCombat !== undefined) return;

    const update: Record<string, unknown> = {
        "system.poise.preCombat": sys.poise.value,
    };
    if (sys.combatStartPoiseMod) {
        update["system.poise.value"] = clampPoise(sys.poise.value + sys.combatStartPoiseMod);
    }
    if (sys.combatStartAccuracyTokens || sys.combatStartArmorTokens) {
        const res = applyTokenDelta(sys.tokens, sys.combatStartAccuracyTokens, sys.combatStartArmorTokens);
        update["system.tokens.accuracy"] = res.next.accuracy;
        update["system.tokens.armor"] = res.next.armor;
        if (res.capped) {
            ui.notifications?.info(`${actor.name}'s combat-start tokens were capped at 3 total.`);
        }
    }
    await actor.update(update as never);
}

async function cleanupCombatEndForActor(actor: Actor.Implementation): Promise<void> {
    const sys = actor.system as unknown as CharacterModel;
    const update: Record<string, unknown> = {
        "system.tokens.accuracy": 0,
        "system.tokens.armor": 0,
    };
    if (sys.poise.preCombat !== null && sys.poise.preCombat !== undefined) {
        update["system.poise.value"] = clampPoise(sys.poise.preCombat);
        update["system.poise.preCombat"] = null;
    }
    await actor.update(update as never);

    const ending = [...actor.effects]
        .filter((e) => (e.system as unknown as PaintedLandsEffectModel).endsWithCombat)
        .map((e) => e.id!)
        .filter(Boolean);
    if (ending.length) await deleteExisting(actor, "ActiveEffect", ending);
}

export class PaintedLandsCombat extends Combat {
    /** Set initiative to current Poise for the given combatants. */
    override async rollInitiative(ids: string | string[], _options?: unknown): Promise<this> {
        const list = Array.isArray(ids) ? ids : [ids];
        const updates: { _id: string; initiative: number }[] = [];
        for (const id of list) {
            const combatant = this.combatants.get(id);
            const actor = combatant?.actor as Actor.Implementation | null;
            if (!combatant || !actor) continue;
            const sys = actor.system as unknown as CharacterModel;
            updates.push({ _id: id, initiative: sys.poise.value });
        }
        if (updates.length) {
            await this.updateEmbeddedDocuments("Combatant", updates as never);
        }
        return this;
    }

    /** Sync all combatants' initiatives to their current Poise. */
    async syncPoiseInitiatives(): Promise<void> {
        const ids = this.combatants.map((c) => c.id).filter((id): id is string => Boolean(id));
        if (ids.length) await this.rollInitiative(ids);
    }

    /** True when the combat has started and the current round is in its Planning Phase (nobody's turn yet). */
    get isPlanningPhase(): boolean {
        return this.started && this.turn === null;
    }

    /** Snapshot pre-combat Poise, apply combat-start Poise/Token modifiers, sync Poise order, and enter Round 1 Planning. */
    override async startCombat(): Promise<this> {
        const seen = new Set<string>();
        for (const combatant of this.combatants) {
            const actor = combatant.actor as Actor.Implementation | null;
            if (!actor || !actor.id || seen.has(actor.id)) continue;
            seen.add(actor.id);
            await applyCombatStartToActor(actor);
        }
        await this.syncPoiseInitiatives();
        return super.startCombat();
    }

    /**
     * Advance to the next round's Planning Phase (`turn: null`):
     * 1. Apply the end-of-round +5 * round Poise ramp once per round (guarded by lastRampRound so Next -> Prev -> Next
     *    never double-grants).
     * 2. Re-sync Poise initiatives so the tracker shows the new round's Poise order during Planning.
     */
    override async nextRound(): Promise<this> {
        const endedRound = this.round;
        if (endedRound >= 1) {
            const flags = (this.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
            const lastRampRound = Number(flags?.lastRampRound ?? 0);

            if (endedRound > lastRampRound) {
                const gain = roundEndPoiseGain(endedRound);
                const gainedNames: string[] = [];
                const undoChanges: ActorUndoDelta[] = [];
                const seen = new Set<string>();

                for (const combatant of this.combatants) {
                    const actor = combatant.actor as Actor.Implementation | null;
                    if (!actor || !actor.id || seen.has(actor.id)) continue;
                    seen.add(actor.id);
                    const sys = actor.system as unknown as CharacterModel;
                    if (sys.health.value <= 0) continue;
                    const nextPoise = clampPoise(sys.poise.value + gain);
                    const actualDelta = nextPoise - sys.poise.value;
                    if (actualDelta !== 0) {
                        await actor.update({ "system.poise.value": nextPoise } as never);
                        undoChanges.push({ actorUuid: actor.uuid!, poiseDelta: actualDelta });
                    }
                    gainedNames.push(`${combatant.name} (${nextPoise})`);
                }

                await this.update({
                    [`flags.${SYSTEM_ID}.lastRampRound`]: endedRound,
                    [`flags.${SYSTEM_ID}.readyList`]: [],
                } as never);

                if (gainedNames.length) {
                    const undo: UndoRecord = { actorChanges: undoChanges };
                    const html = `
                        <div class="pl-card pl-round-card">
                            <header class="pl-card-header">
                                <span class="pl-card-title">End of Round ${endedRound}</span>
                                <span class="pl-badge pl-badge-gain">+${gain} Poise</span>
                            </header>
                            <div class="pl-card-body">
                                <p>Living combatants gained <strong>+${gain} Poise</strong> and turn order updated:</p>
                                <p class="pl-round-roster">${gainedNames.map(esc).join(" · ")}</p>
                            </div>
                            <footer class="pl-card-footer pl-footer-right">
                                <button type="button" class="pl-btn pl-btn-undo" data-action="undo" title="Undo round Poise gain">
                                    <i class="fa-solid fa-rotate-left"></i>
                                </button>
                            </footer>
                        </div>
                    `;
                    await ChatMessage.create({
                        content: html,
                        flags: { [SYSTEM_ID]: { undo } },
                    } as never);
                }
            } else {
                await this.update({ [`flags.${SYSTEM_ID}.readyList`]: [] } as never);
            }

            await this.syncPoiseInitiatives();
        }
        return super.nextRound();
    }

    /** Stepping back from turn 0 returns to this round's Planning Phase; stepping back from Planning goes to the previous round. */
    override async previousTurn(): Promise<this> {
        if (this.round === 0) return this;
        if (this.turn === 0) {
            await this.update({ round: this.round, turn: null } as never);
            return this;
        }
        if (this.turn === null) {
            return this.previousRound();
        }
        return super.previousTurn();
    }

    /**
     * Foundry core checks `previous.turn < current.turn` for same-round turn advancement. In JS `null < 0` is false,
     * so leaving Planning (`turn === null`) for turn 0 skips `_onStartTurn` unless we trigger it here.
     */
    protected override async _manageTurnEvents(): Promise<void> {
        const prevRound = this.previous?.round;
        const prevTurn = this.previous?.turn;
        await super._manageTurnEvents();
        if (
            game.user?.isActiveGM &&
            this.started &&
            prevRound === this.round &&
            prevTurn === null &&
            this.turn === 0 &&
            this.combatant
        ) {
            await this._onStartTurn(this.combatant as never, { round: this.round, turn: 0, skipped: false } as never);
        }
    }

    /** Late joiners added mid-combat still get their pre-combat snapshot, armor/shield start effects, and Poise initiative. */
    protected override _onCreateDescendantDocuments(
        ...args: Parameters<Combat["_onCreateDescendantDocuments"]>
    ): void {
        super._onCreateDescendantDocuments(...args);
        const [, collection, documents, , , userId] = args;
        if (collection !== "combatants" || !this.started || userId !== game.user?.id) return;
        const combatants = documents as unknown as Combatant.Implementation[];
        void (async () => {
            const ids: string[] = [];
            for (const c of combatants) {
                const actor = c.actor as Actor.Implementation | null;
                if (actor) await applyCombatStartToActor(actor);
                if (c.id) ids.push(c.id);
            }
            if (ids.length) await this.rollInitiative(ids);
        })();
    }

    /** Combatants removed before combat ends get cleaned up (unless another combatant in this encounter shares the actor). */
    protected override _onDeleteDescendantDocuments(
        ...args: Parameters<Combat["_onDeleteDescendantDocuments"]>
    ): void {
        super._onDeleteDescendantDocuments(...args);
        const [, collection, documents, , , userId] = args;
        if (collection !== "combatants" || !this.started || userId !== game.user?.id) return;
        const remainingActors = new Set([...this.combatants].map((c) => c.actor?.id).filter(Boolean));
        const cleaned = new Set<string>();
        const removed = documents as unknown as Combatant.Implementation[];
        void (async () => {
            for (const c of removed) {
                const actor = c.actor as Actor.Implementation | null;
                if (!actor?.id || remainingActors.has(actor.id) || cleaned.has(actor.id)) continue;
                cleaned.add(actor.id);
                await cleanupCombatEndForActor(actor);
            }
        })();
    }

    /** Restore pre-combat Poise, clear combat tokens, and strip combat-end effects when combat ends. */
    protected override _onDelete(options: never, userId: string): void {
        super._onDelete(options, userId);
        if (!this.started || userId !== game.user?.id) return;
        void (async () => {
            const seen = new Set<string>();
            for (const combatant of this.combatants) {
                const actor = combatant.actor as Actor.Implementation | null;
                if (!actor || !actor.id || seen.has(actor.id)) continue;
                seen.add(actor.id);
                await cleanupCombatEndForActor(actor);
            }
            const { gmPurgeCombatPlans } = await import("../apps/blind-planning.ts");
            await gmPurgeCombatPlans(this.id!);
        })();
    }

    protected override async _onStartTurn(...args: Parameters<Combat["_onStartTurn"]>): Promise<void> {
        await super._onStartTurn(...args);
        const [combatant, context] = args as [Combatant.Implementation | undefined, { skipped?: boolean } | undefined];
        // Do not tick Bleed while in Planning Phase (turn === null) or for Foundry's synthetic skipped turn-0 interval.
        if (this.turn === null || context?.skipped) return;
        const actor = combatant?.actor as Actor.Implementation | null;
        if (!actor) return;

        for (const effect of actor.allApplicableEffects()) {
            if (!effect.active) continue;
            const bleed = (effect.system as unknown as PaintedLandsEffectModel).bleedFormula?.trim();
            if (!bleed) continue;
            const roll = await new Roll(bleed).evaluate();
            await applyHitToActor(actor, {
                sourceName: `${effect.name} (${bleed} = ${roll.total})`,
                damage: roll.total ?? 0,
                bypassAC: true,
                bypassDR: true,
            });
        }
    }
}

/** Register Combat lifecycle & Tracker UI hooks (Planning Phase entry + Blind Planning bar). */
export function registerCombatHooks(): void {
    // Enter every round in Planning Phase (`turn: null`, nobody's turn yet) until Reveal Round or Next Turn begins turns.
    Hooks.on("combatStart" as never, ((combat: Combat, updateData: { round?: number; turn?: number | null }) => {
        if (combat instanceof PaintedLandsCombat) updateData.turn = null;
    }) as never);
    Hooks.on(
        "combatRound" as never,
        ((combat: Combat, updateData: { round?: number; turn?: number | null }, options?: { direction?: number }) => {
            if (combat instanceof PaintedLandsCombat && options?.direction === 1) updateData.turn = null;
        }) as never,
    );

    Hooks.on("renderCombatTracker", (app: { viewed?: Combat | null }, html: HTMLElement) => {
        const root = html instanceof HTMLElement ? html : (html as unknown as [HTMLElement])[0];
        if (!root) return;
        const header = root.querySelector(".combat-tracker-header");
        if (!header) return;
        header.querySelector(".pl-tracker-bar")?.remove();

        const combat = app?.viewed as PaintedLandsCombat | null;
        if (!combat) return;

        const bar = document.createElement("div");
        bar.className = "pl-tracker-bar";

        if (combat.started && combat.turn === null) {
            const flags = (combat.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
            const readyCount = Array.isArray(flags?.readyList) ? flags.readyList.length : 0;
            const badge = document.createElement("span");
            badge.className = "pl-badge pl-badge-warn";
            badge.textContent = `Planning · ${readyCount}/${combat.combatants.size} Ready`;
            bar.appendChild(badge);
        }

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pl-open-planning";
        btn.title = "Open Blind Round Planning";
        btn.innerHTML = `<i class="fa-solid fa-eye-slash"></i> Plan Round`;
        btn.addEventListener("click", () => {
            void import("../apps/blind-planning.ts").then(({ openBlindPlanning }) => openBlindPlanning());
        });
        bar.appendChild(btn);

        header.appendChild(bar);
    });
}
