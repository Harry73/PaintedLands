export const SYSTEM_ID = "painted-lands" as const;

export const MAX_TOKENS = 3;
export const MIN_POISE = 0;
export const MAX_POISE = 100;
export const REST_POISE = 50;
export const REROLL_POISE_STEP = 5;
export const ROUND_POISE_STEP = 5;

export const VAGABOND_SKILLS = {
    vigor: { label: "Vigor", description: "Gross motor movements: pushing, pulling, running, swimming, climbing, fistfighting." },
    finesse: { label: "Finesse", description: "Fine motor movements: sleight of hand, knots, balance, acrobatics, thrown precision." },
    intellect: { label: "Intellect", description: "Detailed knowledge: history, culture, plants, animals, book learning." },
    judgment: { label: "Judgment", description: "Common sense and intuition: detecting lies, noticing details, haggling, mechanisms." },
    allure: { label: "Allure", description: "Likability and charisma: persuasion, charm, appealing to honor." },
    edge: { label: "Edge", description: "Criminal craft: stealth, pickpocketing, forgery, poisons, silent strikes." },
} as const;
export type VagabondSkillKey = keyof typeof VAGABOND_SKILLS;
export const VAGABOND_SKILL_KEYS = Object.keys(VAGABOND_SKILLS) as VagabondSkillKey[];

export const WEAPON_SKILLS = {
    longblades: { label: "Longblades", file: "longblades_moveset.json", icon: "icons/weapons/swords/sword-guard-steel-green.webp" },
    axes: { label: "Axes", file: "axes_moveset.json", icon: "icons/weapons/axes/axe-battle-simple.webp" },
    blunt: { label: "Blunt Weapons", file: "blunt_weapons_moveset.json", icon: "icons/weapons/maces/mace-flanged-steel.webp" },
    polearms: { label: "Polearms", file: "polearms_moveset.json", icon: "icons/weapons/polearms/halberd-crescent-steel.webp" },
    ranged: { label: "Ranged Weapons", file: "ranged_weapons_moveset.json", icon: "icons/weapons/bows/longbow-recurve.webp" },
    shortblades: { label: "Shortblades", file: "shortblades_moveset.json", icon: "icons/weapons/daggers/dagger-straight-blue.webp" },
} as const;
export type WeaponSkillKey = keyof typeof WEAPON_SKILLS;
export const WEAPON_SKILL_KEYS = Object.keys(WEAPON_SKILLS) as WeaponSkillKey[];

export const MAGIC_SKILLS = {
    earthcalling: { label: "Earthcalling", icon: "icons/magic/earth/projectile-boulder-debris.webp" },
    spiritwresting: { label: "Spiritwresting", icon: "icons/magic/unholy/orb-glowing-purple.webp" },
} as const;
export type MagicSkillKey = keyof typeof MAGIC_SKILLS;
export const MAGIC_SKILL_KEYS = Object.keys(MAGIC_SKILLS) as MagicSkillKey[];

export const ARMOR_TIERS = {
    none: { label: "No Armor", ac: 6, damageReduction: 0, combatStartPoiseMod: 0 },
    light: { label: "Light Armor", ac: 7, damageReduction: 0, combatStartPoiseMod: -10 },
    heavy: { label: "Heavy Armor", ac: 8, damageReduction: 2, combatStartPoiseMod: -15 },
} as const;
export type ArmorTierKey = keyof typeof ARMOR_TIERS;

export const EQUIPMENT_SLOTS = {
    mainhand: { label: "Mainhand", maxEquipped: 1 },
    offhand: { label: "Offhand", maxEquipped: 1 },
    armor: { label: "Armor", maxEquipped: 1 },
    mount: { label: "Mount", maxEquipped: 1 },
    ammunition: { label: "Ammunition", maxEquipped: 1 },
    consumable: { label: "Consumable", maxEquipped: 0 },
    other: { label: "Other", maxEquipped: 0 },
} as const;
export type EquipmentSlotKey = keyof typeof EQUIPMENT_SLOTS;
export const EQUIPMENT_SLOT_ORDER: EquipmentSlotKey[] = [
    "mainhand",
    "offhand",
    "armor",
    "mount",
    "ammunition",
    "consumable",
    "other",
];

export const COMBAT_LINES = {
    frontline: "Frontline",
    midline: "Midline",
    backline: "Backline",
    special: "Special Position",
} as const;
export type CombatLineKey = keyof typeof COMBAT_LINES;

export const BASIC_ACTIONS = [
    {
        id: "basic-maneuver",
        name: "Basic Maneuver",
        summary: "Maneuver to an adjacent line.",
        icon: "fa-solid fa-person-running",
    },
    {
        id: "swap-gear",
        name: "Swap Gear",
        summary: "Change what you have equipped in both mainhand and offhand in a single action.",
        icon: "fa-solid fa-arrows-rotate",
    },
    {
        id: "interact",
        name: "Interact",
        summary: "Interact with something in the area for a concrete effect in combat.",
        icon: "fa-solid fa-hand",
    },
    {
        id: "use-item",
        name: "Use an Item",
        summary: "Expend a consumable item for a one-time effect.",
        icon: "fa-solid fa-flask",
    },
] as const;

export const STATUSES = [
    {
        id: "bleed",
        name: "Bleed",
        img: "icons/svg/blood.svg",
        category: "condition",
        description: "Takes bleed damage at the start of each turn.",
    },
    {
        id: "stunned",
        name: "Stunned",
        img: "icons/svg/daze.svg",
        category: "condition",
        description: "Stunned; unable to act effectively.",
    },
    {
        id: "hidden",
        name: "Hidden",
        img: "icons/svg/invisible.svg",
        category: "buff",
        description: "Hidden from enemies, often behind cover.",
    },
    {
        id: "mounted",
        name: "Mounted",
        img: "icons/svg/wingfoot.svg",
        category: "buff",
        description: "Mounted on a riding animal.",
    },
    {
        id: "ac-down",
        name: "AC Penalty",
        img: "icons/svg/downgrade.svg",
        category: "condition",
        description: "Reduced Armor Class.",
    },
    {
        id: "ac-up",
        name: "AC Bonus",
        img: "icons/svg/shield.svg",
        category: "buff",
        description: "Increased Armor Class.",
    },
    {
        id: "hit-down",
        name: "Accuracy Penalty",
        img: "icons/svg/blind.svg",
        category: "condition",
        description: "Penalty to attack rolls.",
    },
    {
        id: "hit-up",
        name: "Accuracy Bonus",
        img: "icons/svg/upgrade.svg",
        category: "buff",
        description: "Bonus to attack rolls.",
    },
] as const;
