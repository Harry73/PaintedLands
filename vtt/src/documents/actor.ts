/**
 * PaintedLandsActor: convenience methods for Vagabond skill rolls, Weapon Moves, basic actions,
 * Spiritwresting/Earthcalling spells, token updates, equipment slot enforcement, and 6-hour Rests.
 */
import {
    BASIC_ACTIONS,
    EQUIPMENT_SLOTS,
    REST_POISE,
    SYSTEM_ID,
    type EquipmentSlotKey,
    type VagabondSkillKey,
} from "../config.ts";
import { esc } from "../chat/html.ts";
import type { CharacterModel } from "../data/actor.ts";
import type { PaintedLandsEffectModel } from "../data/effect.ts";
import type { EquipmentModel, SpellModel } from "../data/item.ts";
import { deleteExisting } from "./delete-existing.ts";
import { promptAndUseMove } from "../rolls/move.ts";
import { promptAndRollSkill } from "../rolls/skill.ts";
import { castSpell, chargeSpiritwrest } from "../rolls/spell.ts";
import { applyTokenDelta } from "../rules/tokens.ts";

export class PaintedLandsActor extends Actor {
    get plSystem(): CharacterModel {
        return this.system as unknown as CharacterModel;
    }

    /** Default new character tokens to always display Health (bar1) and Poise (bar2). */
    protected override async _preCreate(...args: Parameters<Actor["_preCreate"]>) {
        const allowed = await super._preCreate(...args);
        if (allowed === false) return false;
        const data = args[0] as {
            prototypeToken?: {
                displayBars?: number;
                bar1?: { attribute?: string | null };
                bar2?: { attribute?: string | null };
            };
        };
        const prototypeToken: Record<string, unknown> = {};
        if (data.prototypeToken?.displayBars === undefined) {
            prototypeToken.displayBars = CONST.TOKEN_DISPLAY_MODES.ALWAYS;
        }
        if (data.prototypeToken?.bar1?.attribute === undefined) {
            prototypeToken.bar1 = { attribute: "health" };
        }
        if (data.prototypeToken?.bar2?.attribute === undefined) {
            prototypeToken.bar2 = { attribute: "poise" };
        }
        if (Object.keys(prototypeToken).length) {
            this.updateSource({ prototypeToken } as never);
        }
        return allowed;
    }

    async rollVagabondSkill(
        skillKey: VagabondSkillKey,
        options?: { skipDialog?: boolean },
    ): Promise<ChatMessage.Implementation | null> {
        return promptAndRollSkill(this as unknown as Actor.Implementation, skillKey, options);
    }

    async useMove(
        item: Item.Implementation,
        options?: { skipDialog?: boolean },
    ): Promise<ChatMessage.Implementation | null> {
        return promptAndUseMove(this as unknown as Actor.Implementation, item, options);
    }

    async useBasicAction(actionId: string): Promise<ChatMessage.Implementation | null> {
        const action = BASIC_ACTIONS.find((a) => a.id === actionId);
        if (!action) return null;
        if (actionId === "basic-maneuver") {
            const maneuverExpired = [...this.effects]
                .filter((e) => e.active && (e.system as unknown as PaintedLandsEffectModel).expiresOnManeuver)
                .map((e) => e.id!)
                .filter(Boolean);
            if (maneuverExpired.length) {
                await deleteExisting(this as unknown as Actor.Implementation, "ActiveEffect", maneuverExpired);
            }
        }
        const html = `
            <div class="pl-card pl-basic-card">
                <header class="pl-card-header">
                    <span class="pl-card-title"><i class="${action.icon}"></i> ${esc(action.name)}</span>
                    <span class="pl-badge">Action</span>
                </header>
                <div class="pl-card-body">
                    <p>${esc(action.summary)}</p>
                </div>
            </div>
        `;
        return (await ChatMessage.create({
            speaker: ChatMessage.getSpeaker({ actor: this as never }),
            content: html,
        } as never)) as ChatMessage.Implementation;
    }

    async castSpell(item: Item.Implementation): Promise<ChatMessage.Implementation | null> {
        return castSpell(this as unknown as Actor.Implementation, item);
    }

    async chargeSpell(item: Item.Implementation): Promise<void> {
        return chargeSpiritwrest(this as unknown as Actor.Implementation, item);
    }

    /** Adjust Accuracy/Armor tokens while respecting the shared cap of 3 total tokens. */
    async adjustTokens(deltaAccuracy = 0, deltaArmor = 0): Promise<void> {
        const sys = this.plSystem;
        const res = applyTokenDelta(sys.tokens, deltaAccuracy, deltaArmor);
        if (res.capped) {
            ui.notifications?.info(`${this.name} can hold at most 3 tokens total.`);
        }
        await this.update({
            "system.tokens.accuracy": res.next.accuracy,
            "system.tokens.armor": res.next.armor,
        } as never);
    }

    /** Toggle an equipment item's equipped state, unequipping any competing item in a single-slot category. */
    async toggleEquipment(item: Item.Implementation): Promise<void> {
        if (item.type !== "equipment") return;
        const eq = item.system as unknown as EquipmentModel;
        const nextEquipped = !eq.equipped;
        const slotMeta = EQUIPMENT_SLOTS[eq.slot as EquipmentSlotKey];
        const updates: Record<string, unknown>[] = [{ _id: item.id, "system.equipped": nextEquipped }];

        if (nextEquipped && slotMeta && slotMeta.maxEquipped === 1) {
            for (const other of this.items) {
                if (other.id === item.id || other.type !== "equipment") continue;
                const otherEq = other.system as unknown as EquipmentModel;
                if (otherEq.equipped && otherEq.slot === eq.slot) {
                    updates.push({ _id: other.id, "system.equipped": false });
                }
            }
        }
        await this.updateEmbeddedDocuments("Item", updates as never);
    }

    /**
     * 6-hour rest with full body contact on bare earth:
     * - Resets Poise to 50
     * - Releases all held spirits from Spiritwresting spells and resets 1/rest usage
     */
    async takeRest(): Promise<void> {
        const sys = this.plSystem;
        const prevPoise = sys.poise.value;
        const update: Record<string, unknown> = { "system.poise.value": REST_POISE };
        // Only clear preCombat if not currently inside an active combat encounter (match by uuid for unlinked tokens).
        const inActiveCombat = Boolean(
            game.combats?.some((c) => c.started && c.combatants.some((cb) => cb.actor?.uuid === this.uuid)),
        );
        if (!inActiveCombat) update["system.poise.preCombat"] = null;
        await this.update(update as never);

        const spellUpdates: Record<string, unknown>[] = [];
        let spiritsReleased = 0;
        for (const item of this.items) {
            if (item.type !== "spell") continue;
            const spell = item.system as unknown as SpellModel;
            if (spell.school === "spiritwresting" && (spell.charged || spell.usedThisRest || spell.capturedSpirit)) {
                if (spell.charged) spiritsReleased++;
                spellUpdates.push({
                    _id: item.id,
                    "system.charged": false,
                    "system.capturedSpirit": "",
                    "system.usedThisRest": false,
                });
            }
        }
        if (spellUpdates.length) {
            await this.updateEmbeddedDocuments("Item", spellUpdates as never);
        }

        const html = `
            <div class="pl-card pl-rest-card">
                <header class="pl-card-header">
                    <span class="pl-card-title"><i class="fa-solid fa-campground"></i> ${esc(this.name)} Rests (6h)</span>
                </header>
                <div class="pl-card-body">
                    <p>Poise reset: ${prevPoise} → <strong>${REST_POISE}</strong>.${
                        spiritsReleased ? ` Released ${spiritsReleased} held spirit(s).` : ""
                    } Spiritwrests refreshed.</p>
                </div>
            </div>
        `;
        await ChatMessage.create({
            speaker: ChatMessage.getSpeaker({ actor: this as never }),
            content: html,
            flags: { [SYSTEM_ID]: {} },
        } as never);
    }
}
