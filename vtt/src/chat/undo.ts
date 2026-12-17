/**
 * Undo records attached to chat cards so accidental clicks on moves, rerolls, token spends, or damage applications
 * can be reversed cleanly with a single square Undo button (and strikethrough styling on the card).
 *
 * IMPORTANT: Never key flag objects by dotted UUIDs (Foundry expands dots in flags). Always use arrays of records.
 */
import { SYSTEM_ID } from "../config.ts";
import type { CharacterModel } from "../data/actor.ts";
import { deleteExisting } from "../documents/delete-existing.ts";
import { clampTokens } from "../rules/tokens.ts";

export interface ActorUndoDelta {
    actorUuid: string;
    /** Delta that was applied (undo subtracts this). */
    healthDelta?: number;
    /** Delta that was applied (undo subtracts this). */
    poiseDelta?: number;
    /** Delta that was applied (undo subtracts this). */
    accuracyTokensDelta?: number;
    /** Delta that was applied (undo subtracts this). */
    armorTokensDelta?: number;
    /** Exact prior health value when health was clamped (e.g. instant kill or floor at 0). */
    previousHealth?: number;
    /** Exact prior token counts when clamped at 3. */
    previousTokens?: { accuracy: number; armor: number };
}

export interface CreatedEffectsUndo {
    actorUuid: string;
    effectIds: string[];
}

export interface ItemUpdateUndo {
    itemUuid: string;
    previous: Record<string, unknown>;
}

export interface UndoRecord {
    actorChanges?: ActorUndoDelta[];
    createdEffects?: CreatedEffectsUndo[];
    itemUpdates?: ItemUpdateUndo[];
}

export function getUndo(message: ChatMessage.Implementation): UndoRecord | null {
    const flags = (message.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
    return (flags?.undo as UndoRecord | undefined) ?? null;
}

export function isUndone(message: ChatMessage.Implementation): boolean {
    const flags = (message.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
    return Boolean(flags?.undone);
}

export function mergeUndo(a: UndoRecord | null | undefined, b: UndoRecord | null | undefined): UndoRecord {
    return {
        actorChanges: [...(a?.actorChanges ?? []), ...(b?.actorChanges ?? [])],
        createdEffects: [...(a?.createdEffects ?? []), ...(b?.createdEffects ?? [])],
        itemUpdates: [...(a?.itemUpdates ?? []), ...(b?.itemUpdates ?? [])],
    };
}

/** Reverse all recorded mutations on a message and mark the card as undone. */
export async function performUndo(message: ChatMessage.Implementation): Promise<void> {
    if (isUndone(message)) return;
    const undo = getUndo(message);
    if (!undo) return;

    // Reverse in LIFO order so chained changes (e.g., cast + token spend) unwind cleanly.
    for (const change of [...(undo.actorChanges ?? [])].reverse()) {
        const actor = (await fromUuid(change.actorUuid)) as Actor.Implementation | null;
        if (!actor) continue;
        const sys = actor.system as unknown as CharacterModel;
        const update: Record<string, unknown> = {};

        if (change.previousHealth !== undefined) {
            update["system.health.value"] = Math.max(0, change.previousHealth);
        } else if (change.healthDelta) {
            update["system.health.value"] = Math.max(0, sys.health.value - change.healthDelta);
        }

        if (change.poiseDelta) {
            update["system.poise.value"] = sys.poise.value - change.poiseDelta;
        }

        if (change.previousTokens) {
            const clamped = clampTokens(change.previousTokens);
            update["system.tokens.accuracy"] = clamped.accuracy;
            update["system.tokens.armor"] = clamped.armor;
        } else if (change.accuracyTokensDelta || change.armorTokensDelta) {
            const clamped = clampTokens({
                accuracy: sys.tokens.accuracy - (change.accuracyTokensDelta ?? 0),
                armor: sys.tokens.armor - (change.armorTokensDelta ?? 0),
            });
            update["system.tokens.accuracy"] = clamped.accuracy;
            update["system.tokens.armor"] = clamped.armor;
        }

        if (Object.keys(update).length) {
            await actor.update(update as never);
        }
    }

    for (const created of undo.createdEffects ?? []) {
        const actor = (await fromUuid(created.actorUuid)) as Actor.Implementation | null;
        if (!actor || !created.effectIds.length) continue;
        await deleteExisting(actor, "ActiveEffect", created.effectIds);
    }

    for (const itemUpd of [...(undo.itemUpdates ?? [])].reverse()) {
        const item = (await fromUuid(itemUpd.itemUuid)) as Item.Implementation | null;
        if (!item) continue;
        await item.update(itemUpd.previous as never);
    }

    // Mark the message as undone and apply the strikethrough class to the card wrapper.
    const nextContent = message.content.includes("pl-undone")
        ? message.content
        : message.content.replace(/class="([^"]*pl-card[^"]*)"/, 'class="$1 pl-undone"');

    await message.update({
        content: nextContent,
        [`flags.${SYSTEM_ID}.undone`]: true,
    } as never);
}
