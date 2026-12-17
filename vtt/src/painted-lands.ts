/**
 * The Painted Lands — Foundry VTT v14 game system entry point.
 */
import * as config from "./config.ts";
import { STATUSES, SYSTEM_ID } from "./config.ts";
import { openBlindPlanning, registerBlindPlanningSettings } from "./apps/blind-planning.ts";
import { EffectsPanel } from "./apps/effects-panel.ts";
import { registerChatListeners } from "./chat/card.ts";
import { CharacterModel } from "./data/actor.ts";
import { PaintedLandsEffectModel } from "./data/effect.ts";
import { EquipmentModel, MoveModel, SpellModel } from "./data/item.ts";
import { PaintedLandsActor } from "./documents/actor.ts";
import { PaintedLandsCombat, registerCombatHooks } from "./documents/combat.ts";
import { PaintedLandsCharacterSheet } from "./sheets/character-sheet.ts";
import { PaintedLandsItemSheet } from "./sheets/item-sheet.ts";
import { registerSocket } from "./socket.ts";

Hooks.once("init", () => {
    console.log(`${SYSTEM_ID} | Initializing The Painted Lands`);

    (CONFIG as unknown as { PAINTED_LANDS: typeof config }).PAINTED_LANDS = config;
    (game as unknown as { paintedLands: Record<string, unknown> }).paintedLands = {
        config,
        openPlanning: openBlindPlanning,
    };

    registerBlindPlanningSettings();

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
            bar: ["health"],
            value: ["poise.value", "ac"],
        },
    };

    // Poise IS initiative; Combat#rollInitiative sets initiative directly from current Poise.
    CONFIG.Combat.initiative = { formula: "@poise", decimals: 0 };

    CONFIG.statusEffects = STATUSES.map(({ id, name, img, description, category }) => ({
        id,
        name,
        img,
        description,
        system: { category, endsWithCombat: true, bleedFormula: "", summary: description },
    })) as never;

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
});

Hooks.once("ready", () => {
    registerSocket();

    const effectsPanel = new EffectsPanel();
    effectsPanel.registerHooks();
    void effectsPanel.render({ force: true });
    (game as unknown as { paintedLands: Record<string, unknown> }).paintedLands.effectsPanel = effectsPanel;

    console.log(`${SYSTEM_ID} | Ready`);
});
