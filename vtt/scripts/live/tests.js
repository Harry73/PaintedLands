// Live in-browser tests for The Painted Lands (evaluated inside Foundry by scripts/live.ts).
// IMPORTANT: Fixtures ONLY clean up documents they created (never unrelated world encounters or actors).

const tests = [];
function test(name, fn) {
    tests.push({ name, fn });
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg || "assertion failed");
}
function equal(actual, expected, msg) {
    if (actual !== expected) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
async function until(fn, timeoutMs = 5000) {
    const start = Date.now();
    for (;;) {
        const v = fn();
        if (v) return v;
        if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
        await new Promise((r) => setTimeout(r, 50));
    }
}

async function addFromPack(actor, packName, itemName) {
    const pack = game.packs.get(`painted-lands.${packName}`);
    assert(pack, `missing pack ${packName}`);
    const index = await pack.getIndex();
    const entry = index.find((e) => e.name === itemName);
    assert(entry, `missing ${itemName} in ${packName}`);
    const doc = await pack.getDocument(entry._id);
    const [created] = await actor.createEmbeddedDocuments("Item", [doc.toObject()]);
    return created;
}

async function fixture() {
    const scene = await Scene.create({ name: "PL Test Scene", width: 1000, height: 1000, grid: { size: 100 } });
    await scene.view();
    await until(() => canvas.scene?.id === scene.id && canvas.ready);

    const hero = await Actor.create({
        name: "Test Hero",
        type: "character",
        system: {
            health: { value: 40, max: 40 },
            poise: { value: 60 },
            skills: { vagabond: { vigor: 5, finesse: 4, intellect: 4, judgment: 3, allure: 3, edge: 2 } },
        },
    });
    const enemy = await Actor.create({
        name: "Test Bandit",
        type: "character",
        system: {
            health: { value: 30, max: 30 },
            poise: { value: 45 },
        },
    });

    const tokDocs = await scene.createEmbeddedDocuments("Token", [
        { name: hero.name, actorId: hero.id, actorLink: true, x: 200, y: 200 },
        { name: enemy.name, actorId: enemy.id, actorLink: true, x: 500, y: 200 },
    ]);
    const heroTokDoc = tokDocs.find((t) => t.actorId === hero.id);
    const enemyTokDoc = tokDocs.find((t) => t.actorId === enemy.id);
    await until(() => canvas.tokens.get(heroTokDoc.id) && canvas.tokens.get(enemyTokDoc.id));

    const createdCombats = [];
    const extraActors = [];

    return {
        scene,
        hero,
        enemy,
        heroToken: canvas.tokens.get(heroTokDoc.id),
        enemyToken: canvas.tokens.get(enemyTokDoc.id),
        async createCombat(data = {}) {
            const c = await Combat.create({ scene: scene.id, ...data });
            createdCombats.push(c);
            return c;
        },
        trackActor(a) {
            extraActors.push(a);
            return a;
        },
        async cleanup() {
            // Stop any in-flight Foundry floating-text animations before deleting the scratch scene.
            foundry.canvas?.animation?.CanvasAnimation?.terminateAll?.();
            for (const c of createdCombats) {
                if (game.combats.has(c.id)) await c.delete();
            }
            await hero.sheet?.close();
            await enemy.sheet?.close();
            for (const a of extraActors) {
                await a.sheet?.close();
                if (game.actors.has(a.id)) await a.delete();
            }
            if (game.actors.has(hero.id)) await hero.delete();
            if (game.actors.has(enemy.id)) await enemy.delete();
            if (game.scenes.has(scene.id)) await scene.delete();
        },
    };
}

function clickCard(message, action, { shift = false } = {}) {
    const el = document.querySelector(
        `.chat-message[data-message-id="${message.id}"] [data-card-action="${action}"], .chat-message[data-message-id="${message.id}"] [data-action="${action}"]`,
    );
    assert(el, `button ${action} not found on message ${message.id}`);
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: shift }));
}

test("compendium packs loaded (300 moves, 4 spells, 12 gear)", async () => {
    const moves = await game.packs.get("painted-lands.moves").getIndex();
    const spells = await game.packs.get("painted-lands.spells").getIndex();
    const equip = await game.packs.get("painted-lands.equipment").getIndex();
    equal(moves.size, 300, "300 moves");
    equal(spells.size, 4, "4 spells");
    equal(equip.size, 12, "12 sample equipment");
});

test("character sheet renders & equipment toggles update AC + single-slot enforcement", async () => {
    const fx = await fixture();
    try {
        const heavy = await addFromPack(fx.hero, "equipment", "Heavy Armor");
        const light = await addFromPack(fx.hero, "equipment", "Light Armor");
        const [bracer] = await fx.hero.createEmbeddedDocuments("Item", [
            { name: "Iron Bracer", type: "equipment", system: { slot: "offhand", acMod: 1 } },
        ]);
        equal(fx.hero.system.ac, 6, "starts unarmored AC 6");
        await fx.hero.toggleEquipment(bracer);
        equal(fx.hero.system.ac, 7, "offhand +1 AC raises AC to 7");
        await fx.hero.toggleEquipment(heavy);
        equal(fx.hero.system.ac, 9, "Heavy Armor (8) + offhand (+1) = 9");
        // Direct Item update to equip Light Armor must unequip Heavy Armor automatically
        await light.update({ "system.equipped": true });
        await until(() => !heavy.system.equipped && fx.hero.system.ac === 8);
        await fx.hero.sheet.render({ force: true });
        await until(() => fx.hero.sheet.rendered);
    } finally {
        await fx.cleanup();
    }
});

test("vagabond skill roll + escalating Poise reroll chain + superseded card lock + undo", async () => {
    const fx = await fixture();
    try {
        const msg1 = await fx.hero.rollVagabondSkill("vigor", { skipDialog: true });
        assert(msg1, "skill message created");
        await until(() => document.querySelector(`.chat-message[data-message-id="${msg1.id}"] [data-card-action="rerollSkill"]`));

        // Reroll #1 (-5 Poise)
        const before1 = game.messages.size;
        clickCard(msg1, "rerollSkill");
        const msg2 = await until(() => (game.messages.size > before1 ? [...game.messages].at(-1) : null));
        equal(fx.hero.system.poise.value, 55, "first reroll costs 5 Poise (60 -> 55)");
        assert(msg2.content.includes("−10 Poise"), "second reroll button escalates to -10 Poise");

        // Parent card's Reroll button must be disabled so players can't dodge escalating cost
        await until(() => document.querySelector(`.chat-message[data-message-id="${msg1.id}"] [data-card-action="rerollSkill"]`)?.disabled);

        // Reroll #2 (-10 Poise)
        await until(() => document.querySelector(`.chat-message[data-message-id="${msg2.id}"] [data-card-action="rerollSkill"]`));
        const before2 = game.messages.size;
        clickCard(msg2, "rerollSkill");
        const msg3 = await until(() => (game.messages.size > before2 ? [...game.messages].at(-1) : null));
        equal(fx.hero.system.poise.value, 45, "second reroll costs 10 Poise (55 -> 45)");
        assert(msg3.content.includes("−15 Poise"), "third reroll button escalates to -15 Poise");

        // Undo Reroll #2 -> refunds 10 Poise AND re-enables Reroll on msg2
        await until(() => document.querySelector(`.chat-message[data-message-id="${msg3.id}"] [data-card-action="undo"]`));
        clickCard(msg3, "undo");
        await until(() => fx.hero.system.poise.value === 55 && !msg2.flags["painted-lands"]?.rerolled);

        // Insufficient Poise blocks reroll without locking the card; once Poise is raised, reroll works
        await fx.hero.update({ "system.poise.value": 5 });
        const beforeBlocked = game.messages.size;
        clickCard(msg2, "rerollSkill"); // needs 10 Poise, only has 5
        await new Promise((r) => setTimeout(r, 200));
        equal(game.messages.size, beforeBlocked, "blocked reroll posts no new skill card");
        equal(fx.hero.system.poise.value, 5, "blocked reroll does not spend Poise");
        assert(!msg2.flags["painted-lands"]?.rerolled, "blocked reroll does not lock the parent card");

        await fx.hero.update({ "system.poise.value": 10 });
        clickCard(msg2, "rerollSkill"); // now has exactly 10 Poise -> succeeds and lands at 0
        const msg4 = await until(() => (game.messages.size > beforeBlocked ? [...game.messages].at(-1) : null));
        equal(fx.hero.system.poise.value, 0, "reroll with exact 10 Poise drops Poise to 0");
        assert(msg4.content.includes("−15 Poise"), "next reroll escalates to -15 Poise");
    } finally {
        await fx.cleanup();
    }
});

test("poise clamps to [0, 100] across moves, recovery, combat start, and round ramp with exact-delta undo", async () => {
    const fx = await fixture();
    try {
        // Upper clamp: En Garde (+25 Poise) from 90 -> 100, Undo restores 90 (not 75!)
        await fx.hero.update({ "system.poise.value": 90 });
        const enGarde = await addFromPack(fx.hero, "moves", "En Garde");
        const gainCard = await fx.hero.useMove(enGarde, { skipDialog: true });
        equal(fx.hero.system.poise.value, 100, "En Garde (+25) from 90 clamps at 100");
        await until(() => document.querySelector(`.chat-message[data-message-id="${gainCard.id}"] [data-card-action="undo"]`));
        clickCard(gainCard, "undo");
        await until(() => fx.hero.system.poise.value === 90);

        // Lower clamp: Heavy Armor (-15 start Poise) from 10 -> 0, restored to 10 on combat end
        await fx.hero.update({ "system.poise.value": 10 });
        await fx.hero.createEmbeddedDocuments("Item", [
            { name: "Heavy Armor", type: "equipment", system: { slot: "armor", equipped: true, armorTier: "heavy" } },
        ]);
        const combat = await fx.createCombat();
        await combat.createEmbeddedDocuments("Combatant", [{ tokenId: fx.heroToken.id, actorId: fx.hero.id, sceneId: fx.scene.id }]);
        await combat.startCombat();
        await until(() => fx.hero.system.poise.value === 0 && fx.hero.system.poise.preCombat === 10);
        await combat.delete();
        await until(() => fx.hero.system.poise.value === 10 && fx.hero.system.poise.preCombat === null);
    } finally {
        await fx.cleanup();
    }
});

test("two-step attack -> damage flow, live AC hit/miss flipped by tokens, delta-safe Undo, and full token restore", async () => {
    const fx = await fixture();
    try {
        const slash = await addFromPack(fx.hero, "moves", "Flicker Slash");
        await fx.hero.adjustTokens(1, 0);
        await fx.enemy.adjustTokens(0, 1);

        // Target enemy before rolling so the Attack card checks AC automatically!
        fx.enemyToken.setTarget(true, { releaseOthers: true });
        const card = await fx.hero.useMove(slash, { skipDialog: true });
        equal(fx.hero.system.poise.value, 70, "Flicker Slash grants +10 Poise");
        equal(fx.hero.system.tokens.accuracy, 2, "1 existing + 1 gained = 2 Accuracy Tokens");

        // Force attack total to AC - 1 so Attack card shows MISS, then +1 Acc flips it to HIT, then +1 Arm flips it back!
        const st = foundry.utils.deepClone(card.flags["painted-lands"].moveCard);
        st.naturalRoll = 5;
        st.accuracyMod = 0;
        st.targets = [{ actorUuid: fx.enemy.uuid, name: fx.enemy.name, ac: 6 }];
        await card.update({ "flags.painted-lands.moveCard": st, content: card.content });

        // Spend +1 Accuracy Token -> attackTotal becomes 6 vs AC 6 -> Attack card live-updates to HIT!
        await until(() => document.querySelector(`.chat-message[data-message-id="${card.id}"] [data-card-action="spendAccuracyToken"]`));
        clickCard(card, "spendAccuracyToken");
        await until(() => fx.hero.system.tokens.accuracy === 1 && card.content.includes("HIT"));

        // Click Roll Damage -> posts separate Damage card!
        const beforeDmg = game.messages.size;
        clickCard(card, "rollDamage");
        const dmgCard = await until(() => (game.messages.size > beforeDmg ? [...game.messages].at(-1) : null));
        const dmg = dmgCard.flags["painted-lands"].damageCard.totalDamage;
        assert(dmg > 0, "Damage card rolled positive damage");

        // Click Apply Damage on the Damage card -> applies damage to enemy
        await until(() => document.querySelector(`.chat-message[data-message-id="${dmgCard.id}"] [data-card-action="applyDamage"]`));
        const beforeHit = game.messages.size;
        clickCard(dmgCard, "applyDamage");
        const hitMsg = await until(() => (game.messages.size > beforeHit ? [...game.messages].at(-1) : null));
        equal(fx.enemy.system.health.value, 30 - dmg, "Apply Damage deducted rolled damage");

        // Simulate an unrelated subsequent 2-HP Bleed tick BEFORE undoing the hit!
        await fx.enemy.update({ "system.health.value": fx.enemy.system.health.value - 2 });
        const afterBleed = fx.enemy.system.health.value;

        await until(() => document.querySelector(`.chat-message[data-message-id="${hitMsg.id}"] [data-action="undo"]`));
        clickCard(hitMsg, "undo");
        // Delta-based undo must restore ONLY `dmg`, preserving the 2-HP Bleed tick!
        await until(() => fx.enemy.system.health.value === afterBleed + dmg);
        equal(fx.enemy.system.health.value, 28, "undo preserved unrelated 2-HP Bleed damage");

        // Spend defender +1 Arm -> flips Attack card back to MISS, then Undo restores hero Poise, hero Acc, and enemy Arm!
        clickCard(card, "spendArmorToken");
        await until(() => fx.enemy.system.tokens.armor === 0 && card.content.includes("MISS"));

        clickCard(card, "undo");
        await until(
            () =>
                fx.hero.system.poise.value === 60 &&
                fx.hero.system.tokens.accuracy === 1 &&
                fx.enemy.system.tokens.armor === 1,
        );
    } finally {
        await fx.cleanup();
    }
});

test("Knife Juggling Shortblades crit Poise applies on Step 2 Damage roll (not Step 1) and is undoable", async () => {
    const fx = await fixture();
    try {
        const kj = await addFromPack(fx.hero, "moves", "Knife Juggling");
        await fx.hero.adjustTokens(3, 0);
        const card = await fx.hero.useMove(kj, { skipDialog: true });
        // Force naturalRoll = 9, Poise = 50 -> spending 3 Acc pushes to 12 (+15 Poise crit) without granting Poise before Damage!
        const st = foundry.utils.deepClone(card.flags["painted-lands"].moveCard);
        st.naturalRoll = 9;
        st.accuracyTokensSpent = 0;
        await card.update({ "flags.painted-lands.moveCard": st });
        await fx.hero.update({ "system.poise.value": 50 });

        await until(() => document.querySelector(`.chat-message[data-message-id="${card.id}"] [data-card-action="spendAccuracyToken"]`));
        for (let i = 0; i < 3; i++) {
            const expected = 2 - i;
            clickCard(card, "spendAccuracyToken");
            await until(() => fx.hero.system.tokens.accuracy === expected);
        }
        equal(fx.hero.system.poise.value, 50, "crit Poise does NOT fire on Step 1 before Damage is rolled");

        // Click Damage -> grants +15 Poise (50 -> 65), NOT 5+10+15=30!
        const beforeDmg = game.messages.size;
        clickCard(card, "rollDamage");
        const dmgCard = await until(() => (game.messages.size > beforeDmg ? [...game.messages].at(-1) : null));
        await until(() => fx.hero.system.poise.value === 65);

        // Undo Damage card -> refunds the +15 Poise back to 50!
        await until(() => document.querySelector(`.chat-message[data-message-id="${dmgCard.id}"] [data-card-action="undo"]`));
        clickCard(dmgCard, "undo");
        await until(() => fx.hero.system.poise.value === 50);
    } finally {
        await fx.cleanup();
    }
});

test("status effects Proxy works for toggleStatusEffect and Mark Defeated, and unlinked NPC tokens scale independently", async () => {
    const fx = await fixture();
    try {
        // B1: CONFIG.statusEffects preserves the v14 Proxy & "dead"
        await fx.hero.toggleStatusEffect("bleed", { active: true });
        await until(() => fx.hero.statuses.has("bleed"));
        await fx.hero.toggleStatusEffect("dead", { active: true });
        await until(() => fx.hero.statuses.has("dead"));

        // B2: Two unlinked Goblin tokens from one prototype actor both get combat-start & round Poise ramp!
        const proto = fx.trackActor(
            await Actor.create({
                name: "Goblin",
                type: "character",
                system: { health: { value: 20, max: 20 }, poise: { value: 50 } },
                items: [{ name: "Light Armor", type: "equipment", system: { slot: "armor", equipped: true, armorTier: "light" } }],
            }),
        );
        const [t1, t2] = await fx.scene.createEmbeddedDocuments("Token", [
            { name: "Goblin 1", actorId: proto.id, actorLink: false, x: 300, y: 400 },
            { name: "Goblin 2", actorId: proto.id, actorLink: false, x: 400, y: 400 },
        ]);
        const combat = await fx.createCombat({ active: true });
        await combat.createEmbeddedDocuments("Combatant", [
            { tokenId: t1.id, actorId: proto.id, sceneId: fx.scene.id },
            { tokenId: t2.id, actorId: proto.id, sceneId: fx.scene.id },
        ]);
        await combat.startCombat();
        await until(() => t1.actor.system.poise.value === 40 && t2.actor.system.poise.value === 40);
        await combat.finishRound();
        await until(() => t1.actor.system.poise.value === 45 && t2.actor.system.poise.value === 45);
        await combat.delete();
        await until(() => t1.actor.system.poise.value === 50 && t2.actor.system.poise.value === 50);
    } finally {
        await fx.cleanup();
    }
});

test("combat lifecycle: Planning phase before turns, Bleed timing, Poise reversal, rewind no-double-ramp, late join/leave", async () => {
    const fx = await fixture();
    try {
        // Put a 1d4 Bleed on Hero to verify Bleed does NOT tick during Planning, and DOES tick when turn 0 actually starts!
        await fx.hero.createEmbeddedDocuments("ActiveEffect", [
            {
                name: "Bleed (1d4)",
                img: "icons/svg/blood.svg",
                statuses: ["bleed"],
                system: { category: "condition", bleedFormula: "1d4", endsWithCombat: true, summary: "Bleed test" },
            },
        ]);

        const combat = await fx.createCombat({ active: true });
        const created = await combat.createEmbeddedDocuments("Combatant", [
            { tokenId: fx.heroToken.id, actorId: fx.hero.id, sceneId: fx.scene.id },
            { tokenId: fx.enemyToken.id, actorId: fx.enemy.id, sceneId: fx.scene.id },
        ]);
        const cHero = created.find((c) => c.actorId === fx.hero.id);
        const cEnemy = created.find((c) => c.actorId === fx.enemy.id);
        assert(cHero && cEnemy, "both combatants created");

        await combat.startCombat();
        await until(() => fx.hero.system.poise.preCombat === 60 && cHero.initiative === 60 && cEnemy.initiative === 45);
        equal(combat.round, 1, "started in Round 1");
        equal(combat.turn, null, "Round 1 starts in Planning Phase (no active turn yet)");
        equal(combat.combatant, null, "nobody's turn during Planning Phase");
        await new Promise((r) => setTimeout(r, 150));
        equal(fx.hero.system.health.value, 40, "Bleed must NOT tick during Planning Phase");

        // Blind planning right in the Combat Tracker: click per-combatant Plan buttons, then Reveal & Start!
        await ui.combat.render({ force: true });
        await until(
            () =>
                document.querySelector(`#combat [data-pl-action="planCombatant"][data-combatant-id="${cHero.id}"]`) &&
                document.querySelector(`#combat [data-pl-action="planCombatant"][data-combatant-id="${cEnemy.id}"]`),
        );
        let expectedReady = 0;
        for (const [cid, text] of [
            [cHero.id, "Straight Slash on Bandit"],
            [cEnemy.id, "Quick Slash on Hero"],
        ]) {
            const planBtn = await until(() =>
                document.querySelector(`#combat [data-pl-action="planCombatant"][data-combatant-id="${cid}"]`),
            );
            planBtn.click();
            const dlg = await until(() => document.querySelector(`#painted-lands-plan-${cid}`));
            dlg.querySelector('input[name="customAction"]').value = text;
            dlg.querySelector('button[data-action="lockIn"]').click();
            expectedReady++;
            await until(() => (combat.flags["painted-lands"]?.readyList?.length ?? 0) === expectedReady);
        }

        const revealBtn = await until(() => {
            const b = document.querySelector('#combat [data-pl-action="revealRound"]');
            return b && !b.disabled ? b : null;
        });
        const beforeReveal = game.messages.size;
        revealBtn.click();
        await until(() => combat.turn === 0 && combat.combatant?.actorId === fx.hero.id);
        const revealMsg = [...game.messages].slice(beforeReveal).find((m) => m.content.includes("Actions Revealed"));
        assert(revealMsg, "reveal message posted");
        assert(revealMsg.content.includes("Straight Slash on Bandit"), "reveal includes hero action");
        assert(revealMsg.content.indexOf("Test Hero") < revealMsg.content.indexOf("Test Bandit"), "higher Poise listed first");
        // Now that Hero's turn 0 actually started, Bleed MUST have ticked once!
        await until(() => fx.hero.system.health.value < 40);

        // previousTurn from turn 0 returns to Round 1 Planning Phase (turn === null)
        await combat.previousTurn();
        equal(combat.round, 1, "still Round 1");
        equal(combat.phase, "planning", "previousTurn from turn 0 returns to Planning Phase");

        // Advance through both turns of Round 1 -> ending the last turn enters Between Rounds (After Round 1)
        await combat.nextTurn(); // turn 0 (Hero)
        equal(combat.turn, 0);
        await combat.nextTurn(); // turn 1 (Bandit, last combatant)
        equal(combat.turn, 1);
        await combat.nextTurn(); // last combatant ends turn -> Between Rounds!
        await until(() => combat.phase === "between" && fx.hero.system.poise.value === 65 && fx.enemy.system.poise.value === 50);
        equal(combat.round, 1, "Between Rounds stays on Round 1 until GM explicitly opens Round 2");
        equal(combat.turn, null, "nobody's turn while Between Rounds");
        // Initiatives are NOT re-rolled yet while Between Rounds
        equal(cHero.initiative, 60, "initiatives not re-rolled until GM opens Round 2 Planning");

        // GM adjusts Hero's Poise down to 30 while Between Rounds, then explicitly clicks Open Round 2 Planning in the tracker!
        await fx.hero.update({ "system.poise.value": 30 });
        const openNextBtn = await until(() => document.querySelector('#combat [data-pl-action="openNextRound"]'));
        openNextBtn.click();
        await until(() => combat.round === 2 && combat.phase === "planning" && cHero.initiative === 30 && cEnemy.initiative === 50);
        equal(combat.turn, null, "Round 2 starts in Planning Phase (nobody's turn yet)");
        equal(fx.hero.system.poise.value, 30, "opening Round 2 did NOT double-grant Round 1's +5 Poise");

        // Begin Round 2 turn order -> Bandit (50) acts FIRST at turn 0!
        await combat.nextTurn();
        equal(combat.turn, 0, "Round 2 turns start at turn 0");
        equal(combat.combatant?.actorId, fx.enemy.id, "Bandit (50) acts FIRST in Round 2 (not skipped!)");

        // Rewind + re-advance must NOT double-grant Round 1's +5 Poise!
        await combat.previousRound();
        await combat.nextRound();
        await new Promise((r) => setTimeout(r, 200));
        equal(fx.hero.system.poise.value, 30, "rewinding and re-advancing did not double-grant Poise");
        equal(fx.enemy.system.poise.value, 50, "Bandit Poise unchanged on re-advance");
        equal(combat.phase, "planning", "re-entering Round 2 lands in Planning Phase");

        // Late joiner gets snapshot + armor penalty + shield token; removing cleans them up!
        const late = fx.trackActor(
            await Actor.create({
                name: "Late Knight",
                type: "character",
                system: { poise: { value: 50 } },
                items: [
                    { name: "Light Armor", type: "equipment", system: { slot: "armor", equipped: true, armorTier: "light" } },
                    { name: "Shield", type: "equipment", system: { slot: "offhand", equipped: true, isShield: true, combatStartArmorTokens: 1 } },
                ],
            }),
        );
        const [cLate] = await combat.createEmbeddedDocuments("Combatant", [{ actorId: late.id }]);
        await until(() => late.system.poise.preCombat === 50 && late.system.poise.value === 40 && late.system.tokens.armor === 1 && cLate.initiative === 40);
        await combat.deleteEmbeddedDocuments("Combatant", [cLate.id]);
        await until(() => late.system.poise.value === 50 && late.system.poise.preCombat === null && late.system.tokens.armor === 0);

        // End combat -> pre-combat Poise restored, tokens cleared, Bleed removed
        await fx.hero.adjustTokens(2, 1);
        await combat.delete();
        await until(() => fx.hero.system.poise.value === 60 && fx.hero.system.tokens.accuracy === 0 && fx.hero.effects.size === 0);
    } finally {
        await fx.cleanup();
    }
});

test("heavy armor (equipped item): +2 AC (8), -15 start Poise, and -2 hit DR", async () => {
    const fx = await fixture();
    try {
        await fx.hero.update({ "system.poise.value": 50, "system.health.value": 40 });
        await fx.hero.createEmbeddedDocuments("Item", [
            { name: "Heavy Armor", type: "equipment", system: { slot: "armor", equipped: true, armorTier: "heavy" } },
        ]);
        equal(fx.hero.system.ac, 8, "Heavy Armor gives AC 8");
        equal(fx.hero.system.damageReduction, 2, "Heavy Armor gives DR 2");
        equal(fx.hero.system.combatStartPoiseMod, -15, "Heavy Armor gives -15 start Poise");

        const combat = await fx.createCombat();
        const [cHero] = await combat.createEmbeddedDocuments("Combatant", [
            { tokenId: fx.heroToken.id, actorId: fx.hero.id, sceneId: fx.scene.id },
        ]);
        await combat.startCombat();
        await until(() => fx.hero.system.poise.value === 35 && fx.hero.system.poise.preCombat === 50 && cHero.initiative === 35);

        const slash = await addFromPack(fx.enemy, "moves", "Straight Slash");
        const card = await fx.enemy.useMove(slash, { skipDialog: true });
        await until(() => document.querySelector(`.chat-message[data-message-id="${card.id}"] [data-card-action="rollDamage"]`));
        const beforeDmg = game.messages.size;
        clickCard(card, "rollDamage");
        const dmgCard = await until(() => (game.messages.size > beforeDmg ? [...game.messages].at(-1) : null));
        const dmg = dmgCard.flags["painted-lands"].damageCard.totalDamage;
        await until(() => document.querySelector(`.chat-message[data-message-id="${dmgCard.id}"] [data-card-action="applyDamage"]`));
        fx.heroToken.setTarget(true, { releaseOthers: true });
        const beforeMsg = game.messages.size;
        clickCard(dmgCard, "applyDamage", { shift: true });
        const applyMsg = await until(() => (game.messages.size > beforeMsg ? [...game.messages].at(-1) : null));
        const expectedTaken = Math.max(0, dmg - 2);
        equal(fx.hero.system.health.value, 40 - expectedTaken, `Heavy Armor reduced ${dmg} damage by 2 to ${expectedTaken}`);
        assert(applyMsg.content.includes("DR"), "apply card notes DR reduction");

        await combat.delete();
        await until(() => fx.hero.system.poise.value === 50 && fx.hero.system.poise.preCombat === null);
    } finally {
        await fx.cleanup();
    }
});

test("shield & light armor: +1 Armor Token and -10 Poise at combat start", async () => {
    const fx = await fixture();
    try {
        await fx.hero.update({ "system.poise.value": 50 });
        await fx.hero.createEmbeddedDocuments("Item", [
            {
                name: "Light Armor",
                type: "equipment",
                system: { slot: "armor", equipped: true, armorTier: "light" },
            },
            {
                name: "Shield",
                type: "equipment",
                system: { slot: "offhand", equipped: true, isShield: true, combatStartArmorTokens: 1 },
            },
        ]);
        equal(fx.hero.system.ac, 7, "Light Armor gives AC 7 (+1 over unarmored)");
        equal(fx.hero.system.combatStartPoiseMod, -10, "Light Armor tier gives -10 start Poise");
        equal(fx.hero.system.combatStartArmorTokens, 1, "Shield gives +1 start Armor Token");

        const combat = await fx.createCombat();
        const [cHero] = await combat.createEmbeddedDocuments("Combatant", [
            { tokenId: fx.heroToken.id, actorId: fx.hero.id, sceneId: fx.scene.id },
        ]);
        await combat.startCombat();
        await until(
            () =>
                fx.hero.system.poise.value === 40 &&
                fx.hero.system.poise.preCombat === 50 &&
                fx.hero.system.tokens.armor === 1 &&
                cHero.initiative === 40,
        );

        await combat.delete();
        await until(() => fx.hero.system.poise.value === 50 && fx.hero.system.tokens.armor === 0);
    } finally {
        await fx.cleanup();
    }
});

test("character tokens display red Health (bar1) and blue Poise (bar2) bars", async () => {
    const fx = await fixture();
    try {
        equal(fx.hero.prototypeToken.displayBars, CONST.TOKEN_DISPLAY_MODES.ALWAYS, "prototypeToken displays bars");
        equal(fx.hero.prototypeToken.bar1.attribute, "health", "prototypeToken bar1 is health");
        equal(fx.hero.prototypeToken.bar2.attribute, "poise", "prototypeToken bar2 is poise");

        const tokData = (await fx.hero.getTokenDocument({ x: 300, y: 300 })).toObject();
        const [placed] = await fx.scene.createEmbeddedDocuments("Token", [tokData]);
        const bar1 = placed.getBarAttribute("bar1");
        const bar2 = placed.getBarAttribute("bar2");
        equal(bar1?.type, "bar", "bar1 resolves as a resource bar");
        equal(bar1?.value, 40, "bar1 value is health.value");
        equal(bar1?.max, 40, "bar1 max is health.max");
        equal(bar2?.type, "bar", "bar2 resolves as a resource bar");
        equal(bar2?.value, 60, "bar2 value is poise.value");
        equal(bar2?.max, 100, "bar2 max is 100");

        const tokObj = await until(() => canvas.tokens.get(placed.id));
        assert(tokObj.bars.bar1.visible, "bar1 rendered visible on canvas");
        assert(tokObj.bars.bar2.visible, "bar2 rendered visible on canvas");
    } finally {
        await fx.cleanup();
    }
});

test("Tier 1/2 automated statuses (Guard, Adamantium Armor, Stillness, Recklessness) + grayed-out reminders", async () => {
    const fx = await fixture();
    try {
        // 1. Guard halves next incoming hit damage & consumes itself (restorable via Undo!)
        const guard = await addFromPack(fx.hero, "moves", "Guard");
        const adamantium = await addFromPack(fx.hero, "moves", "Adamantium Armor");
        const stillness = await addFromPack(fx.hero, "moves", "Stillness");
        const genesis = await addFromPack(fx.hero, "moves", "Genesis"); // reminder-only (grayed out)

        await fx.hero.useMove(guard, { skipDialog: true });
        await fx.hero.useMove(adamantium, { skipDialog: true });
        await fx.hero.useMove(stillness, { skipDialog: true });
        await fx.hero.useMove(genesis, { skipDialog: true });
        await until(() => fx.hero.effects.size === 4 && fx.hero.system.attackBonus === 1);

        // Verify EffectsPanel renders automated icons colored and Genesis grayed out (.pl-effect-reminder)
        fx.heroToken.control({ releaseOthers: true });
        await until(() => document.querySelectorAll("#painted-lands-effects-panel .pl-effect-icon").length === 4);
        equal(document.querySelectorAll("#painted-lands-effects-panel .pl-effect-reminder").length, 1, "Genesis renders grayed out");

        // Incoming 2x crit (12 crit dmg / 6 non-crit base): Adamantium Armor negates crit (12 -> 6),
        // Guard halves 6 -> 3, and taking 3 HP damage drops Stillness (+1 hit)! Genesis stays untouched.
        const slash = await addFromPack(fx.enemy, "moves", "Swallow Reversal");
        await fx.enemy.update({ "system.poise.value": 95 });
        const card = await fx.enemy.useMove(slash, { skipDialog: true });
        const st = foundry.utils.deepClone(card.flags["painted-lands"].moveCard);
        st.naturalRoll = 11; // 2x crit
        await card.update({ "flags.painted-lands.moveCard": st });

        await until(() => document.querySelector(`.chat-message[data-message-id="${card.id}"] [data-card-action="rollDamage"]`));
        const beforeDmg = game.messages.size;
        clickCard(card, "rollDamage");
        const dmgCard = await until(() => (game.messages.size > beforeDmg ? [...game.messages].at(-1) : null));
        const ds = foundry.utils.deepClone(dmgCard.flags["painted-lands"].damageCard);
        ds.baseDamage = 6;
        ds.nonCritDamage = 6;
        ds.totalDamage = 12;
        await dmgCard.update({ "flags.painted-lands.damageCard": ds });

        await until(() => document.querySelector(`.chat-message[data-message-id="${dmgCard.id}"] [data-card-action="applyDamage"]`));
        fx.heroToken.setTarget(true, { releaseOthers: true });
        const beforeApply = game.messages.size;
        clickCard(dmgCard, "applyDamage", { shift: true });
        const applyMsg = await until(() => (game.messages.size > beforeApply ? [...game.messages].at(-1) : null));
        equal(fx.hero.system.health.value, 37, "Adamantium Armor negated 2x crit (12 -> 6) and Guard halved 6 -> 3 (40 -> 37)");
        equal(fx.hero.effects.size, 1, "Adamantium Armor, Guard, and Stillness consumed; Genesis remains");
        equal(fx.hero.system.attackBonus, 0, "Stillness +1 hit removed on taking damage");

        // Undo the hit -> restores HP AND all 3 consumed effects!
        await until(() => document.querySelector(`.chat-message[data-message-id="${applyMsg.id}"] [data-action="undo"]`));
        clickCard(applyMsg, "undo");
        await until(() => fx.hero.system.health.value === 40 && fx.hero.effects.size === 4 && fx.hero.system.attackBonus === 1);

        // 2. Recklessness grants -1 AC & +1D while Poise >= 50, and auto-expires when Poise drops below 50
        const reckless = await addFromPack(fx.enemy, "moves", "Recklessness");
        await fx.enemy.update({ "system.poise.value": 60 });
        await fx.enemy.useMove(reckless, { skipDialog: true });
        await until(() => fx.enemy.system.ac === 5 && fx.enemy.system.damageDiceBonus === 1);
        await fx.enemy.update({ "system.poise.value": 45 });
        await until(() => fx.enemy.system.ac === 6 && fx.enemy.system.damageDiceBonus === 0);
    } finally {
        await fx.cleanup();
    }
});

test("one-shot next-attack buffs (+1D) apply automatically, appear in EffectsPanel, consume on attack, and restore on Undo", async () => {
    const fx = await fixture();
    try {
        const fullDraw = await addFromPack(fx.hero, "moves", "Full Draw"); // Your next attack has +1D damage
        const slash = await addFromPack(fx.hero, "moves", "Straight Slash"); // base 2d6

        // 1. Execute Full Draw -> grants ActiveEffect (+1D) that shows up on actor & top-right EffectsPanel
        const buffCard = await fx.hero.useMove(fullDraw, { skipDialog: true });
        await until(() => fx.hero.effects.size === 1 && fx.hero.system.damageDiceBonus === 1);
        fx.heroToken.control({ releaseOthers: true });
        await until(() => document.querySelector('#painted-lands-effects-panel .pl-effect-icon'));

        // 2. Execute Straight Slash -> automatically rolls 3d6 (2d6 + 1D) AND consumes Full Draw!
        const atkCard = await fx.hero.useMove(slash, { skipDialog: true });
        equal(atkCard.flags["painted-lands"].moveCard.damageFormula, "3d6", "Full Draw boosted 2d6 -> 3d6");
        await until(() => fx.hero.effects.size === 0 && fx.hero.system.damageDiceBonus === 0);

        // 3. Undo the attack -> restores the consumed Full Draw (+1D) buff!
        await until(() => document.querySelector(`.chat-message[data-message-id="${atkCard.id}"] [data-card-action="undo"]`));
        clickCard(atkCard, "undo");
        await until(() => fx.hero.effects.size === 1 && fx.hero.system.damageDiceBonus === 1);

        // 4. Undo Full Draw -> removes the buff!
        await until(() => document.querySelector(`.chat-message[data-message-id="${buffCard.id}"] [data-card-action="undo"]`));
        clickCard(buffCard, "undo");
        await until(() => fx.hero.effects.size === 0 && fx.hero.system.damageDiceBonus === 0);
    } finally {
        await fx.cleanup();
    }
});

test("planning directly from the Character Sheet Actions tab (Plan -> Lock In -> Unready -> Reveal)", async () => {
    const fx = await fixture();
    try {
        const slash = await addFromPack(fx.hero, "moves", "Straight Slash");
        const swallow = await addFromPack(fx.hero, "moves", "Swallow Reversal"); // Req 90 (hero has 60 -> disabled)
        const combat = await fx.createCombat({ active: true });
        const [cHero] = await combat.createEmbeddedDocuments("Combatant", [
            { tokenId: fx.heroToken.id, actorId: fx.hero.id, sceneId: fx.scene.id },
        ]);
        await combat.startCombat();

        await fx.hero.sheet.render({ force: true });
        await until(() => fx.hero.sheet.rendered);

        // During Planning: banner visible, Swallow Reversal Plan button disabled, Straight Slash Plan button enabled
        const sheetEl = fx.hero.sheet.element;
        assert(sheetEl.querySelector(".pl-plan-banner"), "Planning banner shown on Actions tab");
        const swallowBtn = sheetEl.querySelector(`[data-item-id="${swallow.id}"] [data-action="planMove"]`);
        equal(swallowBtn?.disabled, true, "Swallow Reversal Plan button disabled at 60 Poise");

        // Click Plan on Straight Slash, type note, click Lock In!
        sheetEl.querySelector(`[data-item-id="${slash.id}"] [data-action="planMove"]`).click();
        await until(() => sheetEl.querySelector(".pl-plan-picked")?.textContent?.includes("Straight Slash"));
        const notes = sheetEl.querySelector("[data-plan-notes]");
        notes.value = "on Bandit";
        notes.dispatchEvent(new Event("input", { bubbles: true }));
        sheetEl.querySelector('[data-action="lockInPlan"]').click();
        await until(() => (combat.flags["painted-lands"]?.readyList?.length ?? 0) === 1);
        await until(() => sheetEl.querySelector(".pl-plan-banner.is-ready")?.textContent?.includes("Straight Slash — on Bandit"));

        // Unready clears readyList and puts selection back in draft
        sheetEl.querySelector('[data-action="unreadyPlan"]').click();
        await until(() => (combat.flags["painted-lands"]?.readyList?.length ?? 0) === 0);
        await until(() => sheetEl.querySelector(".pl-plan-picked")?.textContent?.includes("Straight Slash"));

        // Lock in again and GM clicks Reveal & Start -> turns begin & sheet shows Planned chip on Straight Slash!
        sheetEl.querySelector('[data-action="lockInPlan"]').click();
        await until(() => (combat.flags["painted-lands"]?.readyList?.length ?? 0) === 1);
        await ui.combat.render({ force: true });
        const revealBtn = await until(() => document.querySelector('#combat [data-pl-action="revealRound"]:not([disabled])'));
        revealBtn.click();
        await until(() => combat.phase === "turns" && sheetEl.querySelector(`[data-item-id="${slash.id}"].is-planned`));
        assert(sheetEl.querySelector(`[data-item-id="${slash.id}"] [data-action="useMove"]`), "Plan flipped back to Use in Turn Order");
    } finally {
        await fx.cleanup();
    }
});

test("plan selection matches sheet move sort order and disables ineligible moves by Poise req/cost", async () => {
    const fx = await fixture();
    try {
        const straight = await addFromPack(fx.hero, "moves", "Straight Slash"); // -10 Poise, Req None
        const precise = await addFromPack(fx.hero, "moves", "Precision Slash"); // -15 Poise, Req None
        const swallow = await addFromPack(fx.hero, "moves", "Swallow Reversal"); // -30 Poise, Req 90

        // Reorder via item.sort (simulating drag-and-drop: Swallow first, Straight second, Precision third)
        await fx.hero.updateEmbeddedDocuments("Item", [
            { _id: swallow.id, sort: 100 },
            { _id: straight.id, sort: 200 },
            { _id: precise.id, sort: 300 },
        ]);

        // At 10 Poise: Straight Slash (-10) is affordable; Precision Slash (-15) fails cost; Swallow Reversal (Req 90) fails req
        await fx.hero.update({ "system.poise.value": 10 });
        const combat = await fx.createCombat({ active: true });
        const [cHero] = await combat.createEmbeddedDocuments("Combatant", [
            { tokenId: fx.heroToken.id, actorId: fx.hero.id, sceneId: fx.scene.id },
        ]);
        await combat.startCombat();
        await ui.combat.render({ force: true });

        const planBtn = await until(() =>
            document.querySelector(`#combat [data-pl-action="planCombatant"][data-combatant-id="${cHero.id}"]`),
        );
        planBtn.click();
        const dlg = await until(() => document.querySelector(`#painted-lands-plan-${cHero.id}`));
        const opts = [...dlg.querySelectorAll('select[name="presetAction"] optgroup[label="Longblades"] option')];
        equal(opts.map((o) => o.value).join(","), "Swallow Reversal,Straight Slash,Precision Slash", "Plan list matches sheet sort order");
        equal(opts[0].disabled, true, "Swallow Reversal disabled (needs 90 Poise)");
        equal(opts[1].disabled, false, "Straight Slash enabled (costs 10, has 10)");
        equal(opts[2].disabled, true, "Precision Slash disabled (costs 15, only has 10)");
        dlg.querySelector('button[data-action="cancel"]').click();
    } finally {
        await fx.cleanup();
    }
});

test("spell healing posts undoable recovery card", async () => {
    const fx = await fixture();
    try {
        await fx.hero.update({ "system.health.value": 20, "system.poise.value": 30 });
        const spellCard = await ChatMessage.create({
            content: `<div class="pl-card pl-spell-card"><footer class="pl-card-footer"><button type="button" data-card-action="applySpell">Apply</button></footer></div>`,
            flags: {
                "painted-lands": {
                    spellCard: { actorUuid: fx.hero.uuid, spellName: "Enrich the Soul", healHealth: 8, healPoise: 10 },
                },
            },
        });
        await until(() => document.querySelector(`.chat-message[data-message-id="${spellCard.id}"] [data-card-action="applySpell"]`));
        fx.heroToken.setTarget(true, { releaseOthers: true });

        const beforeRec = game.messages.size;
        clickCard(spellCard, "applySpell");
        const recMsg = await until(() => (game.messages.size > beforeRec ? [...game.messages].at(-1) : null));
        equal(fx.hero.system.health.value, 28, "healed +8 Health (20 -> 28)");
        equal(fx.hero.system.poise.value, 40, "recovered +10 Poise (30 -> 40)");

        await until(() => document.querySelector(`.chat-message[data-message-id="${recMsg.id}"] [data-action="undo"]`));
        clickCard(recMsg, "undo");
        await until(() => fx.hero.system.health.value === 20 && fx.hero.system.poise.value === 30);
    } finally {
        await fx.cleanup();
    }
});

test("missed attack blocks Damage Apply (including after +1 Arm), ½ and 2× buttons scale damage", async () => {
    const fx = await fixture();
    try {
        const slash = await addFromPack(fx.hero, "moves", "Straight Slash");
        await fx.enemy.adjustTokens(0, 1);
        fx.enemyToken.setTarget(true, { releaseOthers: true });

        const atkCard = await fx.hero.useMove(slash, { skipDialog: true });
        // Force Attack = 6 vs Enemy AC 6 (barely hits)
        const st = foundry.utils.deepClone(atkCard.flags["painted-lands"].moveCard);
        st.naturalRoll = 6;
        st.accuracyMod = 0;
        st.targets = [{ actorUuid: fx.enemy.uuid, name: fx.enemy.name, ac: 6 }];
        await atkCard.update({ "flags.painted-lands.moveCard": st });

        // Roll Damage (force baseDamage = 8 for deterministic ½ / 2× checks)
        await until(() => document.querySelector(`.chat-message[data-message-id="${atkCard.id}"] [data-card-action="rollDamage"]`));
        const beforeDmg = game.messages.size;
        clickCard(atkCard, "rollDamage");
        const dmgCard = await until(() => (game.messages.size > beforeDmg ? [...game.messages].at(-1) : null));
        const ds = foundry.utils.deepClone(dmgCard.flags["painted-lands"].damageCard);
        ds.baseDamage = 8;
        ds.totalDamage = 8;
        ds.nonCritDamage = 8;
        await dmgCard.update({ "flags.painted-lands.damageCard": ds });

        // Defender spends +1 Arm AFTER damage was rolled -> Attack 6 vs AC 7 is now a MISS!
        clickCard(atkCard, "spendArmorToken");
        await until(() => fx.enemy.system.tokens.armor === 0);

        await until(() => document.querySelector(`.chat-message[data-message-id="${dmgCard.id}"] [data-card-action="applyDamage"][data-mult="1"]`));
        const beforeMiss = game.messages.size;
        document.querySelector(`.chat-message[data-message-id="${dmgCard.id}"] [data-card-action="applyDamage"][data-mult="1"]`).click();
        const missMsg = await until(() => (game.messages.size > beforeMiss ? [...game.messages].at(-1) : null));
        assert(missMsg.content.includes("Missed"), "Apply Damage re-checked live Armor Token and missed");
        equal(fx.enemy.system.health.value, 30, "no damage dealt on miss");

        // Shift-click ½ (floor(8 * 0.5) = 4) and Shift-click 2× (16)
        document
            .querySelector(`.chat-message[data-message-id="${dmgCard.id}"] [data-card-action="applyDamage"][data-mult="0.5"]`)
            .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
        await until(() => fx.enemy.system.health.value === 26);

        document
            .querySelector(`.chat-message[data-message-id="${dmgCard.id}"] [data-card-action="applyDamage"][data-mult="2"]`)
            .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
        await until(() => fx.enemy.system.health.value === 10);
    } finally {
        await fx.cleanup();
    }
});

test("Enrich the Soul timed buffs, Second Wind self-heal, Serrated/Shredding Cleave expiry, Sawtooth Edge & Meteor Cleave", async () => {
    const fx = await fixture();
    try {
        // 1. Enrich the Soul timed buff (+1D/+1 to hit for 3 rounds)
        const buffSpellCard = await ChatMessage.create({
            content: `<div class="pl-card pl-spell-card"><footer class="pl-card-footer"><button type="button" data-card-action="applySpell">Apply</button></footer></div>`,
            flags: {
                "painted-lands": {
                    spellCard: {
                        actorUuid: fx.hero.uuid,
                        spellName: "Enrich the Soul",
                        buff: { damageDice: 1, attackMod: 1, rounds: 3, badge: "+1D/+1", summary: "+1D and +1 to hit for 3 rounds" },
                    },
                },
            },
        });
        await until(() => document.querySelector(`.chat-message[data-message-id="${buffSpellCard.id}"] [data-card-action="applySpell"]`));
        fx.heroToken.setTarget(true, { releaseOthers: true });
        const beforeBuff = game.messages.size;
        clickCard(buffSpellCard, "applySpell");
        const buffApplyMsg = await until(() => (game.messages.size > beforeBuff ? [...game.messages].at(-1) : null));
        await until(() => fx.hero.system.damageDiceBonus === 1 && fx.hero.system.attackBonus === 1);
        await until(() => document.querySelector(`.chat-message[data-message-id="${buffApplyMsg.id}"] [data-action="undo"]`));
        clickCard(buffApplyMsg, "undo");
        await until(() => fx.hero.system.damageDiceBonus === 0 && fx.hero.system.attackBonus === 0);

        // 2. Second Wind self-heal (1d6) + Undo
        await fx.hero.update({ "system.health.value": 20 });
        const sw = await addFromPack(fx.hero, "moves", "Second Wind");
        const swCard = await fx.hero.useMove(sw, { skipDialog: true });
        const healed = swCard.flags["painted-lands"].moveCard.selfHealTotal;
        assert(healed >= 1 && healed <= 6, `Second Wind healed 1d6 (${healed})`);
        equal(fx.hero.system.health.value, 20 + healed, "Second Wind healed hero");
        await until(() => document.querySelector(`.chat-message[data-message-id="${swCard.id}"] [data-card-action="undo"]`));
        clickCard(swCard, "undo");
        await until(() => fx.hero.system.health.value === 20);

        // 3. Sawtooth Edge doubles next Bleed move (1d4 -> 2d4) and consumes itself
        const sawtooth = await addFromPack(fx.hero, "moves", "Sawtooth Edge");
        const lacerate = await addFromPack(fx.hero, "moves", "Lacerating Slice"); // Inflict Bleed 1d4
        await fx.hero.useMove(sawtooth, { skipDialog: true });
        await until(() => fx.hero.effects.size === 1);
        const bleedCard = await fx.hero.useMove(lacerate, { skipDialog: true });
        equal(bleedCard.flags["painted-lands"].moveCard.bleedFormula, "2d4", "Sawtooth Edge doubled 1d4 -> 2d4 Bleed");
        await until(() => fx.hero.effects.size === 0);

        // 4. Meteor Cleave (-1D until Maneuver) clears on Basic Maneuver
        const meteor = await addFromPack(fx.hero, "moves", "Meteor Cleave");
        await fx.hero.update({ "system.poise.value": 80 });
        await fx.hero.useMove(meteor, { skipDialog: true });
        await until(() => fx.hero.system.damageDiceBonus === -1);
        await fx.hero.useBasicAction("basic-maneuver");
        await until(() => fx.hero.system.damageDiceBonus === 0);

        // 5. Shredding Cleave (-1 AC) & Serrated Cleave (1d8 end of round) last through end of Round 2 then expire!
        const combat = await fx.createCombat({ active: true });
        await combat.createEmbeddedDocuments("Combatant", [
            { tokenId: fx.heroToken.id, actorId: fx.hero.id, sceneId: fx.scene.id },
            { tokenId: fx.enemyToken.id, actorId: fx.enemy.id, sceneId: fx.scene.id },
        ]);
        await combat.startCombat();
        const shred = await addFromPack(fx.hero, "moves", "Shredding Cleave");
        const serrate = await addFromPack(fx.hero, "moves", "Serrated Cleave");
        for (const mv of [shred, serrate]) {
            await fx.hero.update({ "system.poise.value": 60 });
            const c = await fx.hero.useMove(mv, { skipDialog: true });
            await until(() => document.querySelector(`.chat-message[data-message-id="${c.id}"] [data-card-action="rollDamage"]`));
            const b = game.messages.size;
            clickCard(c, "rollDamage");
            const dc = await until(() => (game.messages.size > b ? [...game.messages].at(-1) : null));
            await until(() => document.querySelector(`.chat-message[data-message-id="${dc.id}"] [data-card-action="applyDamage"]`));
            fx.enemyToken.setTarget(true, { releaseOthers: true });
            clickCard(dc, "applyDamage", { shift: true });
            await new Promise((r) => setTimeout(r, 150));
        }
        await until(() => fx.enemy.system.ac === 5 && fx.enemy.effects.size === 2);

        // End of Round 1 -> Serrated Cleave ticks 1d8, both survive into Round 2
        const hpBeforeR1End = fx.enemy.system.health.value;
        await combat.finishRound();
        await until(() => fx.enemy.system.health.value < hpBeforeR1End);
        equal(fx.enemy.system.ac, 5, "Shredding Cleave -1 AC persists after Round 1");
        equal(fx.enemy.effects.size, 2, "both effects survive into Round 2");

        // Round 2 -> End of Round 2 -> Serrated Cleave ticks again, then BOTH expire!
        await combat.nextRound();
        const hpBeforeR2End = fx.enemy.system.health.value;
        await combat.finishRound();
        await until(() => fx.enemy.system.health.value < hpBeforeR2End && fx.enemy.effects.size === 0);
        equal(fx.enemy.system.ac, 6, "Shredding Cleave -1 AC expired at end of Round 2");
    } finally {
        await fx.cleanup();
    }
});

async function runTests(filter) {
    const out = [];
    for (const t of tests) {
        if (filter && !t.name.toLowerCase().includes(filter.toLowerCase())) continue;
        const start = Date.now();
        try {
            await t.fn();
            out.push({ name: t.name, ok: true, ms: Date.now() - start });
        } catch (err) {
            out.push({ name: t.name, ok: false, error: err?.stack ?? String(err), ms: Date.now() - start });
        }
    }
    return out;
}
