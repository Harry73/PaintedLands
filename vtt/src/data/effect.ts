import type { EquipmentModel } from "./item.ts";

const fields = foundry.data.fields;
const text = () => new fields.StringField({ required: true, blank: true, initial: "" });

function defineEffectSchema() {
    return {
        category: new fields.StringField({
            required: true,
            blank: true,
            choices: ["", "buff", "condition"],
            initial: "",
        }),
        /** True for reminder-only status icons (rendered grayed out; rule adjudicated manually at the table). */
        reminderOnly: new fields.BooleanField({ required: true, initial: false }),
        /** If set (e.g. "1d4", "2d4"), deals bleed damage at the start of the bearer's turn in combat. */
        bleedFormula: text(),
        /** If set (e.g. "1d8" from Serrated Cleave), deals damage at the end of each combat round. */
        endOfRoundDamageFormula: text(),
        /** Automatically removed when combat ends. */
        endsWithCombat: new fields.BooleanField({ required: true, initial: false }),
        /** Combat round number at whose end this effect automatically expires (null = no round expiry). */
        expiresAtEndOfRound: new fields.NumberField({ required: false, nullable: true, integer: true, min: 1, initial: null }),
        /** Automatically removed at the start of the bearer's next turn in combat. */
        expiresOnTurnStart: new fields.BooleanField({ required: true, initial: false }),
        /** Automatically removed the next time the bearer takes > 0 Health damage (e.g. Stillness). */
        expiresOnDamage: new fields.BooleanField({ required: true, initial: false }),
        /** Automatically removed if the bearer's Poise falls below this threshold (e.g. Recklessness: 50). */
        expiresBelowPoise: new fields.NumberField({ required: false, nullable: true, integer: true, min: 0, initial: null }),
        /** Automatically removed the next time the bearer executes a Maneuver (e.g. Meteor Cleave). */
        expiresOnManeuver: new fields.BooleanField({ required: true, initial: false }),
        /** Automatically removed after the bearer executes their next Attack move. */
        consumeOnAttack: new fields.BooleanField({ required: true, initial: false }),
        /** Halves the next incoming hit's damage and consumes this effect (e.g. Guard). */
        halfNextIncomingHit: new fields.BooleanField({ required: true, initial: false }),
        /** Negates the next Critical Strike against the bearer and consumes this effect (e.g. Adamantium Armor). */
        ignoreNextCrit: new fields.BooleanField({ required: true, initial: false }),
        /** Doubles the Bleed dice on the bearer's next move that inflicts Bleed and consumes this effect (e.g. Sawtooth Edge). */
        doubleNextBleed: new fields.BooleanField({ required: true, initial: false }),
        /** Extra damage dice added on top of `bonuses.damageDice` when the attack is a Critical Strike (e.g. Shortblades Sharpen/Stiletto). */
        critBonusDamageDice: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, initial: 0 }),
        /** Expands the minimum critical strike roll requirement downward by this amount (e.g. Focus: 1). */
        critRangeExpand: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, initial: 0 }),
        /** Optional short badge shown on the top-right status icon (e.g. "+1D", "−1 AC", "½ Dmg"). */
        badge: text(),
        /** Short human-readable summary shown in the top-right status tooltip. */
        summary: text(),
    };
}

export class PaintedLandsEffectModel extends foundry.data.ActiveEffectTypeDataModel {
    static override defineSchema() {
        return {
            ...super.defineSchema(),
            ...defineEffectSchema(),
        };
    }

    declare category: string;
    declare reminderOnly: boolean;
    declare bleedFormula: string;
    declare endOfRoundDamageFormula: string;
    declare endsWithCombat: boolean;
    declare expiresAtEndOfRound: number | null;
    declare expiresOnTurnStart: boolean;
    declare expiresOnDamage: boolean;
    declare expiresBelowPoise: number | null;
    declare expiresOnManeuver: boolean;
    declare consumeOnAttack: boolean;
    declare halfNextIncomingHit: boolean;
    declare ignoreNextCrit: boolean;
    declare doubleNextBleed: boolean;
    declare critBonusDamageDice: number;
    declare critRangeExpand: number;
    declare badge: string;
    declare summary: string;

    /** Effects on equipment only apply while the item is equipped. */
    get isSuppressed(): boolean {
        const effect = this.parent as unknown as ActiveEffect.Implementation;
        const item = effect?.parent as Item.Implementation | null;
        if (item?.documentName === "Item" && item.type === "equipment") {
            if (!(item.system as unknown as EquipmentModel).equipped) return true;
        }
        return Boolean(effect?.duration?.expired);
    }
}
