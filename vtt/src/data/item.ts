import {
    ARMOR_TIERS,
    EQUIPMENT_SLOTS,
    MAGIC_SKILLS,
    WEAPON_SKILL_KEYS,
    type ArmorTierKey,
    type EquipmentSlotKey,
    type MagicSkillKey,
    type WeaponSkillKey,
} from "../config.ts";
import { parseMoveEffects, type MoveAutomation } from "../rules/move-parser.ts";

const fields = foundry.data.fields;
const text = () => new fields.StringField({ required: true, blank: true, initial: "" });
/** Preserves leading 2-space indentation used for nested bullet lists in rulebook moves. */
const indentedText = () => new fields.StringField({ required: true, blank: true, trim: false, initial: "" });

/* -------------------------------------------- */
/*  Weapon Move                                 */
/* -------------------------------------------- */

function defineMoveSchema() {
    return {
        weaponSkill: new fields.StringField({
            required: true,
            choices: [...WEAPON_SKILL_KEYS],
            initial: "longblades",
        }),
        order: new fields.NumberField({
            required: true,
            nullable: false,
            integer: true,
            min: 1,
            max: 50,
            initial: 1,
        }),
        poiseRequirement: new fields.NumberField({
            required: true,
            nullable: false,
            integer: true,
            min: 0,
            initial: 0,
        }),
        /** Signed Poise delta applied after executing the move: negative spends Poise, positive gains Poise. */
        poiseCost: new fields.NumberField({
            required: true,
            nullable: false,
            integer: true,
            initial: 0,
        }),
        additionalRequirements: new fields.ArrayField(indentedText()),
        /** Verbatim effect lines from the rulebook (2-space indented for nested bullets); parsed on prepareDerivedData. */
        effects: new fields.ArrayField(indentedText()),
        description: new fields.HTMLField(),
    };
}

export class MoveModel extends foundry.abstract.TypeDataModel<
    ReturnType<typeof defineMoveSchema>,
    Item.Implementation
> {
    automation: MoveAutomation = parseMoveEffects([]);

    static override defineSchema() {
        return defineMoveSchema();
    }

    override prepareDerivedData(): void {
        this.automation = parseMoveEffects(this.effects);
    }

    get poiseCostLabel(): string {
        if (this.poiseCost === 0) return "None";
        return this.poiseCost > 0 ? `+${this.poiseCost}` : `${this.poiseCost}`;
    }

    get poiseRequirementLabel(): string {
        return this.poiseRequirement > 0 ? `${this.poiseRequirement}` : "None";
    }
}

/* -------------------------------------------- */
/*  Equipment                                   */
/* -------------------------------------------- */

function defineEquipmentSchema() {
    return {
        slot: new fields.StringField({
            required: true,
            choices: Object.keys(EQUIPMENT_SLOTS) as EquipmentSlotKey[],
            initial: "mainhand",
        }),
        equipped: new fields.BooleanField({ required: true, initial: false }),
        weaponCategory: new fields.StringField({
            required: true,
            blank: true,
            choices: ["", ...WEAPON_SKILL_KEYS] as ("")[] | WeaponSkillKey[],
            initial: "",
        }),
        isShield: new fields.BooleanField({ required: true, initial: false }),
        armorTier: new fields.StringField({
            required: true,
            blank: true,
            choices: ["", ...Object.keys(ARMOR_TIERS)] as ("" | ArmorTierKey)[],
            initial: "",
        }),
        acMod: new fields.NumberField({ required: true, nullable: false, integer: true, initial: 0 }),
        damageReduction: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, initial: 0 }),
        combatStartPoiseMod: new fields.NumberField({ required: true, nullable: false, integer: true, initial: 0 }),
        combatStartAccuracyTokens: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, max: 3, initial: 0 }),
        combatStartArmorTokens: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, max: 3, initial: 0 }),
        attackMod: new fields.NumberField({ required: true, nullable: false, integer: true, initial: 0 }),
        damageMod: new fields.NumberField({ required: true, nullable: false, integer: true, initial: 0 }),
        damageDiceMod: new fields.NumberField({ required: true, nullable: false, integer: true, initial: 0 }),
        quantity: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, initial: 1 }),
        description: new fields.HTMLField(),
    };
}

export class EquipmentModel extends foundry.abstract.TypeDataModel<
    ReturnType<typeof defineEquipmentSchema>,
    Item.Implementation
> {
    static override defineSchema() {
        return defineEquipmentSchema();
    }
}

/* -------------------------------------------- */
/*  Spell (Earthcalling / Spiritwresting)       */
/* -------------------------------------------- */

function defineSpellSchema() {
    return {
        school: new fields.StringField({
            required: true,
            choices: Object.keys(MAGIC_SKILLS) as MagicSkillKey[],
            initial: "spiritwresting",
        }),
        castTime: text(),
        materialRequirements: text(),
        locationRequirements: text(),
        spiritualRequirement: text(),
        /** Spiritwresting: whether a captured spirit is currently charging this spell (cleared on rest). */
        charged: new fields.BooleanField({ required: true, initial: false }),
        /** Spiritwresting: description of the captured spirit currently stored in this spell. */
        capturedSpirit: text(),
        /** Spiritwresting: each spell can only be cast once per rest. */
        usedThisRest: new fields.BooleanField({ required: true, initial: false }),
        options: new fields.ArrayField(text()),
        description: new fields.HTMLField(),
    };
}

export class SpellModel extends foundry.abstract.TypeDataModel<
    ReturnType<typeof defineSpellSchema>,
    Item.Implementation
> {
    static override defineSchema() {
        return defineSpellSchema();
    }
}
