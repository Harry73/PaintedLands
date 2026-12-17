/**
 * Interactive chat card button handlers:
 * - Apply Move (checks AC + defender Armor Tokens unless Shift-held; applies damage/instant kill/poise/bleed/stun)
 * - Post-roll +1 Accuracy Token (updates card in place; triggers Shortblades crit upgrades!)
 * - Post-roll +1 Armor Token (defender spends 1 Armor Token for +1 AC against this specific attack)
 * - Vagabond Skill Reroll (-5 / -10 / -15... Poise)
 * - Apply Spell (damage or health/poise recovery)
 * - Square Undo button
 * - Collapsible dice breakdown toggle
 */
import { SYSTEM_ID } from "../config.ts";
import type { CharacterModel } from "../data/actor.ts";
import { rerollPoiseCost } from "../rules/dice.ts";
import { extractDice } from "./html.ts";
import { getUndo, isUndone, mergeUndo, type UndoRecord } from "./undo.ts";
import {
    effectiveAttackTotal,
    effectiveCritForState,
    effectiveDamageTotal,
    effectivePoiseDamage,
    effectiveStun,
    renderMoveCardHtml,
    type MoveCardState,
} from "../rolls/move.ts";
import { rollVagabondSkill, type SkillCardFlags } from "../rolls/skill.ts";
import type { SpellCardFlags } from "../rolls/spell.ts";
import { requestDelta, requestHit, requestSpendCardArmorToken, requestUndo } from "../socket.ts";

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

/** Spend 1 Accuracy Token from the attacker on an existing Move card and re-render it in place. */
export async function spendAccuracyTokenOnCard(message: ChatMessage.Implementation): Promise<void> {
    if (isUndone(message)) return;
    const flags = (message.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
    const state = flags?.moveCard as MoveCardState | undefined;
    if (!state) return;

    const attacker = (await fromUuid(state.actorUuid)) as Actor.Implementation | null;
    if (!attacker) return;
    if (!attacker.isOwner) {
        ui.notifications?.warn(`Only ${attacker.name}'s owner or the GM can spend their Accuracy Tokens.`);
        return;
    }

    const sys = attacker.system as unknown as CharacterModel;
    if (sys.tokens.accuracy <= 0) {
        ui.notifications?.warn(`${attacker.name} has no Accuracy Tokens to spend.`);
        return;
    }

    const prevCrit = effectiveCritForState(state);
    await attacker.update({ "system.tokens.accuracy": sys.tokens.accuracy - 1 } as never);

    const nextState: MoveCardState = {
        ...state,
        accuracyTokensSpent: state.accuracyTokensSpent + 1,
    };

    // Shortblades: spending an Accuracy Token can push into a new crit tier with bonus damage or healing!
    const nextCrit = effectiveCritForState(nextState);
    if (nextCrit && nextCrit !== prevCrit) {
        if (nextCrit.bonusDamage && !nextState.bonusCritDamage) {
            const critRoll = await new Roll(nextCrit.bonusDamage).evaluate();
            nextState.bonusCritDamage = critRoll.total ?? 0;
            nextState.bonusCritDice = extractDice(critRoll);
        }
        if (nextCrit.poiseGain) {
            await attacker.update({ "system.poise.value": (attacker.system as unknown as CharacterModel).poise.value + nextCrit.poiseGain } as never);
            nextState.poiseCost += nextCrit.poiseGain;
        }
        if (nextCrit.heal && !nextState.critHealResult) {
            const healRoll = await new Roll(nextCrit.heal).evaluate();
            nextState.critHealResult = healRoll.total ?? 0;
            const cur = attacker.system as unknown as CharacterModel;
            await attacker.update({
                "system.health.value": Math.min(cur.health.max, cur.health.value + nextState.critHealResult),
            } as never);
        }
    }

    const extraUndo: UndoRecord = {
        actorChanges: [
            {
                actorUuid: attacker.uuid!,
                accuracyTokensDelta: -1,
                ...(nextCrit && nextCrit !== prevCrit && nextCrit.poiseGain ? { poiseDelta: nextCrit.poiseGain } : {}),
            },
        ],
    };

    const mergedUndo = mergeUndo(getUndo(message), extraUndo);
    await message.update({
        content: renderMoveCardHtml(nextState),
        [`flags.${SYSTEM_ID}.moveCard`]: nextState,
        [`flags.${SYSTEM_ID}.undo`]: mergedUndo,
    } as never);
}

/** Spend 1 Armor Token from a defending actor against an existing Move card (+1 AC vs this attack). */
export async function spendArmorTokenOnCard(messageId: string, targetActorUuid: string): Promise<void> {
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

    const nextState: MoveCardState = { ...state, armorTokenSpends: spends };
    const mergedUndo = mergeUndo(getUndo(message), {
        actorChanges: [{ actorUuid: target.uuid!, armorTokensDelta: -1 }],
    });

    await message.update({
        content: renderMoveCardHtml(nextState),
        [`flags.${SYSTEM_ID}.moveCard`]: nextState,
        [`flags.${SYSTEM_ID}.undo`]: mergedUndo,
    } as never);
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
        const sc = flags?.skillCard as SkillCardFlags | undefined;
        if (!sc) return;
        const actor = (await fromUuid(sc.actorUuid)) as Actor.Implementation | null;
        if (!actor) return;
        if (!actor.isOwner) {
            ui.notifications?.warn(`Only ${actor.name}'s owner or the GM can reroll.`);
            return;
        }
        const cost = rerollPoiseCost(sc.rerollCount);
        const sys = actor.system as unknown as CharacterModel;
        await actor.update({ "system.poise.value": sys.poise.value - cost } as never);
        await rollVagabondSkill(
            actor,
            sc.skillKey,
            { mode: sc.mode, dieMod: sc.dieMod, rerollCount: sc.rerollCount + 1 },
            { poiseSpent: cost },
        );
        return;
    }

    if (action === "spendAccuracyToken") {
        await spendAccuracyTokenOnCard(message);
        return;
    }

    if (action === "spendArmorToken") {
        const targets = resolveTargetActors();
        const defender = targets[0] ?? (game.user?.character as Actor.Implementation | null);
        if (!defender) {
            ui.notifications?.warn("Select or target a character to spend an Armor Token.");
            return;
        }
        if (!defender.isOwner && !game.user?.isGM) {
            ui.notifications?.warn(`You don't own ${defender.name}.`);
            return;
        }
        await requestSpendCardArmorToken(message.id!, defender.uuid!);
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
        const { total: damage, instantKill } = effectiveDamageTotal(state);
        const poiseDamage = effectivePoiseDamage(state);
        const stun = effectiveStun(state);

        for (const target of targets) {
            const armorEntry = state.armorTokenSpends.find(([u]) => u === target.uuid);
            await requestHit(target, {
                sourceName: state.moveName,
                damage,
                nonlethal: state.nonlethal,
                instantKill,
                poiseDamage,
                bleedFormula: state.bleedFormula || undefined,
                stun,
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
                await requestHit(target, {
                    sourceName: sc.spellName,
                    damage: sc.damage,
                    bypassAC: true,
                });
            }
            if (sc.healHealth || sc.healPoise) {
                await requestDelta(target, {
                    healthDelta: sc.healHealth ?? 0,
                    poiseDelta: sc.healPoise ?? 0,
                });
                ui.notifications?.info(
                    `${target.name}: ${[
                        sc.healHealth ? `+${sc.healHealth} Health` : "",
                        sc.healPoise ? `+${sc.healPoise} Poise` : "",
                    ]
                        .filter(Boolean)
                        .join(", ")}`,
                );
            }
        }
    }
}

export function registerChatListeners(): void {
    Hooks.on("renderChatMessageHTML", (message: ChatMessage.Implementation, html: HTMLElement) => {
        // Hide undo button for users who neither own the message nor are GM
        const undoBtn = html.querySelector<HTMLElement>('[data-card-action="undo"], [data-action="undo"]');
        if (undoBtn && !game.user?.isGM && !message.isAuthor) {
            undoBtn.remove();
        }
        if (isUndone(message)) {
            html.querySelector(".pl-card")?.classList.add("pl-undone");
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
