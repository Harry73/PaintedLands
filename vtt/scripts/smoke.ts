/**
 * Headless smoke test against Foundry's real isomorphic common/server.mjs DataModels + all 300 rulebook moves,
 * Handlebars template compilation, use-before-define check, dice/crit/token math, and flag dot-safety.
 *
 * Usage: node scripts/smoke.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Handlebars from "handlebars";
import { createServer } from "vite";
import { defaultAppDir } from "./foundry-paths.ts";
import { findUseBeforeDefine } from "./use-before-define.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const RULEBOOK = path.resolve(ROOT, "..", "rulebook");
const FOUNDRY_APP = defaultAppDir();

/* -------------------------------------------- */
/*  1. Static checks: templates & use-before-def */
/* -------------------------------------------- */

const ubd = findUseBeforeDefine(ROOT);
assert.deepEqual(ubd, [], `Use-before-define detected:\n${ubd.join("\n")}`);
console.log("ok  use-before-define check");

const templateFiles: string[] = [];
const walkTemplates = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkTemplates(full);
        else if (entry.name.endsWith(".hbs")) templateFiles.push(full);
    }
};
walkTemplates(path.join(ROOT, "static", "templates"));
assert.ok(templateFiles.length >= 10, `expected templates, found ${templateFiles.length}`);
for (const file of templateFiles) {
    Handlebars.precompile(fs.readFileSync(file, "utf8"));
}
console.log(`ok  ${templateFiles.length} Handlebars templates compile`);

/* -------------------------------------------- */
/*  2. Load Foundry common/ + system modules    */
/* -------------------------------------------- */

const foundry = await import(pathToFileURL(path.join(FOUNDRY_APP, "common", "server.mjs")).href);
Object.assign(globalThis, {
    foundry,
    CONFIG: { Actor: { dataModels: {} }, Item: { dataModels: {} }, ActiveEffect: { dataModels: {} } },
});

const vite = await createServer({ server: { middlewareMode: true }, appType: "custom", logLevel: "error" });
try {
    const config = await vite.ssrLoadModule("/src/config.ts");
    const { CharacterModel } = await vite.ssrLoadModule("/src/data/actor.ts");
    const { MoveModel, EquipmentModel, SpellModel } = await vite.ssrLoadModule("/src/data/item.ts");
    const { PaintedLandsEffectModel } = await vite.ssrLoadModule("/src/data/effect.ts");
    const dice = await vite.ssrLoadModule("/src/rules/dice.ts");
    const movesRules = await vite.ssrLoadModule("/src/rules/moves.ts");
    const tokens = await vite.ssrLoadModule("/src/rules/tokens.ts");
    const parser = await vite.ssrLoadModule("/src/rules/move-parser.ts");
    const htmlHelpers = await vite.ssrLoadModule("/src/chat/html.ts");
    const moveRoll = await vite.ssrLoadModule("/src/rolls/move.ts");

    class StandIn extends foundry.abstract.DataModel {
        constructor(...args: any[]) {
            super(...args);
        }
        static defineSchema() {
            return {};
        }
        static TYPES: string[] = [];
    }

    const makeActor = (source: object = {}) => {
        const actor: any = new StandIn();
        actor.items = [];
        actor.system = new CharacterModel(source, { parent: actor });
        return actor;
    };

    const makeItem = (actor: any, name: string, type: string, Model: any, source: object) => {
        const item: any = new StandIn();
        Object.assign(item, { name, type, actor, documentName: "Item" });
        item.system = new Model(source, { parent: item });
        item.system.prepareDerivedData?.();
        return item;
    };

    /* ---------- Actor & Equipment derived data ---------- */
    {
        const actor = makeActor({
            health: { value: 25, max: 30 },
            poise: { value: 50 },
            tokens: { accuracy: 2, armor: 2 }, // should clamp to 2 + 1 = 3
        });
        actor.items.push(
            makeItem(actor, "Light Armor", "equipment", EquipmentModel, {
                slot: "armor",
                armorTier: "light",
                equipped: true,
            }),
            makeItem(actor, "Shield", "equipment", EquipmentModel, {
                slot: "offhand",
                isShield: true,
                combatStartArmorTokens: 1,
                equipped: true,
            }),
            makeItem(actor, "Heavy Armor (stashed)", "equipment", EquipmentModel, {
                slot: "armor",
                armorTier: "heavy",
                acMod: 5,
                equipped: false,
            }),
            makeItem(actor, "Dagger", "equipment", EquipmentModel, {
                slot: "mainhand",
                weaponCategory: "shortblades",
                attackMod: 1,
                equipped: true,
            }),
        );

        const sys = actor.system;
        sys.prepareBaseData();
        // Simulate an ActiveEffect granting +2 AC and +1D damage
        sys.bonuses.ac += 2;
        sys.bonuses.damageDice += 1;
        sys.prepareDerivedData();

        assert.equal(sys.tokens.accuracy, 2, "accuracy preserved");
        assert.equal(sys.tokens.armor, 1, "armor clamped so total <= 3");
        assert.equal(sys.totalTokens, 3);
        assert.equal((sys.poise as any).max, 100, "poise exposes max=100 for Foundry bar2");
        assert.equal(sys.effectiveArmorTier, "light", "equipped Light Armor overrides default none");
        assert.equal(sys.ac, 7 + 2, "AC = 7 (light) + 0 (shield) + 2 (effect) = 9");
        assert.equal(sys.combatStartPoiseMod, -10, "Light Armor tier supplies -10 start Poise");
        assert.equal(sys.combatStartArmorTokens, 1, "Shield supplies +1 start Armor Token");
        assert.equal(sys.damageReduction, 0, "Light Armor has 0 DR");
        assert.equal(sys.attackBonus, 1, "equipped weapon attackMod");
        assert.equal(sys.damageDiceBonus, 1, "+1D from ActiveEffect");
        assert.equal(sys.mainhandWeapon, "shortblades");
        assert.equal(sys.wieldingShield, true);
        assert.equal(sys.dualWielding, false);

        // Equipped Heavy Armor item supplies AC 8, DR 2, and -15 Start Poise
        const heavyActor = makeActor();
        heavyActor.items.push(
            makeItem(heavyActor, "Heavy Armor", "equipment", EquipmentModel, {
                slot: "armor",
                armorTier: "heavy",
                equipped: true,
            }),
        );
        heavyActor.system.prepareBaseData();
        heavyActor.system.prepareDerivedData();
        assert.equal(heavyActor.system.ac, 8, "Equipped Heavy Armor gives AC 8");
        assert.equal(heavyActor.system.damageReduction, 2, "Equipped Heavy Armor gives DR 2");
        assert.equal(heavyActor.system.combatStartPoiseMod, -15, "Equipped Heavy Armor gives -15 Start Poise");

        // Equipment ActiveEffect suppression check
        const unequippedItem = actor.items.find((i: any) => i.name.includes("stashed"));
        const effParent: any = new StandIn({}, { parent: unequippedItem });
        effParent.duration = { expired: false };
        const effModel = new PaintedLandsEffectModel({ category: "buff" }, { parent: effParent });
        assert.equal(effModel.isSuppressed, true, "effect on unequipped gear is suppressed");
    }
    console.log("ok  Actor, Equipment, and ActiveEffect DataModels");

    /* ---------- Token math ---------- */
    {
        const r1 = tokens.applyTokenDelta({ accuracy: 1, armor: 1 }, 2, 0);
        assert.deepEqual(r1.next, { accuracy: 2, armor: 1 });
        assert.equal(r1.addedAccuracy, 1);
        assert.equal(r1.capped, true);

        const r2 = tokens.applyTokenDelta({ accuracy: 2, armor: 1 }, -1, 1);
        assert.deepEqual(r2.next, { accuracy: 1, armor: 2 });
        assert.equal(r2.capped, false);
    }
    console.log("ok  Token cap & delta math");

    /* ---------- Dice, Vagabond tests, Crits, Poise ---------- */
    {
        assert.equal(dice.attackDiceFormula("neutral"), "2d6");
        assert.equal(dice.attackDiceFormula("advantage"), "3d6kh2");
        assert.equal(dice.attackDiceFormula("disadvantage"), "3d6kl2");

        assert.equal(dice.skillDiceFormula("neutral"), "2d6");
        assert.equal(dice.skillDiceFormula("advantage"), "3d6kl2");
        assert.equal(dice.skillDiceFormula("disadvantage"), "3d6kh2");

        assert.equal(dice.evaluateSkillTest([2, 3], 3, "none").outcome, "full");
        assert.equal(dice.evaluateSkillTest([2, 5], 3, "none").outcome, "partial");
        assert.equal(dice.evaluateSkillTest([4, 6], 3, "none").outcome, "failure");
        // -1 to one die flips a 4 against rating 3 into a 3 (partial success!)
        const oneMod = dice.evaluateSkillTest([4, 6], 3, "one-minus-1");
        assert.equal(oneMod.outcome, "partial");
        assert.deepEqual(oneMod.adjustedDice, [3, 6]);
        // -1 to both dice flips [4, 4] against rating 3 into [3, 3] (full success!)
        assert.equal(dice.evaluateSkillTest([4, 4], 3, "both-minus-1").outcome, "full");

        const rules = [
            { rolls: [11], multiplier: 2, text: "Deal 2x damage" },
            { rolls: [12], instantKill: true, text: "Instant Kill" },
        ];
        // Non-shortblade: Accuracy Token cannot unlock crit
        assert.equal(dice.matchCritRule(rules, 10, 2, false), null);
        // Shortblade: natural 10 + 1 Acc -> 11 (2x); +2 Acc -> 12 (Instant Kill)
        assert.equal(dice.matchCritRule(rules, 10, 1, true)?.multiplier, 2);
        assert.equal(dice.matchCritRule(rules, 10, 2, true)?.instantKill, true);

        // Focus crit-range expansion lowers the minimum crit threshold by 1 (11-12 -> 10-11-12)
        const expanded = dice.expandCritRules(rules, 1);
        assert.deepEqual(expanded[0].rolls, [10, 11]);
        assert.equal(dice.matchCritRule(expanded, 10, 0, false)?.multiplier, 2);

        assert.equal(dice.rerollPoiseCost(0), 5);
        assert.equal(dice.rerollPoiseCost(1), 10);
        assert.equal(dice.rerollPoiseCost(2), 15);
        assert.equal(dice.clampPoise(-25), 0);
        assert.equal(dice.clampPoise(0), 0);
        assert.equal(dice.clampPoise(50), 50);
        assert.equal(dice.clampPoise(100), 100);
        assert.equal(dice.clampPoise(135), 100);
        assert.equal(dice.roundEndPoiseGain(1), 5);
        assert.equal(dice.roundEndPoiseGain(3), 15);

        // Move Poise eligibility (checks both requirement AND negative cost)
        assert.equal(movesRules.checkMovePoiseEligibility({ poiseRequirement: 70, poiseCost: -20 }, 70).eligible, true);
        assert.equal(movesRules.checkMovePoiseEligibility({ poiseRequirement: 70, poiseCost: -20 }, 65).eligible, false);
        assert.equal(movesRules.checkMovePoiseEligibility({ poiseRequirement: 70, poiseCost: -20 }, 65).reason, "needs 70 Poise");
        assert.equal(movesRules.checkMovePoiseEligibility({ poiseRequirement: 0, poiseCost: -15 }, 15).eligible, true);
        assert.equal(movesRules.checkMovePoiseEligibility({ poiseRequirement: 0, poiseCost: -15 }, 10).eligible, false);
        assert.equal(movesRules.checkMovePoiseEligibility({ poiseRequirement: 0, poiseCost: -15 }, 10).reason, "costs 15 Poise");
        assert.equal(movesRules.checkMovePoiseEligibility({ poiseRequirement: 0, poiseCost: 20 }, 0).eligible, true);

        // Move ordering respects item.sort before rulebook order
        const fakeA: any = { sort: 200, system: { order: 1 } };
        const fakeB: any = { sort: 100, system: { order: 10 } };
        assert.deepEqual([fakeA, fakeB].sort(movesRules.compareMoveItems), [fakeB, fakeA], "item.sort overrides rulebook order");

        // CharacterModel schema clamps Poise to [0, 100]
        const overPoise = makeActor({ poise: { value: 140, preCombat: 120 } });
        assert.equal(overPoise.system.poise.value, 100, "poise.value clamps at 100");
        assert.equal(overPoise.system.poise.preCombat, 100, "poise.preCombat clamps at 100");
        const underPoise = makeActor({ poise: { value: -15, preCombat: -5 } });
        assert.equal(underPoise.system.poise.value, 0, "poise.value clamps at 0");
        assert.equal(underPoise.system.poise.preCombat, 0, "poise.preCombat clamps at 0");
        assert.equal(moveRoll.adjustDamageDice("2d6", 1), "3d6");
        assert.equal(moveRoll.adjustDamageDice("1d4", -2), "1d4");
    }
    console.log("ok  Dice, Vagabond evaluation, Crit & Shortblade token rules, Poise math");

    /* ---------- All 300 rulebook moves ---------- */
    {
        const actor = makeActor();
        let count = 0;
        const byName = new Map<string, any>();

        for (const [skillKey, meta] of Object.entries(config.WEAPON_SKILLS) as [string, { file: string }][]) {
            const raw = JSON.parse(fs.readFileSync(path.join(RULEBOOK, meta.file), "utf8"));
            assert.equal(raw.length, 50, `${meta.file} should have 50 moves`);
            for (const m of raw) {
                const keepIndent = (s: string) => {
                    const match = s.match(/^(\s*)\*\s*(.*)$/);
                    return match ? `${match[1]}${match[2].trim()}` : s.trim();
                };
                const item = makeItem(actor, m.name, "move", MoveModel, {
                    weaponSkill: skillKey,
                    order: Number.parseInt(m.order, 10),
                    poiseRequirement: parser.parsePoiseNumber(m.poise_requirement),
                    poiseCost: parser.parsePoiseNumber(m.poise_cost),
                    additionalRequirements: (m.additional_requirements ?? []).map(keepIndent).filter((s: string) => s.trim() && s.trim().toLowerCase() !== "none"),
                    effects: (m.effects ?? []).map(keepIndent).filter((s: string) => s.trim() && s.trim().toLowerCase() !== "none"),
                    description: (m.description ?? []).join(" "),
                });
                byName.set(`${skillKey}/${m.name}`, item.system);
                count++;
            }
        }
        assert.equal(count, 300, "all 300 moves validated");

        // Spot-check key moves across movesets
        const swallow = byName.get("longblades/Swallow Reversal");
        assert.equal(swallow.poiseRequirement, 90);
        assert.equal(swallow.poiseCost, -30);
        assert.equal(swallow.automation.damageFormula, "4d6");
        assert.equal(swallow.automation.critRules.length, 2);
        assert.equal(swallow.automation.critRules.find((r: any) => r.rolls.includes(12)).instantKill, true);
        assert.equal(swallow.automation.critRules.find((r: any) => r.rolls.includes(11)).multiplier, 2);

        const flicker = byName.get("longblades/Flicker Slash");
        assert.equal(flicker.poiseCost, 10);
        assert.equal(flicker.automation.gainAccuracyTokens, 1);

        const enGarde = byName.get("longblades/En Garde");
        assert.equal(enGarde.poiseCost, 25);
        assert.equal(enGarde.automation.isAttack, false);

        const stunning = byName.get("longblades/Stunning Slash");
        assert.deepEqual(stunning.automation.d6Roll?.stunOn, [6]);

        const jesting = byName.get("polearms/Jesting Thrust");
        assert.equal(jesting.automation.d6Roll?.poiseLossTimes5, true);

        // Paragon's inline "Critical Strike: 2x Damage on 12" must parse into critRules
        const paragon = byName.get("blunt/Paragon");
        assert.equal(paragon.automation.critRules.length, 1, "Paragon has 1 crit rule");
        assert.deepEqual(paragon.automation.critRules[0].rolls, [12]);
        assert.equal(paragon.automation.critRules[0].multiplier, 2);

        // Conditional / granted crit blocks ("...has the following:") must NOT become unconditional critRules
        // and must preserve their On Attack Roll text in notes!
        for (const key of [
            "axes/Endreaver",
            "axes/Culling Cleave",
            "polearms/Willbreaker",
            "ranged/Big Game Hunting",
            "ranged/Hunter's Mark",
            "ranged/Broadhead Shot",
            "shortblades/Backup Slice",
            "shortblades/Ambush Slice",
        ]) {
            const mv = byName.get(key);
            assert.equal(mv.automation.critRules.length, 0, `${key} conditional crit must not be unconditional`);
            assert.ok(
                mv.automation.notes.some((n: string) => /On Attack Roll/i.test(n)),
                `${key} must keep its conditional crit text in notes`,
            );
        }

        // All 11 unconditional "next attack" / "next move" buffs & debuffs parse cleanly
        assert.deepEqual(byName.get("axes/Sharpen").automation.nextAttackEffects[0], {
            target: "self",
            damageDice: 1,
            badge: "+1D",
            summary: "Your next attack gains +1D damage",
        });
        assert.equal(byName.get("axes/Death's Edge").automation.nextAttackEffects[0]?.damageDice, 2);
        assert.equal(byName.get("ranged/Full Draw").automation.nextAttackEffects[0]?.damageDice, 1);
        assert.equal(byName.get("shortblades/Ready For The Kill").automation.nextAttackEffects[0]?.damageDice, 1);
        assert.equal(byName.get("shortblades/Sharpen").automation.nextAttackEffects[0]?.damageDice, 1);
        assert.equal(byName.get("shortblades/Sharpen").automation.nextAttackEffects[0]?.critBonusDamageDice, 1);
        assert.equal(byName.get("shortblades/Stiletto").automation.nextAttackEffects[0]?.damageDice, 2);
        assert.equal(byName.get("shortblades/Stiletto").automation.nextAttackEffects[0]?.critBonusDamageDice, 1);
        assert.equal(byName.get("shortblades/Focus").automation.nextAttackEffects[0]?.critRangeExpand, 1);
        assert.equal(byName.get("polearms/Weakening Thrust").automation.nextAttackEffects[0]?.target, "target");
        assert.equal(byName.get("polearms/Weakening Thrust").automation.nextAttackEffects[0]?.damageDice, -1);
        assert.equal(byName.get("ranged/Weakening Shot").automation.nextAttackEffects[0]?.damageDice, -1);
        assert.equal(byName.get("polearms/Pinning Thrust").automation.nextAttackEffects[0]?.attackMod, -1);
        assert.equal(byName.get("polearms/Entrenched Thrust").automation.nextAttackEffects[0]?.attackMod, -1);
        // Conditional next-attack debuff (Backup Shot) must stay in notes rather than firing unconditionally
        assert.equal(byName.get("ranged/Backup Shot").automation.nextAttackEffects.length, 0);

        // Tier 1 & 2 automated long-lived status effects (colored)
        const expectedAuto = [
            ["axes/Shredding Cleave", "target", "end-of-next-round", { acMod: -1 }],
            ["axes/Axe of the Woodsman", "target", "end-of-next-round", { acMod: -1 }],
            ["polearms/Faltering Thrust", "target", "end-of-next-round", { acMod: -1 }],
            ["blunt/Dazzling Smite", "target", "end-of-round", { attackMod: -1 }],
            ["polearms/Lance of Longinus", "target", "end-of-next-round", { acMod: -1, attackMod: -1, damageDice: -1 }],
            ["axes/Serrated Cleave", "target", "end-of-next-round", { endOfRoundDamageFormula: "1d8" }],
            ["shortblades/Fleet Footwork", "self", "end-of-round", { acMod: 2 }],
            ["longblades/Superior Shield Arm", "self", "end-of-next-round", { acMod: -1 }],
            ["blunt/Dual Tactics", "self", "end-of-next-round", { attackMod: 1 }],
            ["ranged/Stillness", "self", "on-damage", { attackMod: 1 }],
            ["axes/Recklessness", "self", "below-poise-50", { acMod: -1, damageDice: 1 }],
            ["axes/Meteor Cleave", "self", "on-maneuver", { damageDice: -1 }],
            ["blunt/Guard", "self", "next-turn-start", { halfNextIncomingHit: true }],
            ["blunt/Adamantium Armor", "self", "combat", { ignoreNextCrit: true }],
            ["shortblades/Sawtooth Edge", "self", "combat", { doubleNextBleed: true }],
        ] as const;
        for (const [key, target, dur, props] of expectedAuto) {
            const eff = byName.get(key).automation.statusEffects.find((s: any) => !s.reminderOnly);
            assert.ok(eff, `${key} should parse an automated status effect`);
            assert.equal(eff.target, target, `${key} target`);
            assert.equal(eff.duration, dur, `${key} duration`);
            for (const [k, v] of Object.entries(props)) {
                assert.equal(eff[k], v, `${key}.${k}`);
            }
        }

        // Tier 2 & 3 reminder-only icons (grayed out) + zero false positives on instant "This attack ..." moves
        for (const key of [
            "ranged/Genesis",
            "longblades/Eclipse",
            "blunt/Paragon",
            "axes/Cascade",
            "shortblades/Walk in Shadows",
            "axes/Grievous Cleave",
            "blunt/Taunt",
            "ranged/Hunter's Mark",
            "polearms/Spear of the Desert",
        ]) {
            const rem = byName.get(key).automation.statusEffects.find((s: any) => s.reminderOnly);
            assert.ok(rem, `${key} should parse a reminder-only status`);
        }
        for (const key of ["longblades/Pursuit Slash", "longblades/Riposte", "ranged/Double Tap", "ranged/Delayed Shot"]) {
            assert.equal(byName.get(key).automation.statusEffects.length, 0, `${key} must not create a lingering status`);
        }

        // Verify nested bullet indentation survives MoveModel (trim: false) and renders nested <ul> HTML
        const quickSlice = byName.get("shortblades/Quick Slice");
        assert.ok(quickSlice.effects.some((e: string) => e.startsWith("  ")), "Quick Slice preserves 2-space nested effect indentation");
        const quickSliceHtml = htmlHelpers.renderNestedListHtml(quickSlice.effects);
        assert.ok(quickSliceHtml.includes("<ul><li>Damage: 1d4</li>"), "Quick Slice renders nested <ul> for Damage");
        assert.ok(quickSliceHtml.includes("Critical Strike:<ul><li>On Attack Roll"), "Quick Slice nests On Attack Roll under Critical Strike");

        // Second Wind parses unconditional self-heal
        assert.equal(byName.get("longblades/Second Wind").automation.selfHealFormula, "1d6");

        // SpellModel sanity check
        const sp = makeItem(actor, "Spiritbolt", "spell", SpellModel, {
            school: "spiritwresting",
            spiritualRequirement: "aggressive or vengeful spirit",
            charged: true,
            capturedSpirit: "Vengeful Bandit",
            options: ["Deal 3d10 damage to a single target"],
        });
        assert.equal(sp.system.charged, true);
    }
    console.log("ok  All 300 rulebook moves + SpellModel parsed and validated");

    /* ---------- Flag dot-expansion safety & HTML escaping ---------- */
    {
        const flagField = new foundry.data.fields.DocumentFlagsField();
        const sampleState = {
            actorUuid: "Scene.abc.Token.def.Actor.ghi",
            actorName: "Hero",
            moveName: "<script>alert(1)</script> Slash & <Burn>",
            weaponSkill: "shortblades",
            order: 4,
            poiseCost: -15,
            isAttack: true,
            mode: "advantage",
            naturalRoll: 10,
            attackDice: [
                { value: 6, faces: 6, active: true, discarded: false },
                { value: 4, faces: 6, active: true, discarded: false },
                { value: 1, faces: 6, active: false, discarded: true },
            ],
            accuracyMod: 1,
            accuracyTokensSpent: 1,
            targets: [{ actorUuid: "Scene.abc.Token.xyz.Actor.target", name: "Bandit <Boss>", ac: 12 }],
            damageFormula: "2d4",
            damageFlatBonus: 0,
            nonlethal: false,
            critRules: [{ rolls: [11], multiplier: 2, text: "Deal 2x damage" }],
            poiseDamage: 5,
            bleedFormula: "1d4",
            tokensGainedText: "",
            maneuver: "",
            aoe: "",
            positionalNote: "",
            notes: [],
            armorTokenSpends: [["Scene.abc.Token.xyz.Actor.target", "Bandit <Boss>", 1]],
        };

        const cleaned = flagField.clean({ [config.SYSTEM_ID]: { moveCard: sampleState } });
        assert.deepEqual(
            cleaned[config.SYSTEM_ID].moveCard.armorTokenSpends,
            [["Scene.abc.Token.xyz.Actor.target", "Bandit <Boss>", 1]],
            "tuple array survives DocumentFlagsField cleaning without dot expansion",
        );

        // Positive control: prove a dotted object key WOULD have been expanded by Foundry!
        const badCleaned = flagField.clean({ [config.SYSTEM_ID]: { bad: { "Scene.a.Token.b": 1 } } });
        assert.equal(badCleaned[config.SYSTEM_ID].bad["Scene.a.Token.b"], undefined, "positive control: dotted key expands");

        const html = moveRoll.renderMoveCardHtml(sampleState);
        assert.ok(!html.includes("<script>"), "HTML escaping neutralizes script tags in moveName");
        assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt; Slash &amp; &lt;Burn&gt;"), "move name escaped");
        assert.ok(html.includes("Bandit &lt;Boss&gt;"), "defender name escaped");
        assert.ok(html.includes("Critical Strike!"), "Shortblade +1 Accuracy Token triggered nat 10 -> 11 crit!");
        assert.ok(html.includes("MISS"), "Attack 12 vs AC 12+1=13 shows live MISS verdict");
        assert.ok(html.includes('data-card-action="rollDamage"'), "Attack card exposes separate Damage button");

        const dmgHtml = moveRoll.renderDamageCardHtml({
            actorUuid: sampleState.actorUuid,
            actorName: sampleState.actorName,
            moveName: sampleState.moveName,
            weaponSkill: "shortblades",
            order: 4,
            damageFormula: "2d4",
            baseDamage: 6,
            damageDice: [
                { value: 3, faces: 4, active: true, discarded: false },
                { value: 3, faces: 4, active: true, discarded: false },
            ],
            damageFlatBonus: 0,
            nonlethal: false,
            crit: { rolls: [11], multiplier: 2, text: "Deal 2x damage" },
            bonusCritDamage: 0,
            bonusCritDice: [],
            totalDamage: 12,
            instantKill: false,
            nonCritDamage: 6,
            d6Lines: [],
            poiseDamage: 5,
            nonCritPoiseDamage: 5,
            bleedFormula: "1d4",
            stun: false,
            nonCritStun: false,
            hitTargetUuids: [],
        });
        assert.ok(!dmgHtml.includes("<script>"), "Damage card escapes moveName");
        assert.ok(dmgHtml.includes(">12<"), "Damage card displays 2x crit total 12");
        assert.ok(dmgHtml.includes("applyDamage"), "Damage card exposes Apply Damage button");
    }
    console.log("ok  Flag dot-safety positive control & chat card HTML escaping");

    console.log("\nAll smoke checks passed.");
} finally {
    await vite.close();
}
