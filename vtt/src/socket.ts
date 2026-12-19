/**
 * Socket relay so players can apply hits/recovery, spend Accuracy/Armor Tokens on any card, undo messages, or
 * submit secret blind-planning actions even when they don't own the target actor or ChatMessage.
 *
 * Trust model: table of friends. The active GM executes relayed requests on behalf of players.
 */
import { SYSTEM_ID } from "./config.ts";
import { performUndo } from "./chat/undo.ts";
import type { PaintedLandsCombat } from "./documents/combat.ts";
import { deleteExisting } from "./documents/delete-existing.ts";
import {
    applyHitToActor,
    applyRecoveryToActor,
    applySpellBuffToActor,
    type HitPayload,
    type RecoveryPayload,
    type SpellBuffPayload,
} from "./effects/apply.ts";

const CHANNEL = `system.${SYSTEM_ID}` as const;

/** Per-actor serialization queue on the active GM so concurrent hits/recoveries/undos never clobber each other. */
const actorQueues = new Map<string, Promise<void>>();
export function enqueueActorOp(actorUuid: string, fn: () => Promise<void>): Promise<void> {
    const prev = actorQueues.get(actorUuid) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    actorQueues.set(actorUuid, tail);
    void tail.finally(() => {
        if (actorQueues.get(actorUuid) === tail) actorQueues.delete(actorUuid);
    });
    return next;
}

export interface PlanSubmitPayload {
    combatId: string;
    round: number;
    combatantId: string;
    actorUuid: string;
    name: string;
    poise: number;
    actionText: string;
    /** Exact selected move/spell/basic-action label (for highlighting on the sheet). */
    preset?: string;
}

export interface PlanClearPayload {
    combatId: string;
    round: number;
    combatantId: string;
}

type SocketPacket =
    | { type: "hit"; actorUuid: string; payload: HitPayload }
    | { type: "recovery"; actorUuid: string; payload: RecoveryPayload }
    | { type: "spellBuff"; actorUuid: string; payload: SpellBuffPayload }
    | { type: "undo"; messageId: string }
    | { type: "deleteEffect"; effectUuid: string }
    | { type: "spendCardAccuracyToken"; messageId: string }
    | { type: "spendCardArmorToken"; messageId: string; targetActorUuid: string }
    | { type: "rerollSkill"; messageId: string; requesterId: string }
    | { type: "finishRound"; combatId: string; requesterId: string };

/** Run a hit application locally if we own the actor, otherwise relay to the active GM. */
export async function requestHit(actor: Actor.Implementation, payload: HitPayload): Promise<void> {
    const withRequester: HitPayload = { ...payload, requesterId: payload.requesterId ?? game.user?.id ?? undefined };
    if (actor.isOwner) return enqueueActorOp(actor.uuid!, () => applyHitToActor(actor, withRequester));
    return emitToGM({ type: "hit", actorUuid: actor.uuid!, payload: withRequester });
}

export async function requestRecovery(actor: Actor.Implementation, payload: RecoveryPayload): Promise<void> {
    const withRequester: RecoveryPayload = { ...payload, requesterId: payload.requesterId ?? game.user?.id ?? undefined };
    if (actor.isOwner) return enqueueActorOp(actor.uuid!, () => applyRecoveryToActor(actor, withRequester));
    return emitToGM({ type: "recovery", actorUuid: actor.uuid!, payload: withRequester });
}

export async function requestSpellBuff(actor: Actor.Implementation, payload: SpellBuffPayload): Promise<void> {
    const withRequester: SpellBuffPayload = { ...payload, requesterId: payload.requesterId ?? game.user?.id ?? undefined };
    if (actor.isOwner) return enqueueActorOp(actor.uuid!, () => applySpellBuffToActor(actor, withRequester));
    return emitToGM({ type: "spellBuff", actorUuid: actor.uuid!, payload: withRequester });
}

export async function requestUndo(message: ChatMessage.Implementation): Promise<void> {
    if (game.user?.isGM) {
        const { enqueueCardOp } = await import("./chat/card.ts");
        return enqueueCardOp(message.id!, () => performUndo(message));
    }
    return emitToGM({ type: "undo", messageId: message.id! });
}

export async function requestDeleteEffect(effect: ActiveEffect.Implementation): Promise<void> {
    if (effect.isOwner) return deleteExisting(effect.parent, "ActiveEffect", [effect.id!]);
    return emitToGM({ type: "deleteEffect", effectUuid: effect.uuid! });
}

/** Route blind-planning submissions point-to-point to the active GM via User#query (never broadcast to other players). */
export async function requestPlanSubmit(payload: PlanSubmitPayload): Promise<void> {
    const activeGM = game.users?.activeGM as (User.Implementation & { isSelf?: boolean; query?: (k: string, d: unknown) => Promise<unknown> }) | null;
    if (!activeGM) {
        ui.notifications?.warn("A GM must be online for Blind Round Planning.");
        return;
    }
    if (activeGM.isSelf) {
        const { gmRecordPlan } = await import("./apps/blind-planning.ts");
        await gmRecordPlan(payload);
        return;
    }
    await activeGM.query?.(`${SYSTEM_ID}.planSubmit`, payload);
}

export async function requestPlanClear(payload: PlanClearPayload): Promise<void> {
    const activeGM = game.users?.activeGM as (User.Implementation & { isSelf?: boolean; query?: (k: string, d: unknown) => Promise<unknown> }) | null;
    if (!activeGM) {
        ui.notifications?.warn("A GM must be online for Blind Round Planning.");
        return;
    }
    if (activeGM.isSelf) {
        const { gmClearPlan } = await import("./apps/blind-planning.ts");
        await gmClearPlan(payload);
        return;
    }
    await activeGM.query?.(`${SYSTEM_ID}.planClear`, payload);
}

export async function requestRerollSkill(messageId: string): Promise<void> {
    if (game.user?.isGM) {
        const { rerollSkillOnCard } = await import("./chat/card.ts");
        await rerollSkillOnCard(messageId, game.user.id ?? undefined);
        return;
    }
    return emitToGM({ type: "rerollSkill", messageId, requesterId: game.user?.id ?? "" });
}

/** Route Accuracy Token card spends through the GM so concurrent Accuracy + Armor spends serialize cleanly and message ownership never fails. */
export async function requestSpendCardAccuracyToken(messageId: string): Promise<void> {
    if (game.user?.isGM) {
        const { spendAccuracyTokenOnCard } = await import("./chat/card.ts");
        await spendAccuracyTokenOnCard(messageId);
        return;
    }
    return emitToGM({ type: "spendCardAccuracyToken", messageId });
}

export async function requestSpendCardArmorToken(messageId: string, targetActorUuid: string): Promise<void> {
    if (game.user?.isGM) {
        const { spendArmorTokenOnCard } = await import("./chat/card.ts");
        await spendArmorTokenOnCard(messageId, targetActorUuid);
        return;
    }
    return emitToGM({ type: "spendCardArmorToken", messageId, targetActorUuid });
}

/**
 * End the current round when the last combatant finishes their turn. Players lack permission to update enemy actors
 * or Combat flags, so non-GM players relay this to the active GM to apply the round-end Poise ramp and enter the
 * Between Rounds state.
 */
export async function requestFinishRound(combatId: string): Promise<void> {
    if (game.user?.isGM) {
        const combat = game.combats?.get(combatId) as PaintedLandsCombat | undefined;
        if (combat) await combat.finishRound();
        return;
    }
    return emitToGM({ type: "finishRound", combatId, requesterId: game.user?.id ?? "" });
}

function emitToGM(packet: SocketPacket): void {
    if (!game.users?.activeGM) {
        ui.notifications?.warn("A GM must be online for that.");
        return;
    }
    game.socket?.emit(CHANNEL, packet);
}

export function registerSocket(): void {
    game.socket?.on(CHANNEL, async (packet: SocketPacket) => {
        if (!game.users?.activeGM?.isSelf) return;
        try {
            switch (packet.type) {
                case "hit": {
                    const actor = (await fromUuid(packet.actorUuid)) as Actor.Implementation | null;
                    if (actor) await enqueueActorOp(actor.uuid!, () => applyHitToActor(actor, packet.payload));
                    return;
                }
                case "recovery": {
                    const actor = (await fromUuid(packet.actorUuid)) as Actor.Implementation | null;
                    if (actor) await enqueueActorOp(actor.uuid!, () => applyRecoveryToActor(actor, packet.payload));
                    return;
                }
                case "spellBuff": {
                    const actor = (await fromUuid(packet.actorUuid)) as Actor.Implementation | null;
                    if (actor) await enqueueActorOp(actor.uuid!, () => applySpellBuffToActor(actor, packet.payload));
                    return;
                }
                case "undo": {
                    const msg = game.messages?.get(packet.messageId) as ChatMessage.Implementation | undefined;
                    if (msg) {
                        const { enqueueCardOp } = await import("./chat/card.ts");
                        await enqueueCardOp(msg.id!, () => performUndo(msg));
                    }
                    return;
                }
                case "deleteEffect": {
                    const eff = (await fromUuid(packet.effectUuid)) as ActiveEffect.Implementation | null;
                    if (eff) await deleteExisting(eff.parent, "ActiveEffect", [eff.id!]);
                    return;
                }
                case "spendCardAccuracyToken": {
                    const { spendAccuracyTokenOnCard } = await import("./chat/card.ts");
                    await spendAccuracyTokenOnCard(packet.messageId);
                    return;
                }
                case "spendCardArmorToken": {
                    const { spendArmorTokenOnCard } = await import("./chat/card.ts");
                    await spendArmorTokenOnCard(packet.messageId, packet.targetActorUuid);
                    return;
                }
                case "rerollSkill": {
                    const { rerollSkillOnCard } = await import("./chat/card.ts");
                    await rerollSkillOnCard(packet.messageId, packet.requesterId);
                    return;
                }
                case "finishRound": {
                    const combat = game.combats?.get(packet.combatId) as PaintedLandsCombat | undefined;
                    if (!combat || !combat.started || combat.turn === null) return;
                    const requester = game.users?.get(packet.requesterId);
                    if (!requester) return;
                    const ownsCurrent = Boolean(
                        requester.isGM ||
                            combat.combatant?.actor?.testUserPermission(
                                requester as never,
                                CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER,
                            ),
                    );
                    if (!ownsCurrent) return;
                    if (combat.nextEligibleTurn(combat.turn) !== null) return;
                    await combat.finishRound();
                    return;
                }
            }
        } catch (err) {
            console.error(`${SYSTEM_ID} | socket error`, packet, err);
        }
    });
}
