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
