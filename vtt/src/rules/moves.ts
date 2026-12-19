/**
 * Shared helpers for ordering an actor's Weapon Moves (matching drag-and-drop `item.sort` order)
 * and checking whether a move is eligible at the actor's current Poise (both requirement and cost).
 */
import { WEAPON_SKILL_KEYS, type WeaponSkillKey } from "../config.ts";
import type { CharacterModel } from "../data/actor.ts";
import type { MoveModel } from "../data/item.ts";

export interface MovePoiseCheck {
    eligible: boolean;
    missingRequirement: boolean;
    insufficientForCost: boolean;
    reason: string;
}

/**
 * Check whether an actor at `currentPoise` can legally execute `move`:
 * - Must meet `poiseRequirement` (if > 0)
 * - Must have enough Poise to pay a negative `poiseCost` without going below 0
 */
export function checkMovePoiseEligibility(
    move: { poiseRequirement: number; poiseCost: number },
    currentPoise: number,
): MovePoiseCheck {
    const missingRequirement = move.poiseRequirement > 0 && currentPoise < move.poiseRequirement;
    const costNeeded = move.poiseCost < 0 ? -move.poiseCost : 0;
    const insufficientForCost = costNeeded > 0 && currentPoise < costNeeded;
    let reason = "";
    if (missingRequirement) {
        reason = `needs ${move.poiseRequirement} Poise`;
    } else if (insufficientForCost) {
        reason = `costs ${costNeeded} Poise`;
    }
    return {
        eligible: !missingRequirement && !insufficientForCost,
        missingRequirement,
        insufficientForCost,
        reason,
    };
}

/** Sort comparator respecting user drag-and-drop `item.sort` order, breaking ties by rulebook move `order`. */
export function compareMoveItems(a: Item.Implementation, b: Item.Implementation): number {
    const sa = (a as unknown as { sort?: number }).sort ?? 0;
    const sb = (b as unknown as { sort?: number }).sort ?? 0;
    if (sa !== sb) return sa - sb;
    const oa = (a.system as unknown as MoveModel).order ?? 0;
    const ob = (b.system as unknown as MoveModel).order ?? 0;
    return oa - ob;
}

export interface ActorMoveGroup {
    key: WeaponSkillKey;
    isEquipped: boolean;
    moves: Item.Implementation[];
}

/**
 * Group an actor's owned Weapon Moves by weapon skill in canonical display order (equipped mainhand weapon skill
 * first, then `WEAPON_SKILL_KEYS` order), with moves inside each group sorted by `item.sort`.
 */
export function getGroupedActorMoves(actor: Actor.Implementation): ActorMoveGroup[] {
    const sys = actor.system as unknown as CharacterModel;
    const allMoves = [...actor.items].filter((i) => i.type === "move").sort(compareMoveItems);

    const skillOrder = [...WEAPON_SKILL_KEYS].sort((a, b) => {
        if (a === sys.mainhandWeapon) return -1;
        if (b === sys.mainhandWeapon) return 1;
        return WEAPON_SKILL_KEYS.indexOf(a) - WEAPON_SKILL_KEYS.indexOf(b);
    });

    return skillOrder
        .map((key) => ({
            key,
            isEquipped: key === sys.mainhandWeapon,
            moves: allMoves.filter((m) => (m.system as unknown as MoveModel).weaponSkill === key),
        }))
        .filter((g) => g.moves.length > 0);
}
