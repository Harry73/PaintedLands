/**
 * Interactive chat card button handlers:
 * - Apply Move (checks AC + defender Armor Tokens unless Shift-held; applies damage/instant kill/poise/bleed/stun)
 * - Post-roll +1 Accuracy Token (serialized through GM; triggers Shortblades crit tier upgrades by delta!)
 * - Post-roll +1 Armor Token (defender spends 1 Armor Token for +1 AC against this specific attack, serialized through GM)
 * - Vagabond Skill Reroll (-5 / -10 / -15... Poise; marks parent card superseded so earlier cards can't dodge escalation)
 * - Apply Spell (damage or undoable health/poise recovery)
 * - Square Undo button (visible to GM, message author, and originating requester)
 * - Collapsible dice breakdown toggle
 */
import { SYSTEM_ID } from "../config.ts";
import type { CharacterModel } from "../data/actor.ts";
import { clampPoise, rerollPoiseCost } from "../rules/dice.ts";
import { getUndo, isUndone, mergeUndo, type ActorUndoDelta } from "./undo.ts";
import {
    effectiveAttackTotal,
    effectiveCritForState,
    effectivePoiseDamage,
    effectiveStun,
    renderMoveCardHtml,
    rollMoveDamage,
    type DamageCardState,
    type MoveCardState,
} from "../rolls/move.ts";
import { rollVagabondSkill, type SkillCardFlags } from "../rolls/skill.ts";
import type { SpellCardFlags } from "../rolls/spell.ts";
import {
    requestHit,
    requestRecovery,
    requestRerollSkill,
    requestSpellBuff,
    requestSpendCardAccuracyToken,
    requestSpendCardArmorToken,
    requestUndo,
} from "../socket.ts";

/** Per-message serialization queue so concurrent Accuracy/Armor token spends and Undos never clobber each other. */
const cardQueues = new Map<string, Promise<void>>();
export function enqueueCardOp(messageId: string, fn: () => Promise<void>): Promise<void> {
    const prev = cardQueues.get(messageId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    cardQueues.set(messageId, tail);
    void tail.finally(() => {
        if (cardQueues.get(messageId) === tail) cardQueues.delete(messageId);
    });
    return next;
}

/** Resolve target actors from targeted tokens first, falling back to controlled tokens. */
function resolveTargetActors(): Actor.Implementation[] {
    const targeted = [...(game.user?.targets ?? [])]
        .map((t) => t.actor as Actor.Implementation | null)
        .filter((a): a is Actor.Implementation => Boolean(a));
    if (targeted.length) return targeted;
    return (canvas?.tokens?.controlled ?? [])
        .map((t) => t.actor as Actor.Implementation | null)
        .filter((a): a is Actor.Implementation => Boolean(a));
}

/**
 * Resolve the defending actor for "+1 Arm": prefer an owned targeted token (for GMs targeting an NPC), then an owned
 * controlled token, then the user's assigned character. This prevents a player who still has the enemy targeted from
 * getting "You don't own Enemy" when spending their own Armor Token.
 */
function resolveOwnedDefender(): Actor.Implementation | null {
    const ownedTarget = [...(game.user?.targets ?? [])]
        .map((t) => t.actor as Actor.Implementation | null)
        .find((a): a is Actor.Implementation => Boolean(a && a.isOwner));
    if (ownedTarget) return ownedTarget;

    const ownedControlled = (canvas?.tokens?.controlled ?? [])
        .map((t) => t.actor as Actor.Implementation | null)
        .find((a): a is Actor.Implementation => Boolean(a && a.isOwner));
    if (ownedControlled) return ownedControlled;

    const assigned = game.user?.character as Actor.Implementation | null;
    if (assigned?.isOwner) return assigned;

    return null;
}

/** GM-serialized Accuracy Token spend on an existing Move card. */
export function spendAccuracyTokenOnCard(messageId: string): Promise<void> {
    return enqueueCardOp(messageId, async () => {
        const message = game.messages?.get(messageId) as ChatMessage.Implementation | undefined;
        if (!message || isUndone(message)) return;
        const flags = (message.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
        const state = flags?.moveCard as MoveCardState | undefined;
        if (!state) return;

        const attacker = (await fromUuid(state.actorUuid)) as Actor.Implementation | null;
        if (!attacker) return;

        const sys = attacker.system as unknown as CharacterModel;
        if (sys.tokens.accuracy <= 0) {
            ui.notifications?.warn(`${attacker.name} has no Accuracy Tokens to spend.`);
            return;
        }

        const prevCrit = effectiveCritForState(state);
        const nextState: MoveCardState = {
            ...state,
            accuracyTokensSpent: state.accuracyTokensSpent + 1,
        };
        const nextCrit = effectiveCritForState(nextState);

        const actorUpdate: Record<string, unknown> = {
            "system.tokens.accuracy": sys.tokens.accuracy - 1,
        };
        const undoDelta: ActorUndoDelta = {
            actorUuid: attacker.uuid!,
            accuracyTokensDelta: -1,
        };

        await attacker.update(actorUpdate as never);

        const mergedUndo = mergeUndo(getUndo(message), { actorChanges: [undoDelta] });
        const msgUpdate: Record<string, unknown> = {
            content: renderMoveCardHtml(nextState),
            [`flags.${SYSTEM_ID}.moveCard`]: nextState,
            [`flags.${SYSTEM_ID}.undo`]: mergedUndo,
        };
        // If Shortblades +1 Acc changed the crit tier after an earlier damage roll, unlock Roll Damage for the upgraded crit.
        if (nextCrit !== prevCrit) {
            msgUpdate[`flags.${SYSTEM_ID}.damageRolled`] = false;
        }
        await message.update(msgUpdate as never);
    });
}

/** Serialized Vagabond skill reroll (runs directly for author/GM or on active GM when a player rerolls a GM-authored card). */
export function rerollSkillOnCard(messageId: string, requesterId?: string): Promise<void> {
    return enqueueCardOp(messageId, async () => {
        const liveMsg = game.messages?.get(messageId) as ChatMessage.Implementation | undefined;
        if (!liveMsg || isUndone(liveMsg)) return;
        const liveFlags = (liveMsg.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
        if (liveFlags?.rerolled) {
            ui.notifications?.info("This roll has already been rerolled; use the latest card to reroll again.");
            return;
        }
        const sc = liveFlags?.skillCard as SkillCardFlags | undefined;
        if (!sc) return;
        const actor = (await fromUuid(sc.actorUuid)) as Actor.Implementation | null;
        if (!actor) return;
        const requester = requesterId ? game.users?.get(requesterId) : game.user;
        const permitted = Boolean(
            requester?.isGM ||
                (requester && actor.testUserPermission(requester as never, CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER)),
        );
        if (!permitted) return;

        const cost = rerollPoiseCost(sc.rerollCount);
        const sys = actor.system as unknown as CharacterModel;
        if (sys.poise.value < cost) {
            ui.notifications?.warn(`${actor.name} needs ${cost} Poise to reroll (currently has ${sys.poise.value}).`);
            return;
        }
        // Mark the parent card superseded before posting the child so earlier cards can't dodge escalating Poise costs.
        await liveMsg.update({ [`flags.${SYSTEM_ID}.rerolled`]: true } as never);
        await actor.update({ "system.poise.value": clampPoise(sys.poise.value - cost) } as never);
        const child = await rollVagabondSkill(
            actor,
            sc.skillKey,
            { mode: sc.mode, dieMod: sc.dieMod, rerollCount: sc.rerollCount + 1 },
            { poiseSpent: cost, parentMessageId: liveMsg.id! },
        );
        if (requesterId && requesterId !== game.user?.id && child?.id) {
            await child.update({ [`flags.${SYSTEM_ID}.requesterId`]: requesterId } as never);
        }
    });
}

/** GM-serialized Armor Token spend by a defender against an existing Move card (+1 AC vs this attack). */
export function spendArmorTokenOnCard(messageId: string, targetActorUuid: string): Promise<void> {
    return enqueueCardOp(messageId, async () => {
        const message = game.messages?.get(messageId) as ChatMessage.Implementation | undefined;
        if (!message || isUndone(message)) return;
        const flags = (message.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
        const state = flags?.moveCard as MoveCardState | undefined;
        if (!state) return;

        const target = (await fromUuid(targetActorUuid)) as Actor.Implementation | null;
        if (!target) return;

        const sys = target.system as unknown as CharacterModel;
        if (sys.tokens.armor <= 0) {
            ui.notifications?.warn(`${target.name} has no Armor Tokens to spend.`);
            return;
        }

        await target.update({ "system.tokens.armor": sys.tokens.armor - 1 } as never);

        const spends = state.armorTokenSpends.map(([u, n, c]): [string, string, number] => [u, n, c]);
        const existing = spends.find(([u]) => u === target.uuid);
        if (existing) existing[2] += 1;
        else spends.push([target.uuid!, target.name ?? "Target", 1]);

        const targets = [...(state.targets ?? [])];
        if (!targets.some((t) => t.actorUuid === target.uuid)) {
            targets.push({ actorUuid: target.uuid!, name: target.name ?? "Target", ac: sys.ac });
        }

        const nextState: MoveCardState = { ...state, targets, armorTokenSpends: spends };
        const mergedUndo = mergeUndo(getUndo(message), {
            actorChanges: [{ actorUuid: target.uuid!, armorTokensDelta: -1 }],
        });

        await message.update({
            content: renderMoveCardHtml(nextState),
            [`flags.${SYSTEM_ID}.moveCard`]: nextState,
            [`flags.${SYSTEM_ID}.undo`]: mergedUndo,
        } as never);
    });
}

async function handleCardAction(message: ChatMessage.Implementation, button: HTMLElement, event: MouseEvent): Promise<void> {
    const action = button.dataset.cardAction ?? button.dataset.action;

    if (action === "toggleDice") {
        const box = button.closest(".pl-roll-box");
        const detail = box?.querySelector<HTMLElement>(".pl-dice-detail");
        if (detail) detail.classList.toggle("pl-collapsed");
        return;
    }

    if (action === "undo") {
        await requestUndo(message);
        return;
    }

    if (isUndone(message)) return;
    const flags = (message.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];

    if (action === "rerollSkill") {
        if (!message.id) return;
        const sc = flags?.skillCard as SkillCardFlags | undefined;
        if (!sc) return;
        const actor = (await fromUuid(sc.actorUuid)) as Actor.Implementation | null;
        if (!actor) return;
        if (!actor.isOwner && !game.user?.isGM) {
            ui.notifications?.warn(`Only ${actor.name}'s owner or the GM can reroll.`);
            return;
        }
        const cost = rerollPoiseCost(sc.rerollCount);
        const sys = actor.system as unknown as CharacterModel;
        if (sys.poise.value < cost) {
            ui.notifications?.warn(`${actor.name} needs ${cost} Poise to reroll (currently has ${sys.poise.value}).`);
            return;
        }
        // If this user authored the message (or is GM), update directly; otherwise relay through GM to mark parent rerolled.
        if (game.user?.isGM || message.isAuthor) {
            await rerollSkillOnCard(message.id, game.user?.id ?? undefined);
        } else {
            await requestRerollSkill(message.id);
        }
        return;
    }

    if (action === "spendAccuracyToken") {
        const state = flags?.moveCard as MoveCardState | undefined;
        if (!state) return;
        const attacker = (await fromUuid(state.actorUuid)) as Actor.Implementation | null;
        if (!attacker) return;
        if (!attacker.isOwner && !game.user?.isGM) {
            ui.notifications?.warn(`Only ${attacker.name}'s owner or the GM can spend their Accuracy Tokens.`);
            return;
        }
        await requestSpendCardAccuracyToken(message.id!);
        return;
    }

    if (action === "spendArmorToken") {
        const defender = resolveOwnedDefender();
        if (!defender) {
            ui.notifications?.warn("Select or target a character you own to spend an Armor Token.");
            return;
        }
        await requestSpendCardArmorToken(message.id!, defender.uuid!);
        return;
    }

    if (action === "rollDamage") {
        const state = flags?.moveCard as MoveCardState | undefined;
        if (!state) return;
        const attacker = (await fromUuid(state.actorUuid)) as Actor.Implementation | null;
        if (attacker && !attacker.isOwner && !game.user?.isGM) {
            ui.notifications?.warn(`Only ${attacker.name}'s owner or the GM can roll damage.`);
            return;
        }
        if (flags?.damageRolled && !(event.shiftKey && game.user?.isGM)) {
            ui.notifications?.info("Damage has already been rolled for this attack.");
            return;
        }
        await rollMoveDamage(message);
        return;
    }

    if (action === "applyDamage") {
        const dmg = flags?.damageCard as DamageCardState | undefined;
        if (!dmg) return;
        let targets = resolveTargetActors();
        if (!targets.length && dmg.hitTargetUuids?.length) {
            const resolved = await Promise.all(dmg.hitTargetUuids.map((u) => fromUuid(u)));
            targets = resolved.filter((a): a is Actor.Implementation => Boolean(a));
        }
        if (!targets.length) {
            ui.notifications?.warn("Target or select at least one token to apply damage.");
            return;
        }
        // Re-check live attack total & Armor Token spends from the parent Attack Card unless Shift-clicked!
        const parentMsg = dmg.attackMessageId
            ? (game.messages?.get(dmg.attackMessageId) as ChatMessage.Implementation | undefined)
            : undefined;
        const parentState = (
            parentMsg?.flags as Record<string, Record<string, unknown>> | undefined
        )?.[SYSTEM_ID]?.moveCard as MoveCardState | undefined;
        const liveAttackTotal = parentState?.isAttack ? effectiveAttackTotal(parentState) : undefined;

        const mult = Number.parseFloat(button.dataset.mult ?? "1") || 1;
        const multTag = mult === 0.5 ? " (½)" : mult === 2 ? " (2×)" : "";
        const scaledDamage = Math.floor(dmg.totalDamage * mult);
        const scaledNonCrit = Math.floor(dmg.nonCritDamage * mult);
        for (const target of targets) {
            const armorBonus = parentState?.armorTokenSpends.find(([u]) => u === target.uuid)?.[2] ?? 0;
            await requestHit(target, {
                sourceName: `${dmg.moveName}${multTag}`,
                damage: scaledDamage,
                nonlethal: dmg.nonlethal,
                instantKill: dmg.instantKill && mult === 1,
                poiseDamage: dmg.poiseDamage,
                bleedFormula: dmg.bleedFormula || undefined,
                stun: dmg.stun,
                nextAttackEffects: dmg.targetNextAttackEffects,
                statusEffects: dmg.targetStatusEffects,
                isCrit: Boolean(dmg.crit),
                nonCritDamage: scaledNonCrit,
                nonCritPoiseDamage: dmg.nonCritPoiseDamage,
                nonCritStun: dmg.nonCritStun,
                attackTotal: liveAttackTotal,
                armorTokensBonus: armorBonus,
                bypassAC: event.shiftKey || liveAttackTotal === undefined,
            });
        }
        return;
    }

    if (action === "applyMove") {
        const state = flags?.moveCard as MoveCardState | undefined;
        if (!state) return;
        const targets = resolveTargetActors();
        if (!targets.length) {
            ui.notifications?.warn("Target or select at least one token to apply this move.");
            return;
        }
        const attackTotal = state.isAttack ? effectiveAttackTotal(state) : undefined;
        const poiseDamage = effectivePoiseDamage(state);
        const stun = effectiveStun(state);

        for (const target of targets) {
            const armorEntry = state.armorTokenSpends.find(([u]) => u === target.uuid);
            await requestHit(target, {
                sourceName: state.moveName,
                damage: 0,
                nonlethal: state.nonlethal,
                poiseDamage,
                bleedFormula: state.bleedFormula || undefined,
                stun,
                nextAttackEffects: state.targetNextAttackEffects,
                statusEffects: state.targetStatusEffects,
                attackTotal,
                armorTokensBonus: armorEntry?.[2] ?? 0,
                bypassAC: event.shiftKey || !state.isAttack,
            });
        }
        return;
    }

    if (action === "applySpell") {
        const sc = flags?.spellCard as SpellCardFlags | undefined;
        if (!sc) return;
        const targets = resolveTargetActors();
        if (!targets.length) {
            ui.notifications?.warn("Target or select at least one token to apply this spell.");
            return;
        }
        for (const target of targets) {
            if (sc.damage) {
                // TODO: Confirm rules call with Adam/Ian on whether Spiritbolt (magic damage) bypasses Heavy Armor hit DR & Guard.
                await requestHit(target, {
                    sourceName: sc.spellName,
                    damage: sc.damage,
                    bypassAC: true,
                });
            }
            if (sc.healHealth || sc.healPoise) {
                await requestRecovery(target, {
                    sourceName: sc.spellName,
                    health: sc.healHealth ?? 0,
                    poise: sc.healPoise ?? 0,
                });
            }
            if (sc.buff) {
                await requestSpellBuff(target, {
                    sourceName: sc.spellName,
                    ...sc.buff,
                });
            }
        }
    }
}

export function registerChatListeners(): void {
    Hooks.on("renderChatMessageHTML", (message: ChatMessage.Implementation, html: HTMLElement) => {
        const flags = (message.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
        const requesterId = flags?.requesterId as string | undefined;
        const canUndo = Boolean(game.user?.isGM || message.isAuthor || (requesterId && requesterId === game.user?.id));

        const undoBtn = html.querySelector<HTMLElement>('[data-card-action="undo"], [data-action="undo"]');
        if (undoBtn && !canUndo) {
            undoBtn.remove();
        }
        if (isUndone(message)) {
            html.querySelector(".pl-card")?.classList.add("pl-undone");
        }
        if (flags?.rerolled) {
            const rerollBtn = html.querySelector<HTMLButtonElement>('[data-card-action="rerollSkill"]');
            if (rerollBtn) {
                rerollBtn.disabled = true;
                rerollBtn.title = "Already rerolled — use the latest card to reroll again.";
            }
        }
        if (flags?.damageRolled) {
            const dmgBtn = html.querySelector<HTMLButtonElement>('[data-card-action="rollDamage"]');
            if (dmgBtn && !game.user?.isGM) {
                dmgBtn.disabled = true;
                dmgBtn.title = "Damage already rolled for this attack.";
            }
        }

        for (const el of html.querySelectorAll<HTMLElement>("[data-card-action], [data-action='undo']")) {
            el.addEventListener("click", (event) => {
                event.preventDefault();
                if (el.dataset.busy) return;
                el.dataset.busy = "true";
                void handleCardAction(message, el, event).finally(() => delete el.dataset.busy);
            });
        }
    });
}
