/**
 * The Painted Lands — Foundry VTT v14 game system entry point.
 */
import * as config from "./config.ts";
import { STATUSES, SYSTEM_ID } from "./config.ts";
import {
    gmClearPlan,
    gmRecordPlan,
    openCombatantPlanDialog,
} from "./apps/blind-planning.ts";
import { EffectsPanel } from "./apps/effects-panel.ts";
import { registerChatListeners } from "./chat/card.ts";
import { CharacterModel } from "./data/actor.ts";
import { PaintedLandsEffectModel } from "./data/effect.ts";
import { EquipmentModel, MoveModel, SpellModel } from "./data/item.ts";
import { PaintedLandsActor } from "./documents/actor.ts";
import { PaintedLandsCombat, registerCombatHooks } from "./documents/combat.ts";
import { deleteExisting } from "./documents/delete-existing.ts";
import { PaintedLandsCharacterSheet } from "./sheets/character-sheet.ts";
import { PaintedLandsItemSheet } from "./sheets/item-sheet.ts";
import { registerSocket } from "./socket.ts";

Hooks.once("init", () => {
    console.log(`${SYSTEM_ID} | Initializing The Painted Lands`);

    (CONFIG as unknown as { PAINTED_LANDS: typeof config }).PAINTED_LANDS = config;
    (game as unknown as { paintedLands: Record<string, unknown> }).paintedLands = {
        config,
        planCombatant: openCombatantPlanDialog,
    };

    game.settings?.register(SYSTEM_ID as never, "tokenBarsMigrated" as never, {
        name: "Token Bars Migrated",
        scope: "world",
        config: false,
        type: Boolean,
        default: false,
    } as never);

    // Point-to-point User queries so secret blind-planning actions are sent ONLY to the active GM (never broadcast).
    const queries = (CONFIG as unknown as { queries?: Record<string, unknown> }).queries;
    if (queries) {
        queries[`${SYSTEM_ID}.planSubmit`] = (
            payload: unknown,
            context?: { user?: User.Implementation },
        ) => gmRecordPlan(payload as never, context?.user);
        queries[`${SYSTEM_ID}.planClear`] = (
            payload: unknown,
            context?: { user?: User.Implementation },
        ) => gmClearPlan(payload as never, context?.user);
    }

    // Documents & DataModels
    CONFIG.Actor.documentClass = PaintedLandsActor as never;
    CONFIG.Combat.documentClass = PaintedLandsCombat as never;

    Object.assign(CONFIG.Actor.dataModels, { character: CharacterModel });
    Object.assign(CONFIG.Item.dataModels, {
        move: MoveModel,
        equipment: EquipmentModel,
        spell: SpellModel,
    });
    CONFIG.ActiveEffect.dataModels.base = PaintedLandsEffectModel as never;
    CONFIG.ActiveEffect.expiryAction = "delete";

    CONFIG.Actor.trackableAttributes = {
        character: {
            bar: ["health", "poise"],
            value: [],
        },
    };

    // Token resource bar colors: Health (bar1) red, Poise (bar2) blue.
    const tokenConfig = CONFIG.Token as unknown as {
        barConfig?: {
            bar1: { colors: { empty: unknown; full: unknown } };
            bar2: { colors: { empty: unknown; full: unknown } };
        };
    };
    if (tokenConfig.barConfig) {
        tokenConfig.barConfig.bar1.colors = {
            empty: foundry.utils.Color.from("#6b0f0f"),
            full: foundry.utils.Color.from("#e03131"),
        };
        tokenConfig.barConfig.bar2.colors = {
            empty: foundry.utils.Color.from("#163a70"),
            full: foundry.utils.Color.from("#4ea8ff"),
        };
    }

    // Poise IS initiative; Combat#rollInitiative sets initiative directly from current Poise.
    CONFIG.Combat.initiative = { formula: "@poise.value", decimals: 0 };

    // Mutate Foundry v14's statusEffects Proxy in-place (replacing it with a plain array breaks toggleStatusEffect
    // lookup by status ID) and preserve "dead" so Combat Tracker "Mark Defeated" keeps working.
    const statusProxy = CONFIG.statusEffects as unknown as { length: number; [key: string]: unknown };
    const deadStatus = statusProxy.dead ?? { id: "dead", name: "EFFECT.StatusDead", img: "icons/svg/skull.svg" };
    statusProxy.length = 0;
    statusProxy.dead = deadStatus;
    for (const { id, name, img, description, category } of STATUSES) {
        statusProxy[id] = {
            id,
            name,
            img,
            description,
            system: { category, endsWithCombat: true, bleedFormula: "", summary: description },
        };
    }

    // Sheets
    const { DocumentSheetConfig } = foundry.applications.apps;
    DocumentSheetConfig.registerSheet(Actor, SYSTEM_ID, PaintedLandsCharacterSheet as never, {
        types: ["character"],
        makeDefault: true,
        label: "Painted Lands Character Sheet",
    });
    DocumentSheetConfig.registerSheet(Item, SYSTEM_ID, PaintedLandsItemSheet as never, {
        makeDefault: true,
        label: "Painted Lands Item Sheet",
    });

    registerChatListeners();
    registerCombatHooks();

    // Enforce single-slot equip even when the Equipped checkbox is toggled directly from an Equipment Item Sheet.
    Hooks.on("updateItem" as never, ((item: Item.Implementation, changed: Record<string, unknown>, _opts: unknown, userId: string) => {
        if (userId !== game.user?.id || item.type !== "equipment" || !item.actor) return;
        if (foundry.utils.getProperty(changed, "system.equipped") !== true) return;
        const eq = item.system as unknown as EquipmentModel;
        const slotMeta = config.EQUIPMENT_SLOTS[eq.slot as config.EquipmentSlotKey];
        if (!slotMeta || slotMeta.maxEquipped !== 1) return;
        const competing = [...item.actor.items]
            .filter(
                (other) =>
                    other.id !== item.id &&
                    other.type === "equipment" &&
                    (other.system as unknown as EquipmentModel).equipped &&
                    (other.system as unknown as EquipmentModel).slot === eq.slot,
            )
            .map((other) => ({ _id: other.id, "system.equipped": false }));
        if (competing.length) void item.actor.updateEmbeddedDocuments("Item", competing as never);
    }) as never);

    // Expire Poise-threshold effects (e.g. Recklessness, Walk in Shadows, Challenge) if Poise falls below their threshold.
    Hooks.on("updateActor" as never, ((actor: Actor.Implementation, changed: Record<string, unknown>, _opts: unknown, userId: string) => {
        if (userId !== game.user?.id) return;
        if (!foundry.utils.hasProperty(changed, "system.poise")) return;
        const sys = actor.system as unknown as CharacterModel;
        const expired = [...actor.effects]
            .filter((e) => {
                const threshold = (e.system as unknown as PaintedLandsEffectModel).expiresBelowPoise;
                return threshold !== null && threshold !== undefined && sys.poise.value < threshold;
            })
            .map((e) => e.id!)
            .filter(Boolean);
        if (expired.length) void deleteExisting(actor, "ActiveEffect", expired);
    }) as never);
});

Hooks.once("ready", () => {
    registerSocket();

    const effectsPanel = new EffectsPanel();
    effectsPanel.registerHooks();
    void effectsPanel.render({ force: true });
    (game as unknown as { paintedLands: Record<string, unknown> }).paintedLands.effectsPanel = effectsPanel;

    if (game.user?.isActiveGM && !game.settings?.get(SYSTEM_ID as never, "tokenBarsMigrated" as never)) {
        void migrateExistingTokenBars();
    }

    console.log(`${SYSTEM_ID} | Ready`);
});

/** One-time world migration so actors and tokens created before bar2/displayBars defaults show Health + Poise bars. */
async function migrateExistingTokenBars(): Promise<void> {
    const NONE = CONST.TOKEN_DISPLAY_MODES.NONE;
    const ALWAYS = CONST.TOKEN_DISPLAY_MODES.ALWAYS;

    for (const actor of game.actors ?? []) {
        const pt = actor.prototypeToken as unknown as {
            displayBars: number;
            bar1?: { attribute?: string | null };
            bar2?: { attribute?: string | null };
        };
        const patch: Record<string, unknown> = {};
        if (pt.displayBars === NONE) patch["prototypeToken.displayBars"] = ALWAYS;
        if (!pt.bar1?.attribute) patch["prototypeToken.bar1.attribute"] = "health";
        if (!pt.bar2?.attribute) patch["prototypeToken.bar2.attribute"] = "poise";
        if (Object.keys(patch).length) await actor.update(patch as never);
    }

    for (const scene of game.scenes ?? []) {
        const updates: Record<string, unknown>[] = [];
        for (const tok of scene.tokens) {
            const t = tok as unknown as {
                id: string;
                displayBars: number;
                bar1?: { attribute?: string | null };
                bar2?: { attribute?: string | null };
            };
            const patch: Record<string, unknown> = { _id: t.id };
            if (t.displayBars === NONE) patch.displayBars = ALWAYS;
            if (!t.bar1?.attribute) patch["bar1.attribute"] = "health";
            if (!t.bar2?.attribute) patch["bar2.attribute"] = "poise";
            if (Object.keys(patch).length > 1) updates.push(patch);
        }
        if (updates.length) await scene.updateEmbeddedDocuments("Token", updates as never);
    }

    await game.settings?.set(SYSTEM_ID as never, "tokenBarsMigrated" as never, true as never);
}
