/**
 * Weapon Move execution: pre-roll Advantage/Disadvantage dialog, Poise requirement/cost, Token grants,
 * 2d6 / 3d6kh2 / 3d6kl2 Attack Roll, Damage Roll, Natural-roll Critical Strikes (plus Shortblades Accuracy Token
 * crit boost), d6 secondary rolls, and live-updatable Move chat cards.
 */
import { SYSTEM_ID, WEAPON_SKILLS, type WeaponSkillKey } from "../config.ts";
import { esc, extractDice, renderDiceChips, signed, type DieDisplay } from "../chat/html.ts";
import type { UndoRecord } from "../chat/undo.ts";
import type { CharacterModel } from "../data/actor.ts";
import type { PaintedLandsEffectModel } from "../data/effect.ts";
import type { MoveModel } from "../data/item.ts";
import { deleteExisting } from "../documents/delete-existing.ts";
import {
    buildMoveStatusEffectData,
    buildNextAttackEffectData,
    snapshotEffectsForUndo,
} from "../effects/apply.ts";
import {
    attackDiceFormula,
    clampPoise,
    computeDamageTotal,
    expandCritRules,
    matchCritRule,
    type AdvMode,
} from "../rules/dice.ts";
import type { CritRule, MoveStatusSpec, NextAttackEffectSpec } from "../rules/move-parser.ts";
import { checkMovePoiseEligibility } from "../rules/moves.ts";
import { applyTokenDelta } from "../rules/tokens.ts";

/**
 * Plain JSON state stored in `flags["painted-lands"].moveCard`.
 * NOTE: Never use dotted UUIDs as object keys; `armorTokenSpends` uses `[actorUuid, actorName, count]` tuples!
 */
export interface MoveCardState {
    actorUuid: string;
    actorName: string;
    moveName: string;
    weaponSkill: WeaponSkillKey;
    order: number;
    poiseCost: number;
    isAttack: boolean;
    mode: AdvMode;
    naturalRoll: number;
    attackDice: DieDisplay[];
    accuracyMod: number;
    accuracyTokensSpent: number;
    damageFormula: string;
    baseDamage: number;
    damageDice: DieDisplay[];
    damageFlatBonus: number;
    nonlethal: boolean;
    critRules: CritRule[];
    bonusCritDamage: number;
    bonusCritDice: DieDisplay[];
    /** Extra damage dice from buffs like Shortblades Sharpen/Stiletto if a post-roll Accuracy Token pushes into a crit. */
    pendingCritBonusDice?: number;
    damageDieFaces?: number;
    critHealResult?: number;
    d6Result?: number;
    d6StunTriggered?: boolean;
    d6PoiseLoss?: number;
    d6Lines: string[];
    poiseDamage: number;
    bleedFormula: string;
    tokensGainedText: string;
    /** One-shot buffs/debuffs granted to self by this move (displayed as buff tags). */
    grantedEffects?: string[];
    /** One-shot next-attack effects consumed by this attack roll. */
    consumedEffects?: string[];
    /** One-shot next-attack debuffs inflicted on hit targets via Apply. */
    targetNextAttackEffects?: NextAttackEffectSpec[];
    /** Long-lived automated debuffs or time-bound reminders inflicted on hit targets via Apply. */
    targetStatusEffects?: MoveStatusSpec[];
    maneuver: string;
    aoe: string;
    positionalNote: string;
    requirements: string[];
    notes: string[];
    /** Tuples of [targetActorUuid, targetName, count] for defenders who spent Armor Tokens against this card. */
    armorTokenSpends: [string, string, number][];
}

export interface MoveRollInput {
    mode: AdvMode;
    situationalAccuracy: number;
    situationalDamage: number;
    tokenChoiceKind: "accuracy" | "armor";
}

/** Add or subtract dice from a standard XdY formula (e.g. "+1D damage" turns 2d6 into 3d6, min 1 die). */
export function adjustDamageDice(formula: string, deltaDice: number): string {
    if (!formula || !deltaDice) return formula;
    const m = formula.match(/^(\d+)d(\d+)$/i);
    if (!m) return formula;
    const count = Math.max(1, Number.parseInt(m[1], 10) + deltaDice);
    return `${count}d${m[2]}`;
}

export function effectiveCritForState(state: MoveCardState): CritRule | null {
    return matchCritRule(
        state.critRules,
        state.naturalRoll,
        state.accuracyTokensSpent,
        state.weaponSkill === "shortblades",
    );
}

export function effectiveAttackTotal(state: MoveCardState): number {
    return state.naturalRoll + state.accuracyMod + state.accuracyTokensSpent;
}

export function effectiveDamageTotal(state: MoveCardState): { total: number; instantKill: boolean; crit: CritRule | null } {
    const crit = effectiveCritForState(state);
    if (crit?.instantKill) return { total: 0, instantKill: true, crit };
    const total = computeDamageTotal(state.baseDamage, crit, state.bonusCritDamage) + state.damageFlatBonus;
    return { total: Math.max(0, total), instantKill: false, crit };
}

export function effectivePoiseDamage(state: MoveCardState): number {
    const crit = effectiveCritForState(state);
    return state.poiseDamage + (crit?.poiseDamage ?? 0) + (state.d6PoiseLoss ?? 0);
}

export function effectiveStun(state: MoveCardState): boolean {
    const crit = effectiveCritForState(state);
    return Boolean(crit?.stun || state.d6StunTriggered);
}

/** Pure HTML renderer for a Move card (used both on creation and after spending Accuracy/Armor Tokens). */
export function renderMoveCardHtml(state: MoveCardState, { undone = false }: { undone?: boolean } = {}): string {
    const skillLabel = WEAPON_SKILLS[state.weaponSkill]?.label ?? state.weaponSkill;
    const attackTotal = effectiveAttackTotal(state);
    const { total: dmgTotal, instantKill, crit } = effectiveDamageTotal(state);
    const totalPoiseDmg = effectivePoiseDamage(state);
    const stuns = effectiveStun(state);

    const modeBadge =
        state.mode === "advantage" ? "Advantage" : state.mode === "disadvantage" ? "Disadvantage" : "";
    const poiseBadge =
        state.poiseCost === 0
            ? ""
            : state.poiseCost > 0
              ? `<span class="pl-badge pl-badge-gain">+${state.poiseCost} Poise</span>`
              : `<span class="pl-badge pl-badge-cost">${state.poiseCost} Poise</span>`;

    const attackSection = state.isAttack
        ? `
        <div class="pl-roll-box">
            <div class="pl-roll-summary" data-card-action="toggleDice" title="Click to expand/collapse dice">
                <span class="pl-roll-label">Attack</span>
                <span class="pl-roll-total">${attackTotal}</span>
                <span class="pl-roll-sub">
                    nat ${state.naturalRoll}${state.accuracyMod ? ` ${signed(state.accuracyMod)}` : ""}${
                        state.accuracyTokensSpent ? ` +${state.accuracyTokensSpent} Acc` : ""
                    }${modeBadge ? ` · ${modeBadge}` : ""}
                </span>
            </div>
            <div class="pl-dice-detail pl-collapsed">
                ${renderDiceChips(state.attackDice)}
            </div>
        </div>`
        : "";

    const critSection = crit
        ? `
        <div class="pl-crit-banner">
            <i class="fa-solid fa-burst"></i>
            <strong>Critical Strike!</strong> ${esc(crit.text)}
            ${state.critHealResult ? ` (Healed ${state.critHealResult})` : ""}
        </div>`
        : "";

    const shortbladeHint =
        state.isAttack && state.weaponSkill === "shortblades" && state.critRules.length > 0 && !crit
            ? `<div class="pl-hint">Shortblades: Accuracy Tokens can push natural ${state.naturalRoll} toward Critical Strike.</div>`
            : "";

    const damageSection =
        state.damageFormula || instantKill
            ? `
        <div class="pl-roll-box pl-roll-damage">
            <div class="pl-roll-summary" data-card-action="toggleDice" title="Click to expand/collapse dice">
                <span class="pl-roll-label">Damage${state.nonlethal ? " (Nonlethal)" : ""}</span>
                <span class="pl-roll-total">${instantKill ? "INSTANT KILL" : dmgTotal}</span>
                <span class="pl-roll-sub">
                    ${esc(state.damageFormula)}${crit?.multiplier ? ` ×${crit.multiplier}` : ""}${
                        state.bonusCritDamage ? ` +${state.bonusCritDamage} crit` : ""
                    }${state.damageFlatBonus ? ` ${signed(state.damageFlatBonus)}` : ""}
                </span>
            </div>
            <div class="pl-dice-detail pl-collapsed">
                ${renderDiceChips(state.damageDice)}
                ${state.bonusCritDice.length ? ` <span class="pl-dice-sep">+</span> ${renderDiceChips(state.bonusCritDice)}` : ""}
            </div>
        </div>`
            : "";

    const d6Section =
        state.d6Result !== undefined
            ? `
        <div class="pl-d6-box">
            <strong>d6 Roll:</strong> <span class="pl-die">${state.d6Result}</span>
            ${state.d6StunTriggered ? `<span class="pl-tag pl-tag-cond">Target Stunned!</span>` : ""}
            ${state.d6PoiseLoss ? `<span class="pl-tag pl-tag-cond">Target −${state.d6PoiseLoss} Poise</span>` : ""}
            ${state.d6Lines.length ? `<div class="pl-d6-lines">${state.d6Lines.map((l) => `<div>${esc(l)}</div>`).join("")}</div>` : ""}
        </div>`
            : "";

    const tags: string[] = [];
    if (state.tokensGainedText) tags.push(`<span class="pl-tag pl-tag-buff">${esc(state.tokensGainedText)}</span>`);
    for (const g of state.grantedEffects ?? []) tags.push(`<span class="pl-tag pl-tag-buff">${esc(g)}</span>`);
    for (const c of state.consumedEffects ?? []) tags.push(`<span class="pl-tag">Used: ${esc(c)}</span>`);
    if (totalPoiseDmg > 0) tags.push(`<span class="pl-tag pl-tag-cond">Target −${totalPoiseDmg} Poise</span>`);
    if (state.bleedFormula) tags.push(`<span class="pl-tag pl-tag-cond">Bleed ${esc(state.bleedFormula)}</span>`);
    for (const t of state.targetNextAttackEffects ?? []) {
        tags.push(`<span class="pl-tag pl-tag-cond">Target Next Attack: ${esc(t.badge)}</span>`);
    }
    for (const t of state.targetStatusEffects ?? []) {
        if (!t.reminderOnly && t.badge) {
            tags.push(`<span class="pl-tag pl-tag-cond">Target: ${esc(t.badge)}</span>`);
        }
    }
    if (stuns) tags.push(`<span class="pl-tag pl-tag-cond">Stunned</span>`);
    if (state.maneuver) tags.push(`<span class="pl-tag">${esc(state.maneuver)}</span>`);
    if (state.aoe) tags.push(`<span class="pl-tag">${esc(state.aoe)}</span>`);

    const armorSpendHtml = state.armorTokenSpends.length
        ? `<div class="pl-armor-spends">${state.armorTokenSpends
              .map(([, name, count]) => `<span class="pl-tag pl-tag-buff">${esc(name)}: +${count} AC (Armor Token)</span>`)
              .join("")}</div>`
        : "";

    const notesList = [
        ...(state.positionalNote ? [`<em>${esc(state.positionalNote)}</em>`] : []),
        ...state.notes.map((n) => esc(n)),
    ];

    const hasApplicableEffect = Boolean(
        state.isAttack ||
            state.damageFormula ||
            instantKill ||
            totalPoiseDmg > 0 ||
            state.bleedFormula ||
            stuns ||
            (state.targetNextAttackEffects?.length ?? 0) > 0 ||
            (state.targetStatusEffects?.length ?? 0) > 0,
    );

    return `
        <div class="pl-card pl-move-card${undone ? " pl-undone" : ""}">
            <header class="pl-card-header">
                <div class="pl-card-heading">
                    <span class="pl-card-title">${esc(state.moveName)}</span>
                    <span class="pl-card-subtitle">${esc(skillLabel)} #${state.order}</span>
                </div>
                <div class="pl-card-badges">${poiseBadge}</div>
            </header>
            <div class="pl-card-body">
                ${attackSection}
                ${critSection}
                ${shortbladeHint}
                ${damageSection}
                ${d6Section}
                ${tags.length ? `<div class="pl-tag-row">${tags.join("")}</div>` : ""}
                ${armorSpendHtml}
                ${notesList.length ? `<ul class="pl-notes-list">${notesList.map((l) => `<li>${l}</li>`).join("")}</ul>` : ""}
            </div>
            <footer class="pl-card-footer">
                ${
                    hasApplicableEffect
                        ? `<button type="button" class="pl-btn pl-btn-primary" data-card-action="applyMove" title="Apply to targeted tokens (Shift-click to bypass AC check)">
                               <i class="fa-solid fa-crosshairs"></i> Apply
                           </button>`
                        : `<span class="pl-footer-spacer"></span>`
                }
                ${
                    state.isAttack
                        ? `<button type="button" class="pl-btn pl-btn-token" data-card-action="spendAccuracyToken" title="Spend 1 Accuracy Token (+1 to hit)">
                               +1 Acc
                           </button>
                           <button type="button" class="pl-btn pl-btn-token" data-card-action="spendArmorToken" title="Defender spends 1 Armor Token (+1 AC vs this attack)">
                               +1 Arm
                           </button>`
                        : ""
                }
                <button type="button" class="pl-btn pl-btn-undo" data-card-action="undo" title="Undo move">
                    <i class="fa-solid fa-rotate-left"></i>
                </button>
            </footer>
        </div>
    `;
}

/** Prompt the player for Advantage/Disadvantage & situational modifiers, then execute the Weapon Move. */
export async function promptAndUseMove(
    actor: Actor.Implementation,
    item: Item.Implementation,
    { skipDialog = false }: { skipDialog?: boolean } = {},
): Promise<ChatMessage.Implementation | null> {
    const actorSys = actor.system as unknown as CharacterModel;
    const move = item.system as unknown as MoveModel;
    const auto = move.automation;

    const poiseCheck = checkMovePoiseEligibility(move, actorSys.poise.value);
    const activeNextAttackEffects = auto.isAttack
        ? [...actor.effects].filter(
              (e) => e.active && (e.system as unknown as PaintedLandsEffectModel).consumeOnAttack,
          )
        : [];
    const nextAttackHint = activeNextAttackEffects.length
        ? `<div class="pl-dialog-hint"><i class="fa-solid fa-bolt"></i> Applying &amp; consuming: <strong>${activeNextAttackEffects
              .map((e) => esc(e.name))
              .join(", ")}</strong></div>`
        : "";

    let input: MoveRollInput = {
        mode: "neutral",
        situationalAccuracy: 0,
        situationalDamage: 0,
        tokenChoiceKind: "accuracy",
    };

    const needsDialog = !skipDialog && (auto.isAttack || auto.tokenChoice > 0 || !poiseCheck.eligible);
    if (needsDialog) {
        const reqList = move.additionalRequirements.length
            ? `<div class="pl-dialog-reqs"><strong>Requirements:</strong> ${move.additionalRequirements.map(esc).join(" · ")}</div>`
            : "";
        const posTexts = [
            auto.positionalNote,
            auto.aoe && /positional/i.test(auto.aoe) ? auto.aoe : "",
        ].filter(Boolean);
        const posHint = posTexts.length
            ? `<div class="pl-dialog-hint"><i class="fa-solid fa-compass"></i> ${posTexts.map(esc).join(" · ")}</div>`
            : "";
        const poiseWarn = !poiseCheck.eligible
            ? `<div class="pl-dialog-warn"><i class="fa-solid fa-triangle-exclamation"></i> ${
                  poiseCheck.missingRequirement
                      ? `Requires ${move.poiseRequirement} Poise`
                      : `Costs ${-move.poiseCost} Poise`
              } (current: ${actorSys.poise.value}). You can still execute if the GM allows.</div>`
            : "";
        const tokenChoiceField =
            auto.tokenChoice > 0
                ? `<div class="form-group">
                       <label>Token Choice (+${auto.tokenChoice})</label>
                       <select name="tokenChoiceKind">
                           <option value="accuracy" selected>Accuracy Token</option>
                           <option value="armor">Armor Token</option>
                       </select>
                   </div>`
                : "";
        const attackFields = auto.isAttack
            ? `<div class="form-group">
                   <label>Roll Mode</label>
                   <select name="mode">
                       <option value="neutral" selected>Neutral (2d6)</option>
                       <option value="advantage">Advantage (3d6, drop lowest)</option>
                       <option value="disadvantage">Disadvantage (3d6, drop highest)</option>
                   </select>
               </div>
               <div class="form-group">
                   <label>Situational Attack Mod</label>
                   <input type="number" name="situationalAccuracy" value="0" step="1" />
               </div>
               <div class="form-group">
                   <label>Situational Damage Mod</label>
                   <input type="number" name="situationalDamage" value="0" step="1" />
               </div>`
            : "";

        const content = `
            <div class="pl-dialog">
                ${poiseWarn}
                ${nextAttackHint}
                ${posHint}
                ${reqList}
                ${attackFields}
                ${tokenChoiceField}
            </div>
        `;

        const result = await foundry.applications.api.DialogV2.wait({
            window: { title: `${item.name} (${move.poiseCostLabel} Poise)` },
            content,
            buttons: [
                {
                    action: "use",
                    label: auto.isAttack ? "Roll Move" : "Execute Move",
                    icon: "fa-solid fa-swords",
                    default: true,
                    callback: (_ev: Event, button: HTMLButtonElement) => {
                        const form = button.form;
                        return {
                            mode: ((form?.elements.namedItem("mode") as HTMLSelectElement | null)?.value ?? "neutral") as AdvMode,
                            situationalAccuracy: Number.parseInt(
                                (form?.elements.namedItem("situationalAccuracy") as HTMLInputElement | null)?.value ?? "0",
                                10,
                            ) || 0,
                            situationalDamage: Number.parseInt(
                                (form?.elements.namedItem("situationalDamage") as HTMLInputElement | null)?.value ?? "0",
                                10,
                            ) || 0,
                            tokenChoiceKind: ((form?.elements.namedItem("tokenChoiceKind") as HTMLSelectElement | null)?.value ?? "accuracy") as
                                | "accuracy"
                                | "armor",
                        };
                    },
                },
                { action: "cancel", label: "Cancel" },
            ],
            rejectClose: false,
        } as never);
        if (!result || result === "cancel") return null;
        input = result as MoveRollInput;
    }

    return executeMove(actor, item, input);
}

/** Roll and apply costs/tokens for a Weapon Move, posting the interactive chat card. */
export async function executeMove(
    actor: Actor.Implementation,
    item: Item.Implementation,
    input: MoveRollInput,
): Promise<ChatMessage.Implementation> {
    const actorSys = actor.system as unknown as CharacterModel;
    const move = item.system as unknown as MoveModel;
    const auto = move.automation;
    const rolls: Roll[] = [];

    // Collect active one-shot effects to apply & consume on this move:
    // - consumeOnAttack effects (on Attack moves)
    // - doubleNextBleed (Sawtooth Edge) on moves that inflict Bleed
    // - expiresOnManeuver (Meteor Cleave) on moves that Maneuver
    let critBonusDamageDice = 0;
    let critRangeExpand = 0;
    let doubleBleed = false;
    const consumedEffectDocs: ActiveEffect.Implementation[] = [];
    for (const eff of actor.allApplicableEffects()) {
        if (!eff.active) continue;
        const es = eff.system as unknown as PaintedLandsEffectModel;
        const ownedByActor = (eff.parent as unknown) === actor && Boolean(eff.id);
        if (auto.isAttack) {
            critBonusDamageDice += es.critBonusDamageDice || 0;
            critRangeExpand += es.critRangeExpand || 0;
            if (es.consumeOnAttack && ownedByActor) {
                consumedEffectDocs.push(eff as ActiveEffect.Implementation);
            }
        }
        if (auto.bleedFormula && es.doubleNextBleed && !doubleBleed) {
            doubleBleed = true;
            if (ownedByActor && !consumedEffectDocs.includes(eff as ActiveEffect.Implementation)) {
                consumedEffectDocs.push(eff as ActiveEffect.Implementation);
            }
        }
        if (auto.maneuver && es.expiresOnManeuver && ownedByActor && !consumedEffectDocs.includes(eff as ActiveEffect.Implementation)) {
            consumedEffectDocs.push(eff as ActiveEffect.Implementation);
        }
    }

    let effectiveBleedFormula = auto.bleedFormula;
    if (doubleBleed && effectiveBleedFormula) {
        const bm = effectiveBleedFormula.match(/^(\d+)d(\d+)$/i);
        if (bm) effectiveBleedFormula = `${Number.parseInt(bm[1], 10) * 2}d${bm[2]}`;
    }

    const effectiveCritRules = expandCritRules(auto.critRules, critRangeExpand);

    // 1. Attack Roll
    let naturalRoll = 0;
    let attackDice: DieDisplay[] = [];
    const accuracyMod = auto.accuracyMod + actorSys.attackBonus + input.situationalAccuracy;
    if (auto.isAttack) {
        const atkRoll = await new Roll(attackDiceFormula(input.mode)).evaluate();
        rolls.push(atkRoll);
        naturalRoll = atkRoll.total ?? 0;
        attackDice = extractDice(atkRoll);
    }

    // 2. Check natural-roll crit
    const crit = auto.isAttack ? matchCritRule(effectiveCritRules, naturalRoll, 0, false) : null;

    // 3. Damage Roll (includes damageDiceBonus + critBonusDamageDice if already critting)
    const totalDiceMod = actorSys.damageDiceBonus + (crit ? critBonusDamageDice : 0);
    const adjustedFormula = adjustDamageDice(auto.damageFormula, totalDiceMod);
    const facesMatch = auto.damageFormula.match(/^\d+d(\d+)$/i);
    const damageDieFaces = facesMatch ? Number.parseInt(facesMatch[1], 10) : undefined;
    const pendingCritBonusDice = !crit && critBonusDamageDice > 0 && damageDieFaces ? critBonusDamageDice : 0;

    let baseDamage = 0;
    let damageDice: DieDisplay[] = [];
    if (adjustedFormula) {
        const dmgRoll = await new Roll(adjustedFormula).evaluate();
        rolls.push(dmgRoll);
        baseDamage = dmgRoll.total ?? 0;
        damageDice = extractDice(dmgRoll);
    }

    let bonusCritDamage = 0;
    let bonusCritDice: DieDisplay[] = [];
    if (crit?.bonusDamage) {
        const critRoll = await new Roll(crit.bonusDamage).evaluate();
        rolls.push(critRoll);
        bonusCritDamage = critRoll.total ?? 0;
        bonusCritDice = extractDice(critRoll);
    }

    let critHealResult: number | undefined;
    if (crit?.heal) {
        const healRoll = await new Roll(crit.heal).evaluate();
        rolls.push(healRoll);
        critHealResult = healRoll.total ?? 0;
    }

    // 4. Secondary d6 roll (Stunning Slash, Comet Crush, Jesting Thrust, Skullduggery...)
    let d6Result: number | undefined;
    let d6StunTriggered = false;
    let d6PoiseLoss = 0;
    if (auto.d6Roll) {
        const d6 = await new Roll("1d6").evaluate();
        rolls.push(d6);
        d6Result = d6.total ?? 1;
        if (auto.d6Roll.stunOn.includes(d6Result)) d6StunTriggered = true;
        if (auto.d6Roll.poiseLossTimes5) d6PoiseLoss = d6Result * 5;
    }

    // 5. Apply Poise cost/gain, crit poise/heal, and Token gains to the actor
    const poiseDelta = move.poiseCost + (crit?.poiseGain ?? 0);
    const addAcc = auto.gainAccuracyTokens + (input.tokenChoiceKind === "accuracy" ? auto.tokenChoice : 0);
    const addArm = auto.gainArmorTokens + (input.tokenChoiceKind === "armor" ? auto.tokenChoice : 0);

    const update: Record<string, unknown> = {};
    const undoChange: NonNullable<UndoRecord["actorChanges"]>[number] = { actorUuid: actor.uuid! };

    if (poiseDelta !== 0) {
        const nextPoise = clampPoise(actorSys.poise.value + poiseDelta);
        const actualDelta = nextPoise - actorSys.poise.value;
        if (actualDelta !== 0) {
            undoChange.poiseDelta = actualDelta;
            update["system.poise.value"] = nextPoise;
        }
    }
    if (critHealResult && critHealResult > 0) {
        const nextHealth = Math.min(actorSys.health.max, actorSys.health.value + critHealResult);
        const actualHeal = nextHealth - actorSys.health.value;
        if (actualHeal !== 0) {
            undoChange.healthDelta = actualHeal;
            update["system.health.value"] = nextHealth;
        }
    }

    const tokenParts: string[] = [];
    if (addAcc > 0 || addArm > 0) {
        const res = applyTokenDelta(actorSys.tokens, addAcc, addArm);
        const accDiff = res.next.accuracy - actorSys.tokens.accuracy;
        const armDiff = res.next.armor - actorSys.tokens.armor;
        if (accDiff !== 0) undoChange.accuracyTokensDelta = accDiff;
        if (armDiff !== 0) undoChange.armorTokensDelta = armDiff;
        update["system.tokens.accuracy"] = res.next.accuracy;
        update["system.tokens.armor"] = res.next.armor;
        if (res.addedAccuracy > 0) tokenParts.push(`+${res.addedAccuracy} Accuracy Token`);
        if (res.addedArmor > 0) tokenParts.push(`+${res.addedArmor} Armor Token`);
        if (res.capped) tokenParts.push("(capped at 3)");
    }

    if (Object.keys(update).length) {
        await actor.update(update as never);
    }

    // 6. Consume one-shot effects on the actor (recording snapshots so Undo restores them!)
    const deletedEffects = consumedEffectDocs.length ? snapshotEffectsForUndo(consumedEffectDocs) : [];
    const consumedNames = consumedEffectDocs.map((e) => e.name ?? "Effect");
    if (consumedEffectDocs.length) {
        await deleteExisting(
            actor,
            "ActiveEffect",
            consumedEffectDocs.map((e) => e.id!).filter(Boolean),
        );
    }

    // 7. Create any self-targeted next-attack or long-lived status effects granted by this move
    const selfNextSpecs = auto.nextAttackEffects.filter((s) => s.target === "self");
    const targetNextSpecs = auto.nextAttackEffects.filter((s) => s.target === "target");
    const selfStatusSpecs = auto.statusEffects.filter((s) => s.target === "self");
    const targetStatusSpecs = auto.statusEffects.filter((s) => s.target === "target");
    const currentRound = game.combat?.round ?? 0;

    const createdEffectIds: string[] = [];
    const grantedEffects: string[] = [];
    const effectsToCreate: Record<string, unknown>[] = [];
    for (const s of selfNextSpecs) {
        effectsToCreate.push(buildNextAttackEffectData(item.name ?? "Move", s));
        grantedEffects.push(`Next Attack: ${s.badge}`);
    }
    for (const s of selfStatusSpecs) {
        effectsToCreate.push(buildMoveStatusEffectData(item.name ?? "Move", s, currentRound));
        if (!s.reminderOnly && s.badge) grantedEffects.push(`${item.name}: ${s.badge}`);
    }
    if (effectsToCreate.length) {
        const created = (await actor.createEmbeddedDocuments("ActiveEffect", effectsToCreate as never)) as ActiveEffect.Implementation[];
        for (const e of created) if (e.id) createdEffectIds.push(e.id);
    }

    const state: MoveCardState = {
        actorUuid: actor.uuid!,
        actorName: actor.name ?? "Character",
        moveName: item.name ?? "Move",
        weaponSkill: move.weaponSkill as WeaponSkillKey,
        order: move.order,
        poiseCost: poiseDelta,
        isAttack: auto.isAttack,
        mode: input.mode,
        naturalRoll,
        attackDice,
        accuracyMod,
        accuracyTokensSpent: 0,
        damageFormula: adjustedFormula,
        baseDamage,
        damageDice,
        damageFlatBonus: actorSys.damageBonus + input.situationalDamage,
        nonlethal: auto.nonlethal,
        critRules: effectiveCritRules,
        bonusCritDamage,
        bonusCritDice,
        ...(pendingCritBonusDice ? { pendingCritBonusDice, damageDieFaces } : {}),
        critHealResult,
        d6Result,
        d6StunTriggered,
        d6PoiseLoss,
        d6Lines: auto.d6Roll?.lines ?? [],
        poiseDamage: auto.poiseDamage,
        bleedFormula: effectiveBleedFormula,
        tokensGainedText: tokenParts.join(", "),
        ...(grantedEffects.length ? { grantedEffects } : {}),
        ...(consumedNames.length ? { consumedEffects: consumedNames } : {}),
        ...(targetNextSpecs.length ? { targetNextAttackEffects: targetNextSpecs } : {}),
        ...(targetStatusSpecs.length ? { targetStatusEffects: targetStatusSpecs } : {}),
        maneuver: auto.maneuver,
        aoe: auto.aoe,
        positionalNote: auto.positionalNote,
        requirements: [...move.additionalRequirements],
        notes: [...auto.notes],
        armorTokenSpends: [],
    };

    const undo: UndoRecord = {
        actorChanges: Object.keys(update).length ? [undoChange] : [],
        createdEffects: createdEffectIds.length ? [{ actorUuid: actor.uuid!, effectIds: createdEffectIds }] : [],
        deletedEffects: deletedEffects.length ? [{ actorUuid: actor.uuid!, effects: deletedEffects }] : [],
    };

    return (await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ actor: actor as never }),
        content: renderMoveCardHtml(state),
        rolls,
        flags: {
            [SYSTEM_ID]: {
                moveCard: state,
                undo,
            },
        },
    } as never)) as ChatMessage.Implementation;
}
