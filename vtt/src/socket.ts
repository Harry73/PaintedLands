/**
 * Socket relay so players can apply hits, spend tokens on behalf of targets, undo messages, or submit secret
 * blind-planning actions even when they don't own the target document.
 *
 * Trust model: table of friends. The active GM executes relayed requests on behalf of players.
 */
import { SYSTEM_ID } from "./config.ts";
import { performUndo } from "./chat/undo.ts";
import { deleteExisting } from "./documents/delete-existing.ts";
import { applyActorDelta, applyHitToActor, type ActorDeltaPayload, type HitPayload } from "./effects/apply.ts";

const CHANNEL = `system.${SYSTEM_ID}` as const;

export interface PlanSubmitPayload {
    combatId: string;
    round: number;
    combatantId: string;
    actorUuid: string;
    name: string;
    poise: number;
    actionText: string;
    moveId?: string;
}

export interface PlanClearPayload {
    combatId: string;
    round: number;
    combatantId: string;
}

type SocketPacket =
    | { type: "hit"; actorUuid: string; payload: HitPayload }
    | { type: "delta"; actorUuid: string; payload: ActorDeltaPayload }
    | { type: "undo"; messageId: string }
    | { type: "deleteEffect"; effectUuid: string }
    | { type: "planSubmit"; payload: PlanSubmitPayload }
    | { type: "planClear"; payload: PlanClearPayload }
    | { type: "spendCardArmorToken"; messageId: string; targetActorUuid: string };

/** Run a hit application locally if we own the actor, otherwise relay to the active GM. */
export async function requestHit(actor: Actor.Implementation, payload: HitPayload): Promise<void> {
    if (actor.isOwner) return applyHitToActor(actor, payload);
    return emitToGM({ type: "hit", actorUuid: actor.uuid!, payload });
}

export async function requestDelta(actor: Actor.Implementation, payload: ActorDeltaPayload): Promise<void> {
    if (actor.isOwner) {
        await applyActorDelta(actor, payload);
        return;
    }
    return emitToGM({ type: "delta", actorUuid: actor.uuid!, payload });
}

export async function requestUndo(message: ChatMessage.Implementation): Promise<void> {
    if (game.user?.isGM) return performUndo(message);
    return emitToGM({ type: "undo", messageId: message.id! });
}

export async function requestDeleteEffect(effect: ActiveEffect.Implementation): Promise<void> {
    if (effect.isOwner) return deleteExisting(effect.parent, "ActiveEffect", [effect.id!]);
    return emitToGM({ type: "deleteEffect", effectUuid: effect.uuid! });
}

export async function requestPlanSubmit(payload: PlanSubmitPayload): Promise<void> {
    if (game.user?.isGM) {
        const { gmRecordPlan } = await import("./apps/blind-planning.ts");
        await gmRecordPlan(payload);
        return;
    }
    return emitToGM({ type: "planSubmit", payload });
}

export async function requestPlanClear(payload: PlanClearPayload): Promise<void> {
    if (game.user?.isGM) {
        const { gmClearPlan } = await import("./apps/blind-planning.ts");
        await gmClearPlan(payload);
        return;
    }
    return emitToGM({ type: "planClear", payload });
}

export async function requestSpendCardArmorToken(messageId: string, targetActorUuid: string): Promise<void> {
    if (game.user?.isGM) {
        const { spendArmorTokenOnCard } = await import("./chat/card.ts");
        await spendArmorTokenOnCard(messageId, targetActorUuid);
        return;
    }
    return emitToGM({ type: "spendCardArmorToken", messageId, targetActorUuid });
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
                    if (actor) await applyHitToActor(actor, packet.payload);
                    return;
                }
                case "delta": {
                    const actor = (await fromUuid(packet.actorUuid)) as Actor.Implementation | null;
                    if (actor) await applyActorDelta(actor, packet.payload);
                    return;
                }
                case "undo": {
                    const msg = game.messages?.get(packet.messageId) as ChatMessage.Implementation | undefined;
                    if (msg) await performUndo(msg);
                    return;
                }
                case "deleteEffect": {
                    const eff = (await fromUuid(packet.effectUuid)) as ActiveEffect.Implementation | null;
                    if (eff) await deleteExisting(eff.parent, "ActiveEffect", [eff.id!]);
                    return;
                }
                case "planSubmit": {
                    const { gmRecordPlan } = await import("./apps/blind-planning.ts");
                    await gmRecordPlan(packet.payload);
                    return;
                }
                case "planClear": {
                    const { gmClearPlan } = await import("./apps/blind-planning.ts");
                    await gmClearPlan(packet.payload);
                    return;
                }
                case "spendCardArmorToken": {
                    const { spendArmorTokenOnCard } = await import("./chat/card.ts");
                    await spendArmorTokenOnCard(packet.messageId, packet.targetActorUuid);
                    return;
                }
            }
        } catch (err) {
            console.error(`${SYSTEM_ID} | socket error`, packet, err);
        }
    });
}
