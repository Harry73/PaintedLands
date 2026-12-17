import {
    ARMOR_TIERS,
    EQUIPMENT_SLOTS,
    MAGIC_SKILLS,
    SYSTEM_ID,
    WEAPON_SKILLS,
} from "../config.ts";
import type { EquipmentModel, MoveModel, SpellModel } from "../data/item.ts";

const { HandlebarsApplicationMixin } = foundry.applications.api;
const { ItemSheetV2 } = foundry.applications.sheets;

const TEMPLATES = `systems/${SYSTEM_ID}/templates/item`;

type ActionHandler = (this: PaintedLandsItemSheet, event: PointerEvent, target: HTMLElement) => void | Promise<void>;

export class PaintedLandsItemSheet extends HandlebarsApplicationMixin(ItemSheetV2) {
    static override DEFAULT_OPTIONS = {
        classes: [SYSTEM_ID, "item"],
        position: { width: 560, height: 680 },
        window: { resizable: true },
        form: { submitOnChange: true },
        actions: {
            addEffect: PaintedLandsItemSheet.#onAddEffect as ActionHandler,
            editEffect: PaintedLandsItemSheet.#onEditEffect as ActionHandler,
            deleteEffect: PaintedLandsItemSheet.#onDeleteEffect as ActionHandler,
            addListLine: PaintedLandsItemSheet.#onAddListLine as ActionHandler,
            removeListLine: PaintedLandsItemSheet.#onRemoveListLine as ActionHandler,
        },
    };

    static override PARTS = {
        move: { template: `${TEMPLATES}/move.hbs`, scrollable: [""] },
        equipment: { template: `${TEMPLATES}/equipment.hbs`, scrollable: [""] },
        spell: { template: `${TEMPLATES}/spell.hbs`, scrollable: [""] },
    };

    protected override _configureRenderParts(options: never): never {
        const all = super._configureRenderParts(options) as unknown as Record<string, unknown>;
        const type = this.document.type;
        return (type in all ? { [type]: all[type] } : all) as never;
    }

    protected override async _prepareContext(options: never): Promise<never> {
        const context = (await super._prepareContext(options)) as unknown as Record<string, unknown>;
        const item = this.document as Item.Implementation;
        const { TextEditor } = foundry.applications.ux;
        const sys = item.system as unknown as MoveModel | EquipmentModel | SpellModel;
        const enrichedDescription = await TextEditor.enrichHTML((sys as { description?: string }).description ?? "");

        return {
            ...context,
            item,
            system: sys,
            editable: this.isEditable,
            enrichedDescription,
            weaponSkills: Object.entries(WEAPON_SKILLS).map(([key, v]) => ({ key, label: v.label })),
            magicSkills: Object.entries(MAGIC_SKILLS).map(([key, v]) => ({ key, label: v.label })),
            equipmentSlots: Object.entries(EQUIPMENT_SLOTS).map(([key, v]) => ({ key, label: v.label })),
            armorTiers: [
                { key: "", label: "None (not armor)" },
                ...Object.entries(ARMOR_TIERS).map(([key, v]) => ({ key, label: `${v.label} (AC ${v.ac})` })),
            ],
            effects: [...item.effects].map((e) => ({
                id: e.id!,
                name: e.name,
                img: e.img,
                disabled: e.disabled,
            })),
        } as never;
    }

    static async #onAddEffect(this: PaintedLandsItemSheet): Promise<void> {
        const created = (await this.document.createEmbeddedDocuments("ActiveEffect", [
            {
                name: `${this.document.name} Effect`,
                img: this.document.img,
                transfer: true,
                system: { category: "buff", endsWithCombat: false, bleedFormula: "", summary: "" },
            },
        ] as never)) as ActiveEffect.Implementation[];
        void created[0]?.sheet?.render(true);
    }

    static #onEditEffect(this: PaintedLandsItemSheet, _event: PointerEvent, target: HTMLElement): void {
        const id = target.closest<HTMLElement>("[data-effect-id]")?.dataset.effectId;
        const eff = id ? this.document.effects.get(id) : null;
        void eff?.sheet?.render(true);
    }

    static async #onDeleteEffect(this: PaintedLandsItemSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const id = target.closest<HTMLElement>("[data-effect-id]")?.dataset.effectId;
        if (!id) return;
        await this.document.deleteEmbeddedDocuments("ActiveEffect", [id] as never);
    }

    static async #onAddListLine(this: PaintedLandsItemSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const field = target.dataset.field;
        if (!field) return;
        const current = (foundry.utils.getProperty(this.document, `system.${field}`) as string[] | undefined) ?? [];
        await this.document.update({ [`system.${field}`]: [...current, ""] } as never);
    }

    static async #onRemoveListLine(this: PaintedLandsItemSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const field = target.dataset.field;
        const index = Number.parseInt(target.dataset.index ?? "-1", 10);
        if (!field || index < 0) return;
        const current = (foundry.utils.getProperty(this.document, `system.${field}`) as string[] | undefined) ?? [];
        await this.document.update({ [`system.${field}`]: current.filter((_, i) => i !== index) } as never);
    }
}
