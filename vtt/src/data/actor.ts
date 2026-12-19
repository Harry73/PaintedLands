import {
    ARMOR_TIERS,
    COMBAT_LINES,
    MAX_POISE,
    MAX_TOKENS,
    MIN_POISE,
    REST_POISE,
    type ArmorTierKey,
    type CombatLineKey,
    type WeaponSkillKey,
} from "../config.ts";
import { clampTokens } from "../rules/tokens.ts";
import type { EquipmentModel } from "./item.ts";

const fields = foundry.data.fields;
const text = () => new fields.StringField({ required: true, blank: true, initial: "" });

function defineCharacterSchema() {
    return {
        health: new fields.SchemaField({
            value: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, initial: 30 }),
            max: new fields.NumberField({ required: true, nullable: false, integer: true, min: 1, initial: 30 }),
        }),
        poise: new fields.SchemaField({
            value: new fields.NumberField({
                required: true,
                nullable: false,
                integer: true,
                min: MIN_POISE,
                max: MAX_POISE,
                initial: REST_POISE,
            }),
            /** Snapshot taken when entering combat; restored when combat ends. */
            preCombat: new fields.NumberField({
                required: false,
                nullable: true,
                integer: true,
                min: MIN_POISE,
                max: MAX_POISE,
                initial: null,
            }),
        }),
        tokens: new fields.SchemaField({
            accuracy: new fields.NumberField({
                required: true,
                nullable: false,
                integer: true,
                min: 0,
                max: MAX_TOKENS,
                initial: 0,
            }),
            armor: new fields.NumberField({
                required: true,
                nullable: false,
                integer: true,
                min: 0,
                max: MAX_TOKENS,
                initial: 0,
            }),
        }),
        mounted: new fields.BooleanField({ required: true, initial: false }),
        position: new fields.StringField({
            required: true,
            choices: Object.keys(COMBAT_LINES) as CombatLineKey[],
            initial: "frontline",
        }),
        specialPosition: text(),
        skills: new fields.SchemaField({
            vagabond: new fields.SchemaField({
                vigor: new fields.NumberField({ required: true, nullable: false, integer: true, min: 2, max: 5, initial: 3 }),
                finesse: new fields.NumberField({ required: true, nullable: false, integer: true, min: 2, max: 5, initial: 3 }),
                intellect: new fields.NumberField({ required: true, nullable: false, integer: true, min: 2, max: 5, initial: 3 }),
                judgment: new fields.NumberField({ required: true, nullable: false, integer: true, min: 2, max: 5, initial: 3 }),
                allure: new fields.NumberField({ required: true, nullable: false, integer: true, min: 2, max: 5, initial: 3 }),
                edge: new fields.NumberField({ required: true, nullable: false, integer: true, min: 2, max: 5, initial: 3 }),
            }),
            weapon: new fields.SchemaField({
                longblades: new fields.NumberField({ required: true, nullable: false, integer: true, min: 1, max: 50, initial: 1 }),
                axes: new fields.NumberField({ required: true, nullable: false, integer: true, min: 1, max: 50, initial: 1 }),
                blunt: new fields.NumberField({ required: true, nullable: false, integer: true, min: 1, max: 50, initial: 1 }),
                polearms: new fields.NumberField({ required: true, nullable: false, integer: true, min: 1, max: 50, initial: 1 }),
                ranged: new fields.NumberField({ required: true, nullable: false, integer: true, min: 1, max: 50, initial: 1 }),
                shortblades: new fields.NumberField({ required: true, nullable: false, integer: true, min: 1, max: 50, initial: 1 }),
            }),
            magic: new fields.SchemaField({
                earthcalling: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, max: 50, initial: 0 }),
                spiritwresting: new fields.NumberField({ required: true, nullable: false, integer: true, min: 0, max: 50, initial: 0 }),
            }),
        }),
        details: new fields.SchemaField({
            traits: new fields.ArrayField(
                new fields.SchemaField({
                    text: text(),
                    landRelated: new fields.BooleanField({ required: true, initial: false }),
                    permanence: new fields.StringField({
                        required: true,
                        choices: ["mutable", "permanent"],
                        initial: "mutable",
                    }),
                }),
            ),
            physicalTraits: new fields.ArrayField(
                new fields.SchemaField({
                    text: text(),
                    permanence: new fields.StringField({
                        required: true,
                        choices: ["mutable", "permanent"],
                        initial: "mutable",
                    }),
                }),
            ),
            physicalFeatures: new fields.HTMLField(),
            biography: new fields.HTMLField(),
        }),
    };
}

export interface CharacterBonuses {
    ac: number;
    attack: number;
    damageFlat: number;
    /** Number of extra (or fewer) damage dice, e.g. +1D / -1D effects. */
    damageDice: number;
    /** Flat reduction applied to incoming hit damage. */
    damageReduction: number;
    /** Modifier applied to Poise when combat begins (e.g. -15 from Heavy Armor, -10 from Light Armor). */
    combatStartPoise: number;
    /** Accuracy tokens gained at the beginning of combat. */
    combatStartAccuracyTokens: number;
    /** Armor (block) tokens gained at the beginning of combat (e.g. +1 from Shield). */
    combatStartArmorTokens: number;
}

export class CharacterModel extends foundry.abstract.TypeDataModel<
    ReturnType<typeof defineCharacterSchema>,
    Actor.Implementation
> {
    bonuses: CharacterBonuses = {
        ac: 0,
        attack: 0,
        damageFlat: 0,
        damageDice: 0,
        damageReduction: 0,
        combatStartPoise: 0,
        combatStartAccuracyTokens: 0,
        combatStartArmorTokens: 0,
    };
    ac = 6;
    attackBonus = 0;
    damageBonus = 0;
    damageDiceBonus = 0;
    damageReduction = 0;
    combatStartPoiseMod = 0;
    combatStartAccuracyTokens = 0;
    combatStartArmorTokens = 0;
    effectiveArmorTier: ArmorTierKey = "none";
    effectiveMounted = false;
    totalTokens = 0;
    mainhandWeapon: WeaponSkillKey | "" = "";
    dualWielding = false;
    wieldingShield = false;

    static override defineSchema() {
        return defineCharacterSchema();
    }

    override prepareBaseData(): void {
        this.bonuses = {
            ac: 0,
            attack: 0,
            damageFlat: 0,
            damageDice: 0,
            damageReduction: 0,
            combatStartPoise: 0,
            combatStartAccuracyTokens: 0,
            combatStartArmorTokens: 0,
        };
        const clamped = clampTokens(this.tokens);
        this.tokens.accuracy = clamped.accuracy;
        this.tokens.armor = clamped.armor;
        this.totalTokens = clamped.accuracy + clamped.armor;
        // Fixed 0..100 ceiling exposed as `max` so Foundry renders `poise` as a token resource bar (bar2).
        (this.poise as { value: number; max: number; preCombat: number | null }).max = MAX_POISE;
    }

    override prepareDerivedData(): void {
        const items = (this.parent?.items ?? []) as Iterable<Item.Implementation>;
        let armorFromItem: ArmorTierKey | null = null;
        let equipAc = 0;
        let equipAttack = 0;
        let equipDamage = 0;
        let equipDamageDice = 0;
        let equipDR = 0;
        let equipStartPoise = 0;
        let equipStartAcc = 0;
        let equipStartArm = 0;
        let hasEquippedMount = false;
        let mainCat: WeaponSkillKey | "" = "";
        let offCat: WeaponSkillKey | "" = "";
        let shield = false;

        for (const item of items) {
            if (item.type !== "equipment") continue;
            const eq = item.system as unknown as EquipmentModel;
            if (!eq.equipped) continue;
            equipAc += eq.acMod || 0;
            equipAttack += eq.attackMod || 0;
            equipDamage += eq.damageMod || 0;
            equipDamageDice += eq.damageDiceMod || 0;
            equipDR += eq.damageReduction || 0;
            equipStartPoise += eq.combatStartPoiseMod || 0;
            equipStartAcc += eq.combatStartAccuracyTokens || 0;
            equipStartArm += eq.combatStartArmorTokens || 0;
            if (eq.slot === "armor" && eq.armorTier && eq.armorTier in ARMOR_TIERS) {
                armorFromItem = eq.armorTier as ArmorTierKey;
            }
            if (eq.slot === "mount") hasEquippedMount = true;
            if (eq.slot === "mainhand" && eq.weaponCategory) mainCat = eq.weaponCategory as WeaponSkillKey;
            if (eq.slot === "offhand") {
                if (eq.isShield) shield = true;
                if (eq.weaponCategory) offCat = eq.weaponCategory as WeaponSkillKey;
            }
        }

        this.effectiveArmorTier = armorFromItem ?? "none";
        const tierSpec = ARMOR_TIERS[this.effectiveArmorTier] ?? ARMOR_TIERS.none;
        this.ac = tierSpec.ac + equipAc + this.bonuses.ac;
        this.attackBonus = equipAttack + this.bonuses.attack;
        this.damageBonus = equipDamage + this.bonuses.damageFlat;
        this.damageDiceBonus = equipDamageDice + this.bonuses.damageDice;
        this.damageReduction = Math.max(0, tierSpec.damageReduction + equipDR + this.bonuses.damageReduction);
        this.combatStartPoiseMod = tierSpec.combatStartPoiseMod + equipStartPoise + this.bonuses.combatStartPoise;
        this.combatStartAccuracyTokens = Math.max(0, equipStartAcc + this.bonuses.combatStartAccuracyTokens);
        this.combatStartArmorTokens = Math.max(0, equipStartArm + this.bonuses.combatStartArmorTokens);
        this.effectiveMounted = Boolean(this.mounted || hasEquippedMount);
        this.mainhandWeapon = mainCat;
        this.dualWielding = Boolean(mainCat && offCat && mainCat === offCat);
        this.wieldingShield = shield;
        this.totalTokens = this.tokens.accuracy + this.tokens.armor;
    }

    getRollData(): Record<string, unknown> {
        return {
            health: this.health,
            poise: this.poise,
            ac: this.ac,
            damageReduction: this.damageReduction,
            combatStartPoiseMod: this.combatStartPoiseMod,
            combatStartAccuracyTokens: this.combatStartAccuracyTokens,
            combatStartArmorTokens: this.combatStartArmorTokens,
            attackBonus: this.attackBonus,
            damageBonus: this.damageBonus,
            damageDiceBonus: this.damageDiceBonus,
            tokens: this.tokens,
            mounted: this.effectiveMounted,
            position: this.position,
            skills: this.skills,
        };
    }
}
