// Live in-browser tests for The Painted Lands (evaluated inside Foundry by scripts/live.ts).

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
            armorTier: "light",
            skills: { vagabond: { vigor: 5, finesse: 4, intellect: 4, judgment: 3, allure: 3, edge: 2 } },
        },
    });
    const enemy = await Actor.create({
        name: "Test Bandit",
        type: "character",
        system: {
            health: { value: 30, max: 30 },
            poise: { value: 45 },
            armorTier: "none",
        },
    });

    const tokDocs = await scene.createEmbeddedDocuments("Token", [
        { name: hero.name, actorId: hero.id, actorLink: true, x: 200, y: 200 },
        { name: enemy.name, actorId: enemy.id, actorLink: true, x: 500, y: 200 },
    ]);
    const heroTokDoc = tokDocs.find((t) => t.actorId === hero.id);
    const enemyTokDoc = tokDocs.find((t) => t.actorId === enemy.id);
    await until(() => canvas.tokens.get(heroTokDoc.id) && canvas.tokens.get(enemyTokDoc.id));

    return {
        scene,
        hero,
        enemy,
        heroToken: canvas.tokens.get(heroTokDoc.id),
        enemyToken: canvas.tokens.get(enemyTokDoc.id),
        async cleanup() {
            for (const c of [...game.combats]) await c.delete();
            await hero.sheet?.close();
            await enemy.sheet?.close();
            await hero.delete();
            await enemy.delete();
            await scene.delete();
        },
    };
}

function clickCard(message, action, { shift = false } = {}) {
    const el = document.querySelector(`.chat-message[data-message-id="${message.id}"] [data-card-action="${action}"], .chat-message[data-message-id="${message.id}"] [data-action="${action}"]`);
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

test("character sheet renders & equipment toggles update AC", async () => {
    const fx = await fixture();
    try {
        const shield = await addFromPack(fx.hero, "equipment", "Shield");
        const heavy = await addFromPack(fx.hero, "equipment", "Heavy Armor");
        equal(fx.hero.system.ac, 7, "starts at Light Armor AC 7");
        await fx.hero.toggleEquipment(shield);
        equal(fx.hero.system.ac, 8, "Shield adds +1 AC");
        await fx.hero.toggleEquipment(heavy);
        equal(fx.hero.system.ac, 9, "Heavy Armor (8) + Shield (1) = 9");
        await fx.hero.sheet.render({ force: true });
        await until(() => fx.hero.sheet.rendered);
    } finally {
        await fx.cleanup();
    }
});

test("vagabond skill roll + escalating Poise reroll + undo", async () => {
    const fx = await fixture();
    try {
        const msg1 = await fx.hero.rollVagabondSkill("vigor", { skipDialog: true });
        assert(msg1, "skill message created");
        await until(() => document.querySelector(`.chat-message[data-message-id="${msg1.id}"] [data-card-action="rerollSkill"]`));

        const beforeCount = game.messages.size;
        clickCard(msg1, "rerollSkill");
        const msg2 = await until(() => (game.messages.size > beforeCount ? [...game.messages].at(-1) : null));
        equal(fx.hero.system.poise.value, 55, "first reroll costs 5 Poise (60 -> 55)");
        assert(msg2.content.includes("−10 Poise"), "second reroll button escalates to -10 Poise");

        await until(() => document.querySelector(`.chat-message[data-message-id="${msg2.id}"] [data-card-action="undo"]`));
        clickCard(msg2, "undo");
        await until(() => fx.hero.system.poise.value === 60);
        equal(fx.hero.system.poise.value, 60, "undo refunded 5 Poise");
    } finally {
        await fx.cleanup();
    }
});

test("move execution, post-roll Accuracy & Armor Tokens, Apply, and Undo", async () => {
    const fx = await fixture();
    try {
        const slash = await addFromPack(fx.hero, "moves", "Flicker Slash");
        await fx.hero.adjustTokens(1, 0);
        await fx.enemy.adjustTokens(0, 1);

        const card = await fx.hero.useMove(slash, { skipDialog: true });
        equal(fx.hero.system.poise.value, 70, "Flicker Slash grants +10 Poise");
        equal(fx.hero.system.tokens.accuracy, 2, "1 existing + 1 gained = 2 Accuracy Tokens");

        await until(() => document.querySelector(`.chat-message[data-message-id="${card.id}"] [data-card-action="spendAccuracyToken"]`));
        clickCard(card, "spendAccuracyToken");
        await until(() => fx.hero.system.tokens.accuracy === 1);

        fx.enemyToken.setTarget(true, { releaseOthers: true });
        clickCard(card, "spendArmorToken");
        await until(() => fx.enemy.system.tokens.armor === 0);

        const beforeApply = game.messages.size;
        clickCard(card, "applyMove", { shift: true });
        const applyMsg = await until(() => (game.messages.size > beforeApply ? [...game.messages].at(-1) : null));
        assert(fx.enemy.system.health.value < 30, "enemy took damage on Shift-Apply");

        await until(() => document.querySelector(`.chat-message[data-message-id="${applyMsg.id}"] [data-action="undo"]`));
        clickCard(applyMsg, "undo");
        await until(() => fx.enemy.system.health.value === 30);

        clickCard(card, "undo");
        await until(() => fx.hero.system.poise.value === 60);
    } finally {
        await fx.cleanup();
    }
});

test("combat lifecycle: Poise order, blind planning reveal, round ramp, and pre-combat Poise restore", async () => {
    const fx = await fixture();
    try {
        const combat = await Combat.create({ scene: fx.scene.id });
        const created = await combat.createEmbeddedDocuments("Combatant", [
            { tokenId: fx.heroToken.id, actorId: fx.hero.id, sceneId: fx.scene.id },
            { tokenId: fx.enemyToken.id, actorId: fx.enemy.id, sceneId: fx.scene.id },
        ]);
        const cHero = created.find((c) => c.actorId === fx.hero.id);
        const cEnemy = created.find((c) => c.actorId === fx.enemy.id);
        assert(cHero && cEnemy, "both combatants created");

        await combat.startCombat();
        await until(() => fx.hero.system.poise.preCombat === 60 && cHero.initiative === 60 && cEnemy.initiative === 45);

        // Blind planning: lock in both, then reveal
        game.paintedLands.openPlanning();
        await until(
            () =>
                document.querySelector(`#painted-lands-blind-planning [data-combatant-id="${cHero.id}"]`) &&
                document.querySelector(`#painted-lands-blind-planning [data-combatant-id="${cEnemy.id}"]`),
        );
        let expectedReady = 0;
        for (const [cid, text] of [
            [cHero.id, "Straight Slash on Bandit"],
            [cEnemy.id, "Quick Slash on Hero"],
        ]) {
            const row = await until(() => document.querySelector(`#painted-lands-blind-planning [data-combatant-id="${cid}"]`));
            row.querySelector('input[name="customAction"]').value = text;
            row.querySelector('[data-action="lockIn"]').click();
            expectedReady++;
            await until(() => (combat.flags["painted-lands"]?.readyList?.length ?? 0) === expectedReady);
        }

        const revealBtn = await until(() => {
            const b = document.querySelector('#painted-lands-blind-planning [data-action="revealRound"]');
            return b && !b.disabled ? b : null;
        });
        const beforeReveal = game.messages.size;
        revealBtn.click();
        const revealMsg = await until(() => (game.messages.size > beforeReveal ? [...game.messages].at(-1) : null));
        assert(revealMsg.content.includes("Straight Slash on Bandit"), "reveal includes hero action");
        assert(revealMsg.content.indexOf("Test Hero") < revealMsg.content.indexOf("Test Bandit"), "higher Poise listed first");

        // Advance to Round 2 -> everyone gains +5 Poise
        await combat.nextRound();
        await until(() => fx.hero.system.poise.value === 65 && fx.enemy.system.poise.value === 50);

        // End combat -> pre-combat Poise restored, tokens cleared
        await fx.hero.adjustTokens(2, 1);
        await combat.delete();
        await until(() => fx.hero.system.poise.value === 60 && fx.hero.system.tokens.accuracy === 0);
    } finally {
        await fx.cleanup();
    }
});

test("heavy armor: +2 AC (8), -15 starting combat Poise, and -2 hit damage reduction", async () => {
    const fx = await fixture();
    try {
        // Reset base armorTier to none, equip Heavy Armor with full rule properties
        await fx.hero.update({ "system.armorTier": "none", "system.poise.value": 50, "system.health.value": 40 });
        const [heavy] = await fx.hero.createEmbeddedDocuments("Item", [
            {
                name: "Heavy Armor",
                type: "equipment",
                img: "icons/equipment/chest/breastplate-layered-steel.webp",
                system: {
                    slot: "armor",
                    equipped: true,
                    armorTier: "heavy",
                    damageReduction: 2,
                    combatStartPoiseMod: -15,
                    description:
                        "<p>Heavy armor (+2 AC, base AC 8): start combat with −15 Poise; hits reduce damage by 2; attempting to maneuver into a difficult-terrain special position requires a d6 (3 or lower fails).</p>",
                },
            },
        ]);
        assert(heavy, "heavy armor created");
        equal(fx.hero.system.ac, 8, "Heavy Armor gives AC 8 (6 + 2)");
        equal(fx.hero.system.damageReduction, 2, "Heavy Armor gives 2 DR");
        equal(fx.hero.system.combatStartPoiseMod, -15, "Heavy Armor gives -15 combat start Poise");

        // Start combat -> Poise drops 50 -> 35, preCombat recorded as 50
        const combat = await Combat.create({ scene: fx.scene.id });
        const [cHero] = await combat.createEmbeddedDocuments("Combatant", [
            { tokenId: fx.heroToken.id, actorId: fx.hero.id, sceneId: fx.scene.id },
        ]);
        await combat.startCombat();
        await until(() => fx.hero.system.poise.value === 35 && fx.hero.system.poise.preCombat === 50 && cHero.initiative === 35);

        // Apply a move hit -> reduced by 2 DR
        const slash = await addFromPack(fx.enemy, "moves", "Straight Slash");
        const card = await fx.enemy.useMove(slash, { skipDialog: true });
        await until(() => document.querySelector(`.chat-message[data-message-id="${card.id}"] [data-card-action="applyMove"]`));
        const dmg = card.flags["painted-lands"].moveCard.baseDamage;
        fx.heroToken.setTarget(true, { releaseOthers: true });
        const beforeMsg = game.messages.size;
        clickCard(card, "applyMove", { shift: true });
        const applyMsg = await until(() => (game.messages.size > beforeMsg ? [...game.messages].at(-1) : null));
        const expectedTaken = Math.max(0, dmg - 2);
        equal(fx.hero.system.health.value, 40 - expectedTaken, `Heavy Armor reduced ${dmg} damage by 2 to ${expectedTaken}`);
        assert(applyMsg.content.includes("DR"), "apply card notes DR reduction");

        // End combat -> restores pre-combat Poise of 50
        await combat.delete();
        await until(() => fx.hero.system.poise.value === 50 && fx.hero.system.poise.preCombat === null);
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
