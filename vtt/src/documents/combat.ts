/**
 * PaintedLandsCombat:
 * - Turn order is Poise descending (highest Poise goes first; rollInitiative sets initiative = current Poise).
 * - On combat start: snapshots each combatant's pre-combat Poise.
 * - At end of round R: grants +5 * R Poise to every living combatant, syncs initiatives, clears blind-planning ready list.
 * - At start of turn: ticks any active Bleed effects on the acting combatant.
 * - On combat end: restores pre-combat Poise, clears all Accuracy & Armor Tokens, removes endsWithCombat effects.
 */
import { SYSTEM_ID } from "../config.ts";
import { esc } from "../chat/html.ts";
import type { CharacterModel } from "../data/actor.ts";
import type { PaintedLandsEffectModel } from "../data/effect.ts";
import { applyHitToActor } from "../effects/apply.ts";
import { roundEndPoiseGain } from "../rules/dice.ts";
import { deleteExisting } from "./delete-existing.ts";

export class PaintedLandsCombat extends Combat {
    /** Set initiative to current Poise for the given combatants (or all combatants). */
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

    /** Snapshot pre-combat Poise, apply combat-start Poise modifiers (e.g. Heavy Armor -15), and set Poise turn order. */
    override async startCombat(): Promise<this> {
        for (const combatant of this.combatants) {
            const actor = combatant.actor as Actor.Implementation | null;
            if (!actor) continue;
            const sys = actor.system as unknown as CharacterModel;
            const update: Record<string, unknown> = {};
            if (sys.poise.preCombat === null || sys.poise.preCombat === undefined) {
                update["system.poise.preCombat"] = sys.poise.value;
                if (sys.combatStartPoiseMod) {
                    update["system.poise.value"] = sys.poise.value + sys.combatStartPoiseMod;
                }
            }
            if (Object.keys(update).length) {
                await actor.update(update as never);
            }
        }
        await this.syncPoiseInitiatives();
        return super.startCombat();
    }

    /** Restore pre-combat Poise, clear combat tokens, and strip combat-end effects when combat ends. */
    protected override _onDelete(options: never, userId: string): void {
        super._onDelete(options, userId);
        if (!this.started || userId !== game.user?.id) return;
        void (async () => {
            for (const combatant of this.combatants) {
                const actor = combatant.actor as Actor.Implementation | null;
                if (!actor) continue;
                const sys = actor.system as unknown as CharacterModel;
                const update: Record<string, unknown> = {
                    "system.tokens.accuracy": 0,
                    "system.tokens.armor": 0,
                };
                if (sys.poise.preCombat !== null && sys.poise.preCombat !== undefined) {
                    update["system.poise.value"] = sys.poise.preCombat;
                    update["system.poise.preCombat"] = null;
                }
                await actor.update(update as never);

                const ending = [...actor.effects]
                    .filter((e) => (e.system as unknown as PaintedLandsEffectModel).endsWithCombat)
                    .map((e) => e.id!)
                    .filter(Boolean);
                if (ending.length) await deleteExisting(actor, "ActiveEffect", ending);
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

    protected override async _onEndRound(...args: Parameters<Combat["_onEndRound"]>): Promise<void> {
        await super._onEndRound(...args);
        const context = args[0] as { round?: number };
        const endedRound = context?.round ?? 0;
        // Only grant ramping Poise when advancing forward out of a real combat round (round >= 1).
        if (endedRound < 1 || this.round <= endedRound) return;

        const gain = roundEndPoiseGain(endedRound);
        const gainedNames: string[] = [];

        for (const combatant of this.combatants) {
            const actor = combatant.actor as Actor.Implementation | null;
            if (!actor) continue;
            const sys = actor.system as unknown as CharacterModel;
            if (sys.health.value <= 0) continue;
            await actor.update({ "system.poise.value": sys.poise.value + gain } as never);
            gainedNames.push(`${combatant.name} (${sys.poise.value + gain})`);
        }

        await this.syncPoiseInitiatives();

        // Clear blind planning ready indicators for the new round.
        await this.update({ [`flags.${SYSTEM_ID}.readyList`]: [] } as never);

        if (gainedNames.length) {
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
                </div>
            `;
            await ChatMessage.create({ content: html } as never);
        }
    }
}

/** Register Combat Tracker UI integration (Blind Planning button). */
export function registerCombatHooks(): void {
    // Add a "Blind Planning" button to the Combat Tracker header so players and GM can open it with one click.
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
