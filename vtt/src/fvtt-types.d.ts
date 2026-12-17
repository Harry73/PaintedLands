import type { CharacterModel } from "./data/actor.ts";
import type { EquipmentModel, MoveModel, SpellModel } from "./data/item.ts";
import type { PaintedLandsActor } from "./documents/actor.ts";

declare module "fvtt-types/configuration" {
    interface DocumentClassConfig {
        Actor: typeof PaintedLandsActor;
    }

    interface DataModelConfig {
        Actor: {
            character: typeof CharacterModel;
        };
        Item: {
            move: typeof MoveModel;
            equipment: typeof EquipmentModel;
            spell: typeof SpellModel;
        };
    }

    interface SystemConfig {
        Actor: { base: "ignore"; moduleSubtype: "ignore" };
        Item: { base: "ignore"; moduleSubtype: "ignore" };
    }
}
