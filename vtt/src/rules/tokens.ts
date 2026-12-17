import { MAX_TOKENS } from "../config.ts";

export interface TokenPool {
    accuracy: number;
    armor: number;
}

export interface TokenDeltaResult {
    next: TokenPool;
    addedAccuracy: number;
    addedArmor: number;
    capped: boolean;
}

/**
 * Clamp a token pool to non-negative integers whose combined total never exceeds MAX_TOKENS (3).
 * If both are over the cap, accuracy is kept first and armor takes the remainder.
 */
export function clampTokens(pool: Partial<TokenPool>): TokenPool {
    const accuracy = Math.min(MAX_TOKENS, Math.max(0, Math.floor(Number(pool.accuracy) || 0)));
    const remaining = MAX_TOKENS - accuracy;
    const armor = Math.min(remaining, Math.max(0, Math.floor(Number(pool.armor) || 0)));
    return { accuracy, armor };
}

/**
 * Apply a signed delta to accuracy and/or armor tokens while respecting the shared cap of 3 total tokens.
 * Spending (negative deltas) is applied before gaining (positive deltas) so swaps at cap work cleanly.
 */
export function applyTokenDelta(current: TokenPool, deltaAccuracy = 0, deltaArmor = 0): TokenDeltaResult {
    const base = clampTokens(current);
    let acc = base.accuracy;
    let arm = base.armor;

    if (deltaAccuracy < 0) acc = Math.max(0, acc + deltaAccuracy);
    if (deltaArmor < 0) arm = Math.max(0, arm + deltaArmor);

    let addedAccuracy = 0;
    let addedArmor = 0;
    let capped = false;

    if (deltaAccuracy > 0) {
        const room = Math.max(0, MAX_TOKENS - (acc + arm));
        addedAccuracy = Math.min(deltaAccuracy, room);
        if (addedAccuracy < deltaAccuracy) capped = true;
        acc += addedAccuracy;
    }
    if (deltaArmor > 0) {
        const room = Math.max(0, MAX_TOKENS - (acc + arm));
        addedArmor = Math.min(deltaArmor, room);
        if (addedArmor < deltaArmor) capped = true;
        arm += addedArmor;
    }

    return {
        next: { accuracy: acc, armor: arm },
        addedAccuracy,
        addedArmor,
        capped,
    };
}
