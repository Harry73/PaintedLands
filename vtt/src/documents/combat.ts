/**
 * PaintedLandsCombat — 3-phase round lifecycle:
 * 1. Planning Phase (`turn: null, phase: "planning"`): nobody's turn yet. Combatants secretly lock in actions in
 *    Blind Round Planning. GM clicks "Reveal & Start Round" (or Next Turn) to enter Turn Order.
 * 2. Turn Order (`turn: 0..last, phase: "turns"`): Poise descending. Start of each turn ticks active Bleed effects.
 *    When the last combatant ends their turn (even if controlled by a non-GM player, via GM socket relay), the round
 *    finishes and transitions to Between Rounds.
 * 3. Between Rounds (`turn: null, phase: "between"`): grants the end-of-round `+5 * round` Poise ramp (clamped 0..100,
 *    guarded by `lastRampRound` so rewinding never double-grants) without re-rolling initiatives yet. The GM can make
 *    any Poise adjustments needed, then explicitly click "Open Round N+1 Planning" (`nextRound()`) to sync initiatives
 *    from everyone's current Poise and open the next round for planning.
 *
 * Also handles combat start (pre-combat Poise snapshot + armor/shield start modifiers), mid-combat join/leave, and
 * combat end (restore pre-combat Poise, clear tokens and `endsWithCombat` effects).
 */
import { SYSTEM_ID } from "../config.ts";
import { esc } from "../chat/html.ts";
import type { ActorUndoDelta, UndoRecord } from "../chat/undo.ts";
import type { CharacterModel } from "../data/actor.ts";
import type { PaintedLandsEffectModel } from "../data/effect.ts";
import { applyHitToActor } from "../effects/apply.ts";
import { clampPoise, roundEndPoiseGain } from "../rules/dice.ts";
import { applyTokenDelta } from "../rules/tokens.ts";
import { requestFinishRound } from "../socket.ts";
import {
    getOwnSubmittedPlan,
    gmPurgeCombatPlans,
    gmRevealRound,
    openCombatantPlanDialog,
    readyListOf,
} from "../apps/blind-planning.ts";
import { deleteExisting } from "./delete-existing.ts";

export type CombatPhase = "idle" | "planning" | "turns" | "between";

const finishRoundInFlight = new Set<string>();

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
    /** Set initiative to current Poise without firing spurious mid-round turn events. */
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
            const currentId = this.turn !== null ? this.combatant?.id ?? null : null;
            const updateOptions: Record<string, unknown> = { turnEvents: false };
            if (currentId) {
                // Keep turn pointing at the same active combatant if initiative re-sorts mid-round (e.g. late joiner).
                const projected = this.combatants.contents
                    .map((c) => ({
                        id: c.id!,
                        init: updates.find((u) => u._id === c.id)?.initiative ?? c.initiative ?? -Infinity,
                    }))
                    .sort((a, b) => b.init - a.init || (a.id > b.id ? 1 : -1));
                const nextIdx = projected.findIndex((p) => p.id === currentId);
                if (nextIdx >= 0) updateOptions.combatTurn = nextIdx;
            }
            await this.updateEmbeddedDocuments("Combatant", updates as never, updateOptions as never);
        }
        return this;
    }

    /** Sync all combatants' initiatives to their current Poise. */
    async syncPoiseInitiatives(): Promise<void> {
        const ids = this.combatants.map((c) => c.id).filter((id): id is string => Boolean(id));
        if (ids.length) await this.rollInitiative(ids);
    }

    /** Current phase of this combat encounter. */
    get phase(): CombatPhase {
        if (!this.started) return "idle";
        if (this.turn !== null) return "turns";
        const flags = (this.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
        return flags?.phase === "between" ? "between" : "planning";
    }

    /** Index of the next eligible combatant after `afterTurn` in the current round, or `null` if the round is done. */
    nextEligibleTurn(afterTurn: number): number | null {
        if (this.settings.skipDefeated) {
            for (let i = afterTurn + 1; i < this.turns.length; i++) {
                if (!this.turns[i].isDefeated) return i;
            }
            return null;
        }
        const next = afterTurn + 1;
        return next < this.turns.length ? next : null;
    }

    /** Snapshot pre-combat Poise, apply combat-start Poise/Token modifiers, sync Poise order, and enter Round 1 Planning. */
    override async startCombat(): Promise<this> {
        const seen = new Set<string>();
        for (const combatant of this.combatants) {
            const actor = combatant.actor as Actor.Implementation | null;
            if (!actor?.uuid || seen.has(actor.uuid)) continue;
            seen.add(actor.uuid);
            await applyCombatStartToActor(actor);
        }
        await this.syncPoiseInitiatives();
        return super.startCombat();
    }

    /**
     * Grant the end-of-round `+5 * endedRound` Poise ramp once per round (guarded by `lastRampRound` so rewinding and
     * re-advancing never double-grants) and post an undoable chat summary.
     */
    async applyRoundEndPoiseRamp(endedRound: number): Promise<void> {
        if (endedRound < 1) return;
        const flags = (this.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
        const lastRampRound = Number(flags?.lastRampRound ?? 0);
        if (endedRound <= lastRampRound) return;

        const gain = roundEndPoiseGain(endedRound);
        const gainedNames: string[] = [];
        const undoChanges: ActorUndoDelta[] = [];
        const seen = new Set<string>();

        for (const combatant of this.combatants) {
            const actor = combatant.actor as Actor.Implementation | null;
            if (!actor?.uuid || seen.has(actor.uuid)) continue;
            seen.add(actor.uuid);
            const sys = actor.system as unknown as CharacterModel;

            // Tick end-of-round DoT effects (e.g. Serrated Cleave 1d8) on living combatants before expiring round effects.
            if (sys.health.value > 0) {
                for (const effect of actor.allApplicableEffects()) {
                    if (!effect.active) continue;
                    const eorDmg = (effect.system as unknown as PaintedLandsEffectModel).endOfRoundDamageFormula?.trim();
                    if (!eorDmg) continue;
                    const roll = await new Roll(eorDmg).evaluate();
                    await applyHitToActor(actor, {
                        sourceName: `${effect.name} (${eorDmg} = ${roll.total})`,
                        damage: roll.total ?? 0,
                        bypassAC: true,
                        bypassDR: true,
                    });
                }
            }

            // Expire effects scheduled to end at the end of `endedRound` (e.g. "until the end of this/next round").
            const expiredIds = [...actor.effects]
                .filter((e) => {
                    const exp = (e.system as unknown as PaintedLandsEffectModel).expiresAtEndOfRound;
                    return exp !== null && exp !== undefined && exp <= endedRound;
                })
                .map((e) => e.id!)
                .filter(Boolean);
            if (expiredIds.length) await deleteExisting(actor, "ActiveEffect", expiredIds);

            const refreshedSys = actor.system as unknown as CharacterModel;
            if (refreshedSys.health.value <= 0) continue;
            const nextPoise = clampPoise(refreshedSys.poise.value + gain);
            const actualDelta = nextPoise - refreshedSys.poise.value;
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
                        <p>Living combatants gained <strong>+${gain} Poise</strong>:</p>
                        <p class="pl-round-roster">${gainedNames.map(esc).join(" · ")}</p>
                        <p class="pl-hint">Make any Poise adjustments needed, then open Round ${endedRound + 1} for planning.</p>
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
    }

    /**
     * Finish the current round and enter Between Rounds (`turn: null, phase: "between"`). Applies the end-of-round
     * Poise ramp without re-rolling initiatives yet so the GM can adjust Poise before opening the next round.
     */
    async finishRound(): Promise<this> {
        if (!this.started || !this.id || this.phase === "between" || finishRoundInFlight.has(this.id)) return this;
        finishRoundInFlight.add(this.id);
        try {
            await this.applyRoundEndPoiseRamp(this.round);
            await gmPurgeCombatPlans(this.id, this.round);
            await this.update({
                round: this.round,
                turn: null,
                [`flags.${SYSTEM_ID}.phase`]: "between",
                [`flags.${SYSTEM_ID}.readyList`]: [],
                [`flags.${SYSTEM_ID}.revealedPlans`]: [],
            } as never);
        } finally {
            finishRoundInFlight.delete(this.id);
        }
        return this;
    }

    /**
     * Open the next round for Planning (`round + 1, turn: null, phase: "planning"`):
     * 1. If the ending round's Poise ramp hasn't fired yet (e.g. GM clicked Next Round mid-round), apply it now.
     * 2. Re-roll / sync initiatives from everyone's current Poise (capturing any manual between-round adjustments).
     * 3. Advance into the next round's Planning Phase.
     */
    override async nextRound(): Promise<this> {
        const endedRound = this.round;
        if (endedRound >= 1) {
            await this.applyRoundEndPoiseRamp(endedRound);
            await this.syncPoiseInitiatives();
            await this.update({
                [`flags.${SYSTEM_ID}.phase`]: "planning",
                [`flags.${SYSTEM_ID}.readyList`]: [],
                [`flags.${SYSTEM_ID}.revealedPlans`]: [],
            } as never);
        }
        return super.nextRound();
    }

    /**
     * Advance through the round's phases:
     * - Planning -> turn 0 (GM only)
     * - Turn Order -> next eligible combatant, or Between Rounds when the last combatant finishes (relayed to GM for players)
     * - Between Rounds -> opens the next round for Planning (GM only)
     */
    override async nextTurn(): Promise<this> {
        if (this.round === 0) return this.startCombat();

        if (this.phase === "between") {
            if (!game.user?.isGM) {
                ui.notifications?.info("Waiting for the GM to open the next round for planning.");
                return this;
            }
            return this.nextRound();
        }

        if (this.phase === "planning") {
            if (!game.user?.isGM) {
                ui.notifications?.info("Waiting for the GM to start the round's turn order.");
                return this;
            }
            const firstTurn = this.nextEligibleTurn(-1);
            if (firstTurn === null) return this.finishRound();
            await this.update({
                round: this.round,
                turn: firstTurn,
                [`flags.${SYSTEM_ID}.phase`]: "turns",
            } as never);
            return this;
        }

        const nextIdx = this.nextEligibleTurn(this.turn ?? -1);
        if (nextIdx === null) {
            await requestFinishRound(this.id!);
            return this;
        }
        return super.nextTurn();
    }

    /** Step backward monotonically: Between -> last turn -> ... -> turn 0 -> Planning -> previous round's Between (or Round 0). */
    override async previousTurn(): Promise<this> {
        if (this.round === 0) return this;
        if (this.phase === "between") {
            if (!game.user?.isGM) return this;
            const lastTurn = this.turns.length > 0 ? this.turns.length - 1 : null;
            await this.update({
                round: this.round,
                turn: lastTurn,
                [`flags.${SYSTEM_ID}.phase`]: lastTurn === null ? "planning" : "turns",
            } as never);
            return this;
        }
        if (this.phase === "planning") {
            if (!game.user?.isGM) return this;
            if (this.round === 1) return this.previousRound();
            await this.update({
                round: this.round - 1,
                turn: null,
                [`flags.${SYSTEM_ID}.phase`]: "between",
            } as never);
            return this;
        }
        if (this.turn === 0) {
            if (!game.user?.isGM) return this;
            await this.update({
                round: this.round,
                turn: null,
                [`flags.${SYSTEM_ID}.phase`]: "planning",
            } as never);
            return this;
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
            const ctx = { round: this.round, turn: 0, skipped: false };
            await this._onStartTurn(this.combatant as never, ctx as never);
            const registry = (ActiveEffect as unknown as { registry?: { refresh?: (e: string, c: unknown) => Promise<void> } }).registry;
            if (registry?.refresh) await registry.refresh("turnStart", { ...ctx, combat: this });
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

    /** Combatants removed before combat ends get cleaned up (unless another combatant in this encounter shares the actor uuid). */
    protected override _onDeleteDescendantDocuments(
        ...args: Parameters<Combat["_onDeleteDescendantDocuments"]>
    ): void {
        super._onDeleteDescendantDocuments(...args);
        const [, collection, documents, , , userId] = args;
        if (collection !== "combatants" || !this.started || userId !== game.user?.id) return;
        const remainingActors = new Set([...this.combatants].map((c) => c.actor?.uuid).filter(Boolean));
        const cleaned = new Set<string>();
        const removed = documents as unknown as Combatant.Implementation[];
        void (async () => {
            for (const c of removed) {
                const actor = c.actor as Actor.Implementation | null;
                if (!actor?.uuid || remainingActors.has(actor.uuid) || cleaned.has(actor.uuid)) continue;
                cleaned.add(actor.uuid);
                await cleanupCombatEndForActor(actor);
            }
        })();
    }

    /** Restore pre-combat Poise, clear combat tokens, and strip combat-end effects when combat ends. */
    protected override _onDelete(options: never, userId: string): void {
        super._onDelete(options, userId);
        // Re-render open character sheets on all clients so Planning banners/buttons immediately flip back to Use.
        this.updateCombatantActors();
        if (!this.started || userId !== game.user?.id) return;
        void (async () => {
            const seen = new Set<string>();
            for (const combatant of this.combatants) {
                const actor = combatant.actor as Actor.Implementation | null;
                if (!actor?.uuid || seen.has(actor.uuid)) continue;
                seen.add(actor.uuid);
                await cleanupCombatEndForActor(actor);
            }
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

        // Expire effects that last "until the beginning of your next turn" (e.g. Guard, Retribution, Unbreakable, Backup Slice).
        const turnStartExpired = [...actor.effects]
            .filter((e) => (e.system as unknown as PaintedLandsEffectModel).expiresOnTurnStart)
            .map((e) => e.id!)
            .filter(Boolean);
        if (turnStartExpired.length) await deleteExisting(actor, "ActiveEffect", turnStartExpired);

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
    Hooks.on("combatStart" as never, ((combat: Combat, updateData: Record<string, unknown>) => {
        if (combat instanceof PaintedLandsCombat) {
            updateData.turn = null;
            updateData[`flags.${SYSTEM_ID}.phase`] = "planning";
        }
    }) as never);
    Hooks.on(
        "combatRound" as never,
        ((combat: Combat, updateData: Record<string, unknown>, options?: { direction?: number }) => {
            if (combat instanceof PaintedLandsCombat && options?.direction === 1) {
                updateData.turn = null;
                updateData[`flags.${SYSTEM_ID}.phase`] = "planning";
            }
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

        const readyList = readyListOf(combat);
        const readyIds = new Set(readyList.map((r) => r.combatantId));
        const readyCount = readyIds.size;
        const isGM = Boolean(game.user?.isGM);
        const phase = combat.phase;

        // 1. Header phase & GM controls bar (Sync / Reveal & Start / Open Round N+1 Planning)
        const bar = document.createElement("div");
        bar.className = "pl-tracker-bar";
        let showBar = false;

        if (phase === "between") {
            showBar = true;
            const badge = document.createElement("span");
            badge.className = "pl-badge";
            badge.textContent = `After Round ${combat.round}`;
            bar.appendChild(badge);

            if (isGM) {
                const nextBtn = document.createElement("button");
                nextBtn.type = "button";
                nextBtn.className = "pl-open-next-round pl-btn-use";
                nextBtn.dataset.plAction = "openNextRound";
                nextBtn.title = `Re-roll initiatives from current Poise and open Round ${combat.round + 1} for planning`;
                nextBtn.innerHTML = `<i class="fa-solid fa-play"></i> Open Round ${combat.round + 1} Planning`;
                nextBtn.addEventListener("click", (ev) => {
                    ev.preventDefault();
                    void combat.nextRound();
                });
                bar.appendChild(nextBtn);
            } else {
                const wait = document.createElement("span");
                wait.className = "pl-muted";
                wait.textContent = "Between rounds…";
                bar.appendChild(wait);
            }
        } else if (phase === "planning") {
            showBar = true;
            const badge = document.createElement("span");
            badge.className = "pl-badge pl-badge-warn";
            badge.textContent = `Planning · ${readyCount}/${combat.combatants.size}`;
            bar.appendChild(badge);

            if (isGM) {
                const actions = document.createElement("div");
                actions.className = "pl-tracker-actions";

                const syncBtn = document.createElement("button");
                syncBtn.type = "button";
                syncBtn.className = "pl-tracker-btn";
                syncBtn.dataset.plAction = "syncPoise";
                syncBtn.title = "Sync turn order to current Poise";
                syncBtn.innerHTML = `<i class="fa-solid fa-arrow-down-9-1"></i> Sync`;
                syncBtn.addEventListener("click", (ev) => {
                    ev.preventDefault();
                    void combat.syncPoiseInitiatives();
                });
                actions.appendChild(syncBtn);

                const revealBtn = document.createElement("button");
                revealBtn.type = "button";
                revealBtn.className = "pl-tracker-btn pl-btn-use";
                revealBtn.dataset.plAction = "revealRound";
                revealBtn.disabled = readyCount === 0;
                revealBtn.title = "Reveal all queued actions sorted by Poise and begin turn order";
                revealBtn.innerHTML = `<i class="fa-solid fa-eye"></i> Reveal &amp; Start`;
                revealBtn.addEventListener("click", (ev) => {
                    ev.preventDefault();
                    void gmRevealRound(combat);
                });
                actions.appendChild(revealBtn);

                bar.appendChild(actions);
            }
        } else if (phase === "turns" && isGM && readyCount > 0) {
            showBar = true;
            const badge = document.createElement("span");
            badge.className = "pl-badge";
            badge.textContent = `${readyCount} Queued`;
            bar.appendChild(badge);

            const revealBtn = document.createElement("button");
            revealBtn.type = "button";
            revealBtn.className = "pl-tracker-btn pl-btn-use";
            revealBtn.dataset.plAction = "revealRound";
            revealBtn.title = "Reveal queued actions without changing the current turn";
            revealBtn.innerHTML = `<i class="fa-solid fa-eye"></i> Reveal`;
            revealBtn.addEventListener("click", (ev) => {
                ev.preventDefault();
                void gmRevealRound(combat);
            });
            bar.appendChild(revealBtn);
        }

        if (showBar) header.appendChild(bar);

        // 2. Per-combatant Plan / Ready controls directly on each tracker row during Planning Phase only
        const showRowPlan = phase === "planning";
        const round = combat.round || 1;
        for (const li of root.querySelectorAll<HTMLElement>("li.combatant[data-combatant-id]")) {
            li.querySelectorAll(".pl-plan-btn, .pl-ready-pip").forEach((el) => el.remove());
            if (!showRowPlan) continue;

            const cid = li.dataset.combatantId;
            if (!cid) continue;
            const combatant = combat.combatants.get(cid) as Combatant.Implementation | undefined;
            if (!combatant) continue;
            const controls = li.querySelector<HTMLElement>(".combatant-controls");
            if (!controls) continue;

            const isReady = readyIds.has(cid);
            const canPlan = Boolean(isGM || combatant.actor?.isOwner);

            if (canPlan) {
                const ownText = isReady ? getOwnSubmittedPlan(combat.id!, round, cid) : "";
                const planBtn = document.createElement("button");
                planBtn.type = "button";
                planBtn.className = isReady ? "pl-plan-btn is-ready" : "pl-plan-btn";
                planBtn.dataset.plAction = "planCombatant";
                planBtn.dataset.combatantId = cid;
                planBtn.title = isReady
                    ? ownText
                        ? `Ready: ${ownText} (click to edit or clear)`
                        : "Ready (click to edit or clear)"
                    : `Plan ${combatant.name}'s secret action for Round ${round}`;
                planBtn.innerHTML = isReady ? `<i class="fa-solid fa-check"></i> Ready` : `Plan`;
                const stop = (ev: Event) => ev.stopPropagation();
                planBtn.addEventListener("pointerdown", stop);
                planBtn.addEventListener("dblclick", stop);
                planBtn.addEventListener("click", (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    void openCombatantPlanDialog(combat, combatant);
                });
                controls.prepend(planBtn);
            } else if (isReady) {
                const pip = document.createElement("span");
                pip.className = "pl-ready-pip";
                pip.title = `${combatant.name} is Ready`;
                pip.innerHTML = `<i class="fa-solid fa-check"></i>`;
                controls.prepend(pip);
            }
        }
    });
}
