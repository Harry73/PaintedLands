/**
 * PaintedLandsCombat:
 * - Turn order is Poise descending (highest Poise goes first; rollInitiative sets initiative = current Poise).
 * - On combat start (and when combatants join mid-combat): snapshots pre-combat Poise, applies combat-start Poise
 *   modifiers (Light Armor -10, Heavy Armor -15) and combat-start Tokens (Shield +1 Armor Token), and sets turn order.
 * - On nextRound (before super.nextRound selects turn 0): grants +5 * round Poise to living combatants (guarded by
 *   lastRampRound so rewinding/re-advancing never double-grants), re-syncs Poise initiatives BEFORE Foundry picks the
 *   next round's first combatant, clears blind-planning readyList, and posts an undoable round-ramp card.
 * - At start of turn: ticks any active Bleed effects on the acting combatant (bypassing AC and hit DR).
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

    /** Snapshot pre-combat Poise, apply combat-start Poise/Token modifiers, and set turn order before Round 1. */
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
     * Advance to the next round:
     * 1. Apply the end-of-round +5 * round Poise ramp once per round (guarded by lastRampRound so Next -> Prev -> Next
     *    never double-grants).
     * 2. Re-sync Poise initiatives BEFORE super.nextRound() so Foundry selects turn 0 from the new Poise order instead
     *    of preserving the previous round's first combatant and skipping whoever rose to the top.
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

            // Re-sort initiatives BEFORE super.nextRound() chooses turn = 0 for the new round!
            await this.syncPoiseInitiatives();
        }
        return super.nextRound();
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
        const combatant = args[0];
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

/** Register Combat Tracker UI integration (Blind Planning button). */
export function registerCombatHooks(): void {
    Hooks.on("renderCombatTracker", (_app: unknown, html: HTMLElement) => {
        const root = html instanceof HTMLElement ? html : (html as unknown as [HTMLElement])[0];
        if (!root || root.querySelector(".pl-open-planning")) return;
        const header = root.querySelector(".combat-tracker-header .encounter-controls, .combat-tracker-header");
        if (!header) return;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pl-open-planning";
        btn.title = "Open Blind Round Planning";
        btn.innerHTML = `<i class="fa-solid fa-eye-slash"></i> Plan Round`;
        btn.addEventListener("click", () => {
            void import("../apps/blind-planning.ts").then(({ openBlindPlanning }) => openBlindPlanning());
        });
        header.appendChild(btn);
    });
}
