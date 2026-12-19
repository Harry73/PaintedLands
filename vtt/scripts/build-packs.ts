/**
 * Build the LevelDB compendium packs in dist/packs from ../rulebook/.
 *
 * The rulebook JSON/HTML files stay the single source of truth. Document IDs are deterministic hashes of
 * type + weaponSkill/school + name so references stay stable across rebuilds.
 *
 * Usage: node scripts/build-packs.ts
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compilePack } from "@foundryvtt/foundryvtt-cli";
import { ClassicLevel } from "classic-level";
import { MAGIC_SKILLS, WEAPON_SKILLS, type WeaponSkillKey } from "../src/config.ts";
import { parsePoiseNumber, type RawRulebookMove } from "../src/rules/move-parser.ts";

/** Strip the "* " bullet marker while preserving leading 2-space nesting indentation from rulebook JSON. */
function preserveIndentedBullet(line: string): string {
    const m = line.match(/^(\s*)\*\s*(.*)$/);
    return m ? `${m[1]}${m[2].trim()}` : line.trim();
}

const ROOT = path.resolve(import.meta.dirname, "..");
const RULEBOOK = path.resolve(ROOT, "..", "rulebook");
const SOURCE_DIR = path.join(ROOT, "build", "packs");
const OUT_DIR = path.join(ROOT, "dist", "packs");

const ID_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function stableId(seed: string): string {
    const bytes = crypto.createHash("sha256").update(seed).digest();
    return Array.from(bytes.subarray(0, 16), (b) => ID_CHARS[b % ID_CHARS.length]).join("");
}

function toHtml(text: string | string[] | undefined): string {
    if (!text) return "";
    const parts = Array.isArray(text) ? text : [text];
    return parts
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => (p.startsWith("<") ? p : `<p>${p}</p>`))
        .join("");
}

interface FoundryDoc {
    _id: string;
    _key: string;
    name: string;
    [key: string]: unknown;
}

function itemDoc(
    seed: string,
    name: string,
    type: string,
    img: string,
    system: object,
    folder: string | null = null,
    sort = 0,
): FoundryDoc {
    const _id = stableId(`Item.${type}.${seed}`);
    return { _id, _key: `!items!${_id}`, name, type, img, folder, sort, system, effects: [], flags: {} };
}

function folderDoc(pack: string, name: string, sort: number, sorting: "a" | "m" = "a"): FoundryDoc {
    const _id = stableId(`Folder.${pack}.${name}`);
    return {
        _id,
        _key: `!folders!${_id}`,
        name,
        type: "Item",
        folder: null,
        sorting,
        sort,
        color: null,
        flags: {},
    };
}

/* -------------------------------------------- */
/*  Moves (300 across 6 weapon skills)          */
/* -------------------------------------------- */

function buildMoves(): FoundryDoc[] {
    const docs: FoundryDoc[] = [];
    const entries = Object.entries(WEAPON_SKILLS) as [WeaponSkillKey, (typeof WEAPON_SKILLS)[WeaponSkillKey]][];

    entries.forEach(([skillKey, meta], idx) => {
        const folder = folderDoc("moves", meta.label, (idx + 1) * 1000, "m");
        docs.push(folder);
        const raw = JSON.parse(fs.readFileSync(path.join(RULEBOOK, meta.file), "utf8")) as RawRulebookMove[];
        for (const m of raw) {
            const order = Number.parseInt(m.order, 10) || 1;
            const additionalRequirements = (m.additional_requirements ?? [])
                .map(preserveIndentedBullet)
                .filter((s) => s.trim() && s.trim().toLowerCase() !== "none");
            const effects = (m.effects ?? [])
                .map(preserveIndentedBullet)
                .filter((s) => s.trim() && s.trim().toLowerCase() !== "none");

            docs.push(
                itemDoc(
                    `${skillKey}.${order}.${m.name}`,
                    m.name,
                    "move",
                    meta.icon,
                    {
                        weaponSkill: skillKey,
                        order,
                        poiseRequirement: parsePoiseNumber(m.poise_requirement),
                        poiseCost: parsePoiseNumber(m.poise_cost),
                        additionalRequirements,
                        effects,
                        description: toHtml(m.description),
                    },
                    folder._id,
                    order * 1000,
                ),
            );
        }
    });

    return docs;
}

/* -------------------------------------------- */
/*  Spells (parsed from *_spellbook.html)       */
/* -------------------------------------------- */

function extractParagraphs(html: string): string[] {
    const matches = [...html.matchAll(/<(?:p|h[34]|li)>([\s\S]*?)<\/(?:p|h[34]|li)>/gi)];
    return matches.map((m) => m[1].replace(/&nbsp;/g, " ").replace(/<[^>]+>/g, "").trim()).filter(Boolean);
}

function buildSpells(): FoundryDoc[] {
    const docs: FoundryDoc[] = [];

    // Earthcalling
    const earthFolder = folderDoc("spells", MAGIC_SKILLS.earthcalling.label, 1000, "a");
    docs.push(earthFolder);
    const earthParas = extractParagraphs(fs.readFileSync(path.join(RULEBOOK, "earthcalling_spellbook.html"), "utf8"));
    let i = 0;
    while (i < earthParas.length) {
        const name = earthParas[i++];
        let castTime = "";
        let materialRequirements = "";
        let locationRequirements = "";
        while (i < earthParas.length) {
            const line = earthParas[i];
            if (/^Cast Time:/i.test(line)) {
                castTime = line.replace(/^Cast Time:\s*/i, "").trim();
                i++;
            } else if (/^Material Requirements:/i.test(line)) {
                materialRequirements = line.replace(/^Material Requirements:\s*/i, "").trim();
                i++;
            } else if (/^Location Requirements:/i.test(line)) {
                locationRequirements = line.replace(/^Location Requirements:\s*/i, "").trim();
                i++;
            } else {
                break;
            }
        }
        const description = earthParas[i++] ?? "";
        const options: string[] = [];
        while (i < earthParas.length && !/^Cast Time:/i.test(earthParas[i + 1] ?? "")) {
            options.push(earthParas[i++]);
        }
        docs.push(
            itemDoc(
                `earthcalling.${name}`,
                name,
                "spell",
                MAGIC_SKILLS.earthcalling.icon,
                {
                    school: "earthcalling",
                    castTime,
                    materialRequirements,
                    locationRequirements,
                    spiritualRequirement: "",
                    charged: false,
                    capturedSpirit: "",
                    usedThisRest: false,
                    options,
                    description: toHtml(description),
                },
                earthFolder._id,
            ),
        );
    }

    // Spiritwresting
    const spiritFolder = folderDoc("spells", MAGIC_SKILLS.spiritwresting.label, 2000, "a");
    docs.push(spiritFolder);
    const spiritParas = extractParagraphs(fs.readFileSync(path.join(RULEBOOK, "spiritwresting_spellbook.html"), "utf8"));
    i = 0;
    while (i < spiritParas.length) {
        const name = spiritParas[i++];
        let spiritualRequirement = "";
        if (i < spiritParas.length && /^Spiritual Requirement:/i.test(spiritParas[i])) {
            spiritualRequirement = spiritParas[i++].replace(/^Spiritual Requirement:\s*/i, "").trim();
        }
        const description = spiritParas[i++] ?? "";
        const options: string[] = [];
        while (i < spiritParas.length && !/^Spiritual Requirement:/i.test(spiritParas[i + 1] ?? "")) {
            options.push(spiritParas[i++]);
        }
        docs.push(
            itemDoc(
                `spiritwresting.${name}`,
                name,
                "spell",
                MAGIC_SKILLS.spiritwresting.icon,
                {
                    school: "spiritwresting",
                    castTime: "1 Action",
                    materialRequirements: "",
                    locationRequirements: "",
                    spiritualRequirement,
                    charged: false,
                    capturedSpirit: "",
                    usedThisRest: false,
                    options,
                    description: toHtml(description),
                },
                spiritFolder._id,
            ),
        );
    }

    return docs;
}

/* -------------------------------------------- */
/*  Sample Equipment                            */
/* -------------------------------------------- */

function buildEquipment(): FoundryDoc[] {
    const weaponsFolder = folderDoc("equipment", "Weapons", 1000, "a");
    const gearFolder = folderDoc("equipment", "Armor & Gear", 2000, "a");
    const eq = (
        name: string,
        img: string,
        folder: FoundryDoc,
        system: Record<string, unknown>,
    ): FoundryDoc =>
        itemDoc(
            `equipment.${name}`,
            name,
            "equipment",
            img,
            {
                slot: "mainhand",
                equipped: false,
                weaponCategory: "",
                isShield: false,
                armorTier: "",
                acMod: 0,
                damageReduction: 0,
                combatStartPoiseMod: 0,
                combatStartAccuracyTokens: 0,
                combatStartArmorTokens: 0,
                attackMod: 0,
                damageMod: 0,
                damageDiceMod: 0,
                quantity: 1,
                description: "",
                ...system,
            },
            folder._id,
        );

    return [
        weaponsFolder,
        gearFolder,
        eq("Longsword", WEAPON_SKILLS.longblades.icon, weaponsFolder, {
            slot: "mainhand",
            weaponCategory: "longblades",
            description: toHtml("A balanced longblade suited to all ranges of Poise."),
        }),
        eq("Battleaxe", WEAPON_SKILLS.axes.icon, weaponsFolder, {
            slot: "mainhand",
            weaponCategory: "axes",
            description: toHtml("A heavy axe that shines at high Poise."),
        }),
        eq("Flanged Mace", WEAPON_SKILLS.blunt.icon, weaponsFolder, {
            slot: "mainhand",
            weaponCategory: "blunt",
            description: toHtml("A sturdy blunt weapon, dependable even at low Poise."),
        }),
        eq("Halberd", WEAPON_SKILLS.polearms.icon, weaponsFolder, {
            slot: "mainhand",
            weaponCategory: "polearms",
            description: toHtml("A reaching polearm built for controlling enemy momentum."),
        }),
        eq("Longbow", WEAPON_SKILLS.ranged.icon, weaponsFolder, {
            slot: "mainhand",
            weaponCategory: "ranged",
            description: toHtml("A reliable ranged weapon for attacking from the Backline."),
        }),
        eq("Dagger", WEAPON_SKILLS.shortblades.icon, weaponsFolder, {
            slot: "mainhand",
            weaponCategory: "shortblades",
            description: toHtml("A swift shortblade; Accuracy Tokens can push attacks into critical range."),
        }),
        eq("Offhand Dagger", WEAPON_SKILLS.shortblades.icon, weaponsFolder, {
            slot: "offhand",
            weaponCategory: "shortblades",
            description: toHtml("A secondary shortblade for dual wielding."),
        }),
        eq("Shield", "icons/equipment/shield/heater-steel-worn.webp", gearFolder, {
            slot: "offhand",
            isShield: true,
            combatStartArmorTokens: 1,
            description: toHtml("An offhand shield granting +1 Armor Token at the beginning of combat and enabling shield moves."),
        }),
        eq("Light Armor", "icons/equipment/chest/breastplate-leather-brown-belted.webp", gearFolder, {
            slot: "armor",
            armorTier: "light",
            description: toHtml([
                "Light armor (+1 AC while wearing, base AC 7):",
                "<ul><li>Start combat with −10 Poise.</li></ul>",
            ]),
        }),
        eq("Heavy Armor", "icons/equipment/chest/breastplate-layered-steel.webp", gearFolder, {
            slot: "armor",
            armorTier: "heavy",
            description: toHtml([
                "Heavy armor (+2 AC over unarmored, base AC 8):",
                "<ul><li>Start combat with −15 Poise.</li><li>Hits reduce damage by 2.</li><li>If you attempt to maneuver into a special position that is difficult terrain, roll a d6; on a 3 or lower, you fail.</li></ul>",
            ]),
        }),
        eq("Riding Horse", "icons/environment/creatures/horse-brown.webp", gearFolder, {
            slot: "mount",
            description: toHtml("A mount; equip before combat to fight Mounted."),
        }),
        eq("Broadhead Arrows", "icons/weapons/ammunition/arrows-barbed-white.webp", gearFolder, {
            slot: "ammunition",
            quantity: 20,
            description: toHtml("Standard arrows for ranged weapons."),
        }),
    ];
}

/* -------------------------------------------- */
/*  Main                                        */
/* -------------------------------------------- */

const PACKS: Record<string, () => FoundryDoc[]> = {
    moves: buildMoves,
    spells: buildSpells,
    equipment: buildEquipment,
};

const force = process.argv.includes("--force");

function hashDocs(docs: FoundryDoc[]): string {
    return crypto.createHash("sha256").update(JSON.stringify(docs)).digest("hex");
}

function packIsUpToDate(pack: string, digest: string): boolean {
    if (force) return false;
    const outDir = path.join(OUT_DIR, pack);
    const stampPath = path.join(SOURCE_DIR, `${pack}.sha256`);
    if (!fs.existsSync(path.join(outDir, "CURRENT")) || !fs.existsSync(stampPath)) return false;
    return fs.readFileSync(stampPath, "utf8").trim() === digest;
}

async function assertPacksUnlocked(packsToBuild: string[]): Promise<void> {
    for (const pack of packsToBuild) {
        const dir = path.join(OUT_DIR, pack);
        if (!fs.existsSync(dir)) continue;
        const db = new ClassicLevel(dir);
        try {
            await db.open();
        } catch (err) {
            const code = (err as { code?: string; cause?: { code?: string } }).cause?.code ?? (err as { code?: string }).code;
            if (code === "LEVEL_LOCKED") {
                console.error(
                    `packs/${pack} changed and is locked by a running world. Close the world in Foundry and retry (or run "npm run build:code" for JS/CSS/template-only updates).`,
                );
                process.exit(1);
            }
            throw err;
        } finally {
            await db.close();
        }
    }
}

const built: { pack: string; docs: FoundryDoc[]; digest: string }[] = [];
for (const [pack, build] of Object.entries(PACKS)) {
    const docs = build();
    const ids = new Set<string>();
    for (const doc of docs) {
        if (ids.has(doc._id)) throw new Error(`Duplicate id ${doc._id} for "${doc.name}" in ${pack}`);
        ids.add(doc._id);
    }
    const digest = hashDocs(docs);
    if (packIsUpToDate(pack, digest)) {
        console.log(`packs/${pack}: up to date (skipped)`);
        continue;
    }
    built.push({ pack, docs, digest });
}

if (built.length) {
    await assertPacksUnlocked(built.map((b) => b.pack));
}

for (const { pack, docs, digest } of built) {
    const srcDir = path.join(SOURCE_DIR, pack);
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.mkdirSync(srcDir, { recursive: true });
    for (const doc of docs) {
        const fileName = `${doc.name.replace(/[^a-zA-Z0-9]+/g, "_")}_${doc._id}.json`;
        fs.writeFileSync(path.join(srcDir, fileName), JSON.stringify(doc, null, 2));
    }

    const outDir = path.join(OUT_DIR, pack);
    fs.rmSync(outDir, { recursive: true, force: true });
    await compilePack(srcDir, outDir);
    fs.writeFileSync(path.join(SOURCE_DIR, `${pack}.sha256`), `${digest}\n`);
    const folders = docs.filter((d) => d._key.startsWith("!folders!")).length;
    console.log(`packs/${pack}: ${docs.length - folders} items, ${folders} folders`);
}
