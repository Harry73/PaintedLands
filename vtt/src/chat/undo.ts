/**
 * Undo records attached to chat cards so accidental clicks on moves, rerolls, token spends, or damage/recovery
 * applications can be reversed cleanly with a single square Undo button.
 *
 * Deltas are reversed relative to current values (not absolute snapshots) so undoing an earlier card doesn't
 * overwrite unrelated later damage (e.g. Bleed ticks) or token spends.
 *
 * IMPORTANT: Never key flag objects by dotted UUIDs (Foundry expands dots in flags). Always use arrays of records.
 */
import { SYSTEM_ID } from "../config.ts";
import type { CharacterModel } from "../data/actor.ts";
import { deleteExisting } from "../documents/delete-existing.ts";
import { clampPoise } from "../rules/dice.ts";
import { clampTokens } from "../rules/tokens.ts";
import { enqueueActorOp } from "../socket.ts";

export interface ActorUndoDelta {
    actorUuid: string;
    /** Exact Health change that was applied (negative for damage, positive for healing). Undo subtracts this. */
    healthDelta?: number;
    /** Exact Poise change that was applied. Undo subtracts this. */
    poiseDelta?: number;
    /** Exact Accuracy Token change that was applied. Undo subtracts this. */
    accuracyTokensDelta?: number;
    /** Exact Armor Token change that was applied. Undo subtracts this. */
    armorTokensDelta?: number;
}

export interface CreatedEffectsUndo {
    actorUuid: string;
    effectIds: string[];
}

export interface DeletedEffectsUndo {
    actorUuid: string;
    effects: Record<string, unknown>[];
}

export interface ItemUpdateUndo {
    itemUuid: string;
    previous: Record<string, unknown>;
}

export interface UndoRecord {
    actorChanges?: ActorUndoDelta[];
    createdEffects?: CreatedEffectsUndo[];
    /** Consumed effects deleted by this card (e.g. one-shot +1D buffs) so Undo restores them. */
    deletedEffects?: DeletedEffectsUndo[];
    itemUpdates?: ItemUpdateUndo[];
    /** Parent Vagabond skill card whose Reroll button was disabled when this reroll was created. */
    restoreRerollMessageId?: string;
    /** Parent Attack card whose `damageRolled` lock should clear if this Damage card is undone. */
    restoreDamageRollMessageId?: string;
}

/** Per-message in-flight lock on the executing client so rapid double-clicks or duplicate socket packets never undo twice. */
const undoInFlight = new Set<string>();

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
        deletedEffects: [...(a?.deletedEffects ?? []), ...(b?.deletedEffects ?? [])],
        itemUpdates: [...(a?.itemUpdates ?? []), ...(b?.itemUpdates ?? [])],
        restoreRerollMessageId: b?.restoreRerollMessageId ?? a?.restoreRerollMessageId,
        restoreDamageRollMessageId: b?.restoreDamageRollMessageId ?? a?.restoreDamageRollMessageId,
    };
}

/** Reverse all recorded mutations on a message and mark the card as undone. */
export async function performUndo(message: ChatMessage.Implementation): Promise<void> {
    const msgId = message.id;
    if (!msgId || isUndone(message) || undoInFlight.has(msgId)) return;
    const undo = getUndo(message);
    if (!undo) return;

    undoInFlight.add(msgId);
    try {
        // Mark the message undone first so any subsequent concurrent check sees it immediately.
        const nextContent = message.content.includes("pl-undone")
            ? message.content
            : message.content.replace(/class="([^"]*pl-card[^"]*)"/, 'class="$1 pl-undone"');
        await message.update({
            content: nextContent,
            [`flags.${SYSTEM_ID}.undone`]: true,
        } as never);

        // Reverse actor changes in LIFO order by subtracting each exact delta (serialized per actor).
        for (const change of [...(undo.actorChanges ?? [])].reverse()) {
            const actor = (await fromUuid(change.actorUuid)) as Actor.Implementation | null;
            if (!actor) continue;
            await enqueueActorOp(actor.uuid!, async () => {
                const sys = actor.system as unknown as CharacterModel;
                const update: Record<string, unknown> = {};

                if (change.healthDelta) {
                    update["system.health.value"] = Math.max(0, Math.min(sys.health.max, sys.health.value - change.healthDelta));
                }
                if (change.poiseDelta) {
                    update["system.poise.value"] = clampPoise(sys.poise.value - change.poiseDelta);
                }
                if (change.accuracyTokensDelta || change.armorTokensDelta) {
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
            });
        }

        for (const created of undo.createdEffects ?? []) {
            const actor = (await fromUuid(created.actorUuid)) as Actor.Implementation | null;
            if (!actor || !created.effectIds.length) continue;
            await deleteExisting(actor, "ActiveEffect", created.effectIds);
        }

        for (const deleted of undo.deletedEffects ?? []) {
            const actor = (await fromUuid(deleted.actorUuid)) as Actor.Implementation | null;
            if (!actor || !deleted.effects.length) continue;
            // Preserve original _id via keepId so any earlier card's createdEffects Undo still finds the restored buff!
            const toRestore = deleted.effects.filter((e) => {
                const id = e._id as string | undefined;
                return !id || !actor.effects.has(id);
            });
            if (toRestore.length) {
                await actor.createEmbeddedDocuments("ActiveEffect", toRestore as never, { keepId: true } as never);
            }
        }

        for (const itemUpd of [...(undo.itemUpdates ?? [])].reverse()) {
            const item = (await fromUuid(itemUpd.itemUuid)) as Item.Implementation | null;
            if (!item) continue;
            await item.update(itemUpd.previous as never);
        }

        if (undo.restoreRerollMessageId) {
            const parent = game.messages?.get(undo.restoreRerollMessageId) as ChatMessage.Implementation | undefined;
            if (parent) {
                await parent.update({ [`flags.${SYSTEM_ID}.rerolled`]: false } as never);
            }
        }
        if (undo.restoreDamageRollMessageId) {
            const parent = game.messages?.get(undo.restoreDamageRollMessageId) as ChatMessage.Implementation | undefined;
            if (parent) {
                await parent.update({ [`flags.${SYSTEM_ID}.damageRolled`]: false } as never);
            }
        }
    } finally {
        undoInFlight.delete(msgId);
    }
}
