import { MAX_POISE, MIN_POISE, REROLL_POISE_STEP, ROUND_POISE_STEP } from "../config.ts";
import type { CritRule } from "./move-parser.ts";

export type AdvMode = "advantage" | "neutral" | "disadvantage";
export type SkillDieMod = "none" | "one-minus-1" | "both-minus-1";

export type SkillOutcome = "failure" | "partial" | "full";

export interface SkillEvaluation {
    keptDice: number[];
    adjustedDice: number[];
    successes: number;
    outcome: SkillOutcome;
    label: string;
}

/**
 * Combat attack roll formula (roll high vs AC). Single level of advantage/disadvantage:
 *   - Neutral: 2d6
 *   - Advantage: 3d6kh2 (drop lowest 1)
 *   - Disadvantage: 3d6kl2 (drop highest 1)
 */
export function attackDiceFormula(mode: AdvMode): string {
    if (mode === "advantage") return "3d6kh2";
    if (mode === "disadvantage") return "3d6kl2";
    return "2d6";
}

/**
 * Vagabond Skill Test formula (roll under rating per die). Single level of advantage/disadvantage:
 *   - Neutral: 2d6
 *   - Advantage: 3d6kl2 (ignore highest 1)
 *   - Disadvantage: 3d6kh2 (ignore lowest 1)
 */
export function skillDiceFormula(mode: AdvMode): string {
    if (mode === "advantage") return "3d6kl2";
    if (mode === "disadvantage") return "3d6kh2";
    return "2d6";
}

/**
 * Evaluate kept dice from a Vagabond skill test against the character's skill rating.
 * Optional -1 modifier can apply to one die (picks the die most likely to flip a fail into a success) or both dice.
 */
export function evaluateSkillTest(keptDice: number[], rating: number, mod: SkillDieMod = "none"): SkillEvaluation {
    const adjusted = [...keptDice];
    if (mod === "both-minus-1") {
        for (let i = 0; i < adjusted.length; i++) adjusted[i] = Math.max(1, adjusted[i] - 1);
    } else if (mod === "one-minus-1" && adjusted.length > 0) {
        // Prefer applying -1 to a die that is exactly rating + 1 (turning a fail into a success), else the highest die.
        let idx = adjusted.findIndex((d) => d === rating + 1);
        if (idx === -1) {
            idx = adjusted.reduce((best, d, i) => (d > adjusted[best] ? i : best), 0);
        }
        adjusted[idx] = Math.max(1, adjusted[idx] - 1);
    }

    const successes = adjusted.filter((d) => d <= rating).length;
    const outcome: SkillOutcome = successes >= 2 ? "full" : successes === 1 ? "partial" : "failure";
    const label = outcome === "full" ? "Full Success" : outcome === "partial" ? "Partial Success" : "Failure";
    return { keptDice: [...keptDice], adjustedDice: adjusted, successes, outcome, label };
}

/**
 * Expand the minimum critical strike roll requirement downward by `expandBy` (e.g. Shortblades Focus: 1 turns
 * a 11-12 crit range into 10-11-12, adding the extra roll values onto the lowest-threshold crit rule).
 */
export function expandCritRules(rules: readonly CritRule[], expandBy: number): CritRule[] {
    if (!rules.length || expandBy <= 0) return rules.map((r) => ({ ...r, rolls: [...r.rolls] }));
    const minRoll = Math.min(...rules.flatMap((r) => r.rolls));
    const expanded = rules.map((r) => ({ ...r, rolls: [...r.rolls] }));
    const lowest = expanded.find((r) => r.rolls.includes(minRoll));
    if (lowest) {
        for (let step = 1; step <= expandBy; step++) {
            const v = minRoll - step;
            if (v >= 2 && !lowest.rolls.includes(v)) lowest.rolls.push(v);
        }
        lowest.rolls.sort((a, b) => a - b);
    }
    return expanded;
}

/**
 * Find the matching Critical Strike rule for an attack roll.
 * Per the rulebook, Accuracy Tokens cannot trigger natural-roll effects EXCEPT for Shortblades, which can spend
 * Accuracy Tokens beyond earning a hit to push their roll into their critical strike range.
 */
export function matchCritRule(
    rules: readonly CritRule[],
    naturalRoll: number,
    accuracyTokensSpent: number,
    allowTokenCrit: boolean,
): CritRule | null {
    if (!rules.length) return null;
    const effectiveRoll = allowTokenCrit ? Math.min(12, naturalRoll + accuracyTokensSpent) : naturalRoll;
    // Direct match on effectiveRoll first.
    const exact = rules.find((r) => r.rolls.includes(effectiveRoll));
    if (exact) return exact;
    // If Shortblades overshot the highest listed threshold (impossible above 12, but safe), fall back to highest <= effective.
    if (allowTokenCrit && accuracyTokensSpent > 0) {
        const eligible = rules
            .filter((r) => r.rolls.some((v) => v <= effectiveRoll && v >= naturalRoll))
            .sort((a, b) => Math.max(...b.rolls) - Math.max(...a.rolls));
        return eligible[0] ?? null;
    }
    return null;
}

/**
 * Compute final damage given rolled base damage, optional bonus damage, and matched crit rule.
 */
export function computeDamageTotal(baseDamage: number, crit: CritRule | null, bonusCritDamage = 0): number {
    const mult = crit?.multiplier ?? 1;
    return Math.max(0, baseDamage * mult + bonusCritDamage);
}

/** Clamp a Poise value to the valid 0..100 range. */
export function clampPoise(value: number): number {
    if (!Number.isFinite(value)) return MIN_POISE;
    return Math.max(MIN_POISE, Math.min(MAX_POISE, Math.round(value)));
}

/** Poise cost for the (rerollCount + 1)-th reroll on the same Vagabond task: 5, 10, 15, ... */
export function rerollPoiseCost(rerollCount: number): number {
    return REROLL_POISE_STEP * (Math.max(0, Math.floor(rerollCount)) + 1);
}

/** Poise gained by every combatant at the end of `round`: Round 1 -> +5, Round 2 -> +10, ... */
export function roundEndPoiseGain(round: number): number {
    return ROUND_POISE_STEP * Math.max(1, Math.floor(round));
}
