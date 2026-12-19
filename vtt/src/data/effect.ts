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
        /** If set (e.g. "1d4", "2d4"), deals bleed damage at the start of the bearer's turn in combat. */
        bleedFormula: text(),
        /** Automatically removed when combat ends. */
        endsWithCombat: new fields.BooleanField({ required: true, initial: false }),
        /** Automatically removed after the bearer executes their next Attack move. */
        consumeOnAttack: new fields.BooleanField({ required: true, initial: false }),
        /** Extra damage dice added on top of `bonuses.damageDice` when the attack is a Critical Strike (e.g. Shortblades Sharpen/Stiletto). */
        critBonusDamageDice: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, initial: 0 }),
        /** Expands the minimum critical strike roll requirement downward by this amount (e.g. Focus: 1). */
        critRangeExpand: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, initial: 0 }),
        /** Optional short badge shown on the top-right status icon (e.g. "+1D", "−1D", "Crit+1"). */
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
    declare bleedFormula: string;
    declare endsWithCombat: boolean;
    declare consumeOnAttack: boolean;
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
