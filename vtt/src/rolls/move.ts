/**
 * Weapon Move execution (PF2e-style two-step Attack -> Damage flow):
 * 1. Attack Card: pre-roll Advantage/Disadvantage dialog, Poise requirement/cost, Token grants, one-shot attack
 *    buff consumption, 2d6 / 3d6kh2 / 3d6kl2 Attack Roll, live target AC hit/miss checks, post-roll +1 Acc / +1 Arm
 *    token spending, and a "Roll Damage" button (or "Apply Effects" for damage-less attacks).
 * 2. Damage Card: clicking "Roll Damage" rolls damage dice (with active +1D/-1D, crit multipliers, bonus crit dice,
 *    and on-hit d6 rolls) and posts a Damage Card with an "Apply" button.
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
import type { CritRule, D6RollRule, MoveStatusSpec, NextAttackEffectSpec } from "../rules/move-parser.ts";
import { checkMovePoiseEligibility } from "../rules/moves.ts";
import { applyTokenDelta } from "../rules/tokens.ts";

export interface MoveCardTarget {
    actorUuid: string;
    name: string;
    ac: number;
}

/**
 * Plain JSON state stored in `flags["painted-lands"].moveCard` (the Attack / Move card).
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
    /** Target snapshots captured at roll time (or added when a defender spends an Armor Token). */
    targets: MoveCardTarget[];
    /** Damage formula already adjusted for active +1D/-1D buffs (rolled when the player clicks Roll Damage). */
    damageFormula: string;
    damageFlatBonus: number;
    nonlethal: boolean;
    critRules: CritRule[];
    /** Extra damage dice from buffs like Shortblades Sharpen/Stiletto applied when rolling damage on a Critical Strike. */
    critBonusDamageDice?: number;
    /** Unconditional self-heal roll for non-attack moves like Second Wind (Heal for 1d6 health). */
    selfHealFormula?: string;
    selfHealTotal?: number;
    selfHealDice?: DieDisplay[];
    d6RollSpec?: D6RollRule | null;
    poiseDamage: number;
    bleedFormula: string;
    tokensGainedText: string;
    /** One-shot or lingering buffs/debuffs granted to self by this move (displayed as buff tags). */
    grantedEffects?: string[];
    /** One-shot effects consumed by this move. */
    consumedEffects?: string[];
    /** One-shot next-attack debuffs inflicted on hit targets via Apply. */
    targetNextAttackEffects?: NextAttackEffectSpec[];
    /** Long-lived automated debuffs or time-bound reminders inflicted on hit targets via Apply. */
    targetStatusEffects?: MoveStatusSpec[];
    maneuver: string;
    aoe: string;
    positionalNote: string;
    notes: string[];
    /** Tuples of [targetActorUuid, targetName, count] for defenders who spent Armor Tokens against this card. */
    armorTokenSpends: [string, string, number][];
}

/** Plain JSON state stored in `flags["painted-lands"].damageCard` (the Step 2 Damage card). */
export interface DamageCardState {
    /** ChatMessage ID of the Step 1 Attack Card so Apply can re-verify live HIT/MISS after any +1 Acc / +1 Arm spends. */
    attackMessageId?: string;
    actorUuid: string;
    actorName: string;
    moveName: string;
    weaponSkill: WeaponSkillKey;
    order: number;
    damageFormula: string;
    baseDamage: number;
    damageDice: DieDisplay[];
    damageFlatBonus: number;
    nonlethal: boolean;
    crit: CritRule | null;
    critPoiseGained?: number;
    critHealAmount?: number;
    bonusCritDamage: number;
    bonusCritDice: DieDisplay[];
    totalDamage: number;
    instantKill: boolean;
    nonCritDamage: number;
    d6Result?: number;
    d6StunTriggered?: boolean;
    d6PoiseLoss?: number;
    d6Lines: string[];
    poiseDamage: number;
    nonCritPoiseDamage: number;
    bleedFormula: string;
    stun: boolean;
    nonCritStun: boolean;
    targetNextAttackEffects?: NextAttackEffectSpec[];
    targetStatusEffects?: MoveStatusSpec[];
    /** Actor UUIDs of targets that were hit on the Attack card (fallback if nothing is currently targeted on Apply). */
    hitTargetUuids: string[];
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

export function effectivePoiseDamage(state: MoveCardState): number {
    const crit = effectiveCritForState(state);
    return state.poiseDamage + (crit?.poiseDamage ?? 0);
}

export function effectiveStun(state: MoveCardState): boolean {
    const crit = effectiveCritForState(state);
    return Boolean(crit?.stun);
}

export interface TargetHitEvaluation {
    actorUuid: string;
    name: string;
    baseAc: number;
    armorBonus: number;
    effectiveAc: number;
    hit: boolean;
}

/** Evaluate each target on an Attack card against the live effective attack total and spent Armor Tokens. */
export function evaluateTargetsForState(state: MoveCardState): TargetHitEvaluation[] {
    const attackTotal = effectiveAttackTotal(state);
    return (state.targets ?? []).map((t) => {
        const armorBonus = state.armorTokenSpends.find(([u]) => u === t.actorUuid)?.[2] ?? 0;
        const effectiveAc = t.ac + armorBonus;
        return {
            actorUuid: t.actorUuid,
            name: t.name,
            baseAc: t.ac,
            armorBonus,
            effectiveAc,
            hit: attackTotal >= effectiveAc,
        };
    });
}

/** Pure HTML renderer for Step 1: the Move / Attack card (used on creation and after +1 Acc / +1 Arm). */
export function renderMoveCardHtml(state: MoveCardState, { undone = false }: { undone?: boolean } = {}): string {
    const skillLabel = WEAPON_SKILLS[state.weaponSkill]?.label ?? state.weaponSkill;
    const attackTotal = effectiveAttackTotal(state);
    const crit = state.isAttack ? effectiveCritForState(state) : null;
    const targetChecks = state.isAttack ? evaluateTargetsForState(state) : [];
    const anyHit = targetChecks.length === 0 || targetChecks.some((t) => t.hit);

    const modeBadge =
        state.mode === "advantage" ? "Advantage" : state.mode === "disadvantage" ? "Disadvantage" : "";
    const poiseBadge =
        state.poiseCost === 0
            ? ""
            : state.poiseCost > 0
              ? `<span class="pl-badge pl-badge-gain">+${state.poiseCost} Poise</span>`
              : `<span class="pl-badge pl-badge-cost">${state.poiseCost} Poise</span>`;

    const hasAttackMods = Boolean(state.accuracyMod || state.accuracyTokensSpent);
    const attackSubParts: string[] = [];
    if (hasAttackMods) {
        let breakdown = `nat ${state.naturalRoll}`;
        if (state.accuracyMod) breakdown += ` ${signed(state.accuracyMod)}`;
        if (state.accuracyTokensSpent) breakdown += ` +${state.accuracyTokensSpent} Acc`;
        attackSubParts.push(breakdown);
    }
    if (modeBadge) attackSubParts.push(modeBadge);
    else if (!hasAttackMods) attackSubParts.push("2d6");

    const attackSection = state.isAttack
        ? `
        <div class="pl-roll-box">
            <div class="pl-roll-summary" data-card-action="toggleDice" title="Click to expand/collapse dice">
                <span class="pl-roll-label">Attack</span>
                <span class="pl-roll-total">${attackTotal}</span>
                <span class="pl-roll-sub">${attackSubParts.join(" · ")}</span>
            </div>
            <div class="pl-dice-detail pl-collapsed">
                ${renderDiceChips(state.attackDice)}
            </div>
        </div>`
        : "";

    const targetChecksSection = targetChecks.length
        ? `
        <div class="pl-target-checks">
            ${targetChecks
                .map((tc) => {
                    const armNote = tc.armorBonus ? ` <small>(+${tc.armorBonus} Arm)</small>` : "";
                    const cls = tc.hit ? (crit ? "pl-verdict-crit" : "pl-verdict-hit") : "pl-verdict-miss";
                    const label = tc.hit ? (crit ? "CRIT HIT" : "HIT") : "MISS";
                    return `<div class="pl-target-row">
                        <span class="pl-target-name">vs ${esc(tc.name)}${armNote}</span>
                        <span class="pl-verdict ${cls}">${label}</span>
                    </div>`;
                })
                .join("")}
        </div>`
        : "";

    const critSection = crit
        ? `
        <div class="pl-crit-banner">
            <i class="fa-solid fa-burst"></i>
            <strong>Critical Strike!</strong> ${esc(crit.text)}
        </div>`
        : "";

    const selfHealSection = state.selfHealFormula
        ? `
        <div class="pl-roll-box">
            <div class="pl-roll-summary" data-card-action="toggleDice" title="Click to expand/collapse dice">
                <span class="pl-roll-label">Healed</span>
                <span class="pl-roll-total">+${state.selfHealTotal ?? 0}</span>
                <span class="pl-roll-sub">${esc(state.selfHealFormula)}</span>
            </div>
            <div class="pl-dice-detail pl-collapsed">
                ${renderDiceChips(state.selfHealDice ?? [])}
            </div>
        </div>`
        : "";

    const shortbladeHint =
        state.isAttack && state.weaponSkill === "shortblades" && state.critRules.length > 0 && !crit
            ? `<div class="pl-hint">Shortblades: Accuracy Tokens can push natural ${state.naturalRoll} toward Critical Strike.</div>`
            : "";

    const totalPoiseDmg = effectivePoiseDamage(state);
    const stuns = effectiveStun(state);

    const tags: string[] = [];
    if (state.tokensGainedText) tags.push(`<span class="pl-tag pl-tag-buff">${esc(state.tokensGainedText)}</span>`);
    for (const g of state.grantedEffects ?? []) tags.push(`<span class="pl-tag pl-tag-buff">${esc(g)}</span>`);
    for (const c of state.consumedEffects ?? []) tags.push(`<span class="pl-tag">Used: ${esc(c)}</span>`);
    if (totalPoiseDmg > 0) tags.push(`<span class="pl-tag pl-tag-cond">On Hit: −${totalPoiseDmg} Poise</span>`);
    if (state.bleedFormula) tags.push(`<span class="pl-tag pl-tag-cond">On Hit: Bleed ${esc(state.bleedFormula)}</span>`);
    for (const t of state.targetNextAttackEffects ?? []) {
        tags.push(`<span class="pl-tag pl-tag-cond">On Hit: Next Atk ${esc(t.badge)}</span>`);
    }
    for (const t of state.targetStatusEffects ?? []) {
        if (!t.reminderOnly && t.badge) {
            tags.push(`<span class="pl-tag pl-tag-cond">On Hit: ${esc(t.badge)}</span>`);
        }
    }
    if (stuns) tags.push(`<span class="pl-tag pl-tag-cond">On Hit: Stunned</span>`);
    if (state.maneuver) tags.push(`<span class="pl-tag">${esc(state.maneuver)}</span>`);
    if (state.aoe) tags.push(`<span class="pl-tag">${esc(state.aoe)}</span>`);

    // Show armor spends for any defender not already shown in targetChecks
    const listedTargets = new Set(targetChecks.map((t) => t.actorUuid));
    const extraArmorSpends = state.armorTokenSpends.filter(([u]) => !listedTargets.has(u));
    const armorSpendHtml = extraArmorSpends.length
        ? `<div class="pl-armor-spends">${extraArmorSpends
              .map(([, name, count]) => `<span class="pl-tag pl-tag-buff">${esc(name)}: +${count} AC (Armor Token)</span>`)
              .join("")}</div>`
        : "";

    const notesList = [
        ...(state.positionalNote ? [`<em>${esc(state.positionalNote)}</em>`] : []),
        ...state.notes.map((n) => esc(n)),
    ];

    // Determine primary footer action button for Step 2:
    // - Attack with damage formula or d6 roll -> "Roll Damage" (posts Damage card)
    // - Attack without damage formula (e.g. Clangor, Blood Rain) -> "Apply Effects"
    // - Non-attack with target effects (none currently, safe fallback) -> "Apply"
    const needsDamageRoll = Boolean(state.isAttack && (state.damageFormula || state.d6RollSpec));
    const hasDirectTargetEffect = Boolean(
        !needsDamageRoll &&
            (totalPoiseDmg > 0 ||
                state.bleedFormula ||
                stuns ||
                (state.targetNextAttackEffects?.length ?? 0) > 0 ||
                (state.targetStatusEffects?.length ?? 0) > 0),
    );

    let primaryBtnHtml = `<span class="pl-footer-spacer"></span>`;
    if (needsDamageRoll) {
        const effectiveFormula =
            crit && state.critBonusDamageDice
                ? adjustDamageDice(state.damageFormula, state.critBonusDamageDice)
                : state.damageFormula;
        const dmgTitle = crit?.instantKill
            ? "Roll Damage (Instant Kill)"
            : crit?.multiplier
              ? `Roll Damage (${effectiveFormula} ×${crit.multiplier})`
              : crit
                ? `Roll Damage (${effectiveFormula} Crit)`
                : effectiveFormula
                  ? `Roll Damage (${effectiveFormula})`
                  : "Roll on-hit effects";
        const btnCls = anyHit ? "pl-btn pl-btn-primary" : "pl-btn pl-btn-token";
        primaryBtnHtml = `<button type="button" class="${btnCls}" data-card-action="rollDamage" title="${esc(dmgTitle)}">
            <i class="fa-solid fa-dice-d20"></i> Damage
        </button>`;
    } else if (hasDirectTargetEffect) {
        const btnCls = anyHit ? "pl-btn pl-btn-primary" : "pl-btn pl-btn-token";
        primaryBtnHtml = `<button type="button" class="${btnCls}" data-card-action="applyMove" title="Apply on-hit effects to targeted tokens">
            <i class="fa-solid fa-crosshairs"></i> Apply Effects
        </button>`;
    }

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
                ${selfHealSection}
                ${targetChecksSection}
                ${critSection}
                ${shortbladeHint}
                ${tags.length ? `<div class="pl-tag-row">${tags.join("")}</div>` : ""}
                ${armorSpendHtml}
                ${notesList.length ? `<ul class="pl-notes-list">${notesList.map((l) => `<li>${l}</li>`).join("")}</ul>` : ""}
            </div>
            <footer class="pl-card-footer">
                ${primaryBtnHtml}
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

/** Pure HTML renderer for Step 2: the Damage Card posted when the player clicks "Roll Damage". */
export function renderDamageCardHtml(state: DamageCardState): string {
    const skillLabel = WEAPON_SKILLS[state.weaponSkill]?.label ?? state.weaponSkill;
    const crit = state.crit;

    const critBadge = crit ? `<span class="pl-badge pl-badge-warn">Critical Strike</span>` : "";

    const damageSection =
        state.damageFormula || state.instantKill
            ? `
        <div class="pl-roll-box pl-roll-damage">
            <div class="pl-roll-summary" data-card-action="toggleDice" title="Click to expand/collapse dice">
                <span class="pl-roll-label">Damage${state.nonlethal ? " (Nonlethal)" : ""}</span>
                <span class="pl-roll-total">${state.instantKill ? "INSTANT KILL" : state.totalDamage}</span>
                <span class="pl-roll-sub">
                    ${esc(state.damageFormula)}${crit?.multiplier ? ` ×${crit.multiplier}` : ""}${
                        state.bonusCritDamage ? ` +${state.bonusCritDamage} crit` : ""
                    }${state.damageFlatBonus ? ` ${signed(state.damageFlatBonus)}` : ""}${
                        state.instantKill && state.nonCritDamage ? ` (base ${state.nonCritDamage})` : ""
                    }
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
    if (state.critPoiseGained) tags.push(`<span class="pl-tag pl-tag-buff">Crit: +${state.critPoiseGained} Poise</span>`);
    if (state.critHealAmount) tags.push(`<span class="pl-tag pl-tag-buff">Crit: Healed ${state.critHealAmount}</span>`);
    if (state.poiseDamage > 0) tags.push(`<span class="pl-tag pl-tag-cond">Target −${state.poiseDamage} Poise</span>`);
    if (state.bleedFormula) tags.push(`<span class="pl-tag pl-tag-cond">Bleed ${esc(state.bleedFormula)}</span>`);
    if (state.stun) tags.push(`<span class="pl-tag pl-tag-cond">Stunned</span>`);
    for (const t of state.targetNextAttackEffects ?? []) {
        tags.push(`<span class="pl-tag pl-tag-cond">Target Next Attack: ${esc(t.badge)}</span>`);
    }
    for (const t of state.targetStatusEffects ?? []) {
        if (!t.reminderOnly && t.badge) {
            tags.push(`<span class="pl-tag pl-tag-cond">Target: ${esc(t.badge)}</span>`);
        }
    }

    const hasSelfUndo = Boolean(state.critPoiseGained || state.critHealAmount || state.attackMessageId);

    return `
        <div class="pl-card pl-damage-card">
            <header class="pl-card-header">
                <div class="pl-card-heading">
                    <span class="pl-card-title">${esc(state.moveName)} — Damage</span>
                    <span class="pl-card-subtitle">${esc(skillLabel)} #${state.order}</span>
                </div>
                <div class="pl-card-badges">${critBadge}</div>
            </header>
            <div class="pl-card-body">
                ${damageSection}
                ${d6Section}
                ${tags.length ? `<div class="pl-tag-row">${tags.join("")}</div>` : ""}
            </div>
            <footer class="pl-card-footer">
                <button type="button" class="pl-btn pl-btn-primary" data-card-action="applyDamage" data-mult="1" title="Apply damage and on-hit effects to targeted tokens (Shift-click to bypass AC check)">
                    <i class="fa-solid fa-crosshairs"></i> Apply
                </button>
                ${
                    !state.instantKill
                        ? `<button type="button" class="pl-btn pl-btn-token" data-card-action="applyDamage" data-mult="0.5" title="Apply half damage (rounded down)">
                               ½
                           </button>
                           <button type="button" class="pl-btn pl-btn-token" data-card-action="applyDamage" data-mult="2" title="Apply double damage">
                               2×
                           </button>`
                        : ""
                }
                ${
                    hasSelfUndo
                        ? `<button type="button" class="pl-btn pl-btn-undo" data-card-action="undo" title="Undo damage roll">
                               <i class="fa-solid fa-rotate-left"></i>
                           </button>`
                        : ""
                }
            </footer>
        </div>
    `;
}

/** Step 2: Roll damage (plus any on-hit d6 and crit self-rewards) from an Attack card and post a Damage Card. */
export async function rollMoveDamage(attackMessage: ChatMessage.Implementation): Promise<ChatMessage.Implementation | null> {
    const flags = (attackMessage.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
    const state = flags?.moveCard as MoveCardState | undefined;
    if (!state) return null;

    const actor = (await fromUuid(state.actorUuid)) as Actor.Implementation | null;
    const crit = effectiveCritForState(state);
    const rolls: Roll[] = [];

    // Apply crit-only bonus damage dice (e.g. Shortblades Sharpen/Stiletto) if the attack is a Critical Strike
    const finalFormula =
        crit && state.critBonusDamageDice
            ? adjustDamageDice(state.damageFormula, state.critBonusDamageDice)
            : state.damageFormula;

    let baseDamage = 0;
    let damageDice: DieDisplay[] = [];
    if (finalFormula) {
        const dmgRoll = await new Roll(finalFormula).evaluate();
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

    // Apply crit self-rewards (Poise gain / self-heal) here on Step 2 (on hit) rather than on Step 1 before AC is checked.
    let critPoiseGained = 0;
    let critHealAmount = 0;
    const actorUndoChanges: NonNullable<UndoRecord["actorChanges"]> = [];
    if (actor && actor.isOwner && crit && (crit.poiseGain || crit.heal)) {
        const sys = actor.system as unknown as CharacterModel;
        const actorUpdate: Record<string, unknown> = {};
        const delta: NonNullable<UndoRecord["actorChanges"]>[number] = { actorUuid: actor.uuid! };
        if (crit.poiseGain) {
            const nextPoise = clampPoise(sys.poise.value + crit.poiseGain);
            const actual = nextPoise - sys.poise.value;
            critPoiseGained = crit.poiseGain;
            if (actual !== 0) {
                actorUpdate["system.poise.value"] = nextPoise;
                delta.poiseDelta = actual;
            }
        }
        if (crit.heal) {
            const healRoll = await new Roll(crit.heal).evaluate();
            rolls.push(healRoll);
            critHealAmount = healRoll.total ?? 0;
            const nextHealth = Math.min(sys.health.max, sys.health.value + critHealAmount);
            const actual = nextHealth - sys.health.value;
            if (actual !== 0) {
                actorUpdate["system.health.value"] = nextHealth;
                delta.healthDelta = actual;
            }
        }
        if (Object.keys(actorUpdate).length) {
            await actor.update(actorUpdate as never);
            actorUndoChanges.push(delta);
        }
    }

    let d6Result: number | undefined;
    let d6StunTriggered = false;
    let d6PoiseLoss = 0;
    if (state.d6RollSpec) {
        const d6 = await new Roll("1d6").evaluate();
        rolls.push(d6);
        d6Result = d6.total ?? 1;
        if (state.d6RollSpec.stunOn.includes(d6Result)) d6StunTriggered = true;
        if (state.d6RollSpec.poiseLossTimes5) d6PoiseLoss = d6Result * 5;
    }

    const instantKill = Boolean(crit?.instantKill);
    const nonCritDamage = Math.max(0, baseDamage + state.damageFlatBonus);
    const totalDamage = instantKill
        ? 0
        : Math.max(0, computeDamageTotal(baseDamage, crit, bonusCritDamage) + state.damageFlatBonus);
    const nonCritPoiseDamage = state.poiseDamage + d6PoiseLoss;
    const poiseDamage = nonCritPoiseDamage + (crit?.poiseDamage ?? 0);
    const nonCritStun = Boolean(d6StunTriggered);
    const stun = Boolean(crit?.stun || d6StunTriggered);

    const hitTargetUuids = evaluateTargetsForState(state)
        .filter((t) => t.hit)
        .map((t) => t.actorUuid);

    // Mark parent Attack card as having rolled damage so accidental clicks don't reroll damage.
    if (attackMessage.id && (game.user?.isGM || attackMessage.isAuthor)) {
        await attackMessage.update({ [`flags.${SYSTEM_ID}.damageRolled`]: true } as never);
    }

    const dmgState: DamageCardState = {
        ...(attackMessage.id ? { attackMessageId: attackMessage.id } : {}),
        actorUuid: state.actorUuid,
        actorName: state.actorName,
        moveName: state.moveName,
        weaponSkill: state.weaponSkill,
        order: state.order,
        damageFormula: finalFormula,
        baseDamage,
        damageDice,
        damageFlatBonus: state.damageFlatBonus,
        nonlethal: state.nonlethal,
        crit,
        ...(critPoiseGained ? { critPoiseGained } : {}),
        ...(critHealAmount ? { critHealAmount } : {}),
        bonusCritDamage,
        bonusCritDice,
        totalDamage,
        instantKill,
        nonCritDamage,
        d6Result,
        d6StunTriggered,
        d6PoiseLoss,
        d6Lines: state.d6RollSpec?.lines ?? [],
        poiseDamage,
        nonCritPoiseDamage,
        bleedFormula: state.bleedFormula,
        stun,
        nonCritStun,
        ...(state.targetNextAttackEffects?.length ? { targetNextAttackEffects: state.targetNextAttackEffects } : {}),
        ...(state.targetStatusEffects?.length ? { targetStatusEffects: state.targetStatusEffects } : {}),
        hitTargetUuids,
    };

    const undo: UndoRecord = {
        actorChanges: actorUndoChanges,
        ...(attackMessage.id ? { restoreDamageRollMessageId: attackMessage.id } : {}),
    };

    return (await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ actor: (actor ?? undefined) as never }),
        content: renderDamageCardHtml(dmgState),
        rolls,
        flags: {
            [SYSTEM_ID]: {
                damageCard: dmgState,
                undo,
            },
        },
    } as never)) as ChatMessage.Implementation;
}

/** Prompt the player for Advantage/Disadvantage & situational modifiers, then execute Step 1 (the Attack / Move). */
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
                    label: auto.isAttack ? "Roll Attack" : "Execute Move",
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

/** Step 1: Roll ONLY the Attack Roll (if an attack), check target ACs, apply Poise/Tokens/Buffs, and post the Move card. */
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

    // 1. Attack Roll ONLY (damage is rolled in Step 2 via the "Roll Damage" button)
    let naturalRoll = 0;
    let attackDice: DieDisplay[] = [];
    const accuracyMod = auto.accuracyMod + actorSys.attackBonus + input.situationalAccuracy;
    if (auto.isAttack) {
        const atkRoll = await new Roll(attackDiceFormula(input.mode)).evaluate();
        rolls.push(atkRoll);
        naturalRoll = atkRoll.total ?? 0;
        attackDice = extractDice(atkRoll);
    }

    // Snapshot currently targeted tokens for live AC hit/miss checks on the Attack card
    const targets: MoveCardTarget[] = [];
    if (auto.isAttack) {
        const seen = new Set<string>();
        for (const tok of game.user?.targets ?? []) {
            const targetActor = tok.actor as Actor.Implementation | null;
            if (!targetActor?.uuid || seen.has(targetActor.uuid)) continue;
            seen.add(targetActor.uuid);
            const tSys = targetActor.system as unknown as CharacterModel;
            targets.push({
                actorUuid: targetActor.uuid,
                name: tok.name || targetActor.name || "Target",
                ac: tSys.ac,
            });
        }
    }

    // 2. Roll unconditional self-heal for non-attack moves (e.g. Second Wind: Heal for 1d6 health)
    let selfHealTotal: number | undefined;
    let selfHealDice: DieDisplay[] | undefined;
    if (auto.selfHealFormula) {
        const healRoll = await new Roll(auto.selfHealFormula).evaluate();
        rolls.push(healRoll);
        selfHealTotal = healRoll.total ?? 0;
        selfHealDice = extractDice(healRoll);
    }

    // Pre-compute adjusted damage formula (preserving active +1D/-1D buffs after consumption!)
    const adjustedFormula = adjustDamageDice(auto.damageFormula, actorSys.damageDiceBonus);

    // 3. Apply Poise cost/gain, self-heal, and Token gains to the actor (crit self-rewards apply in Step 2 on hit)
    const poiseDelta = move.poiseCost;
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
    if (selfHealTotal && selfHealTotal > 0) {
        const nextHealth = Math.min(actorSys.health.max, actorSys.health.value + selfHealTotal);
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

    // 4. Consume one-shot effects on the actor (recording snapshots so Undo restores them!)
    const deletedEffects = consumedEffectDocs.length ? snapshotEffectsForUndo(consumedEffectDocs) : [];
    const consumedNames = consumedEffectDocs.map((e) => e.name ?? "Effect");
    if (consumedEffectDocs.length) {
        await deleteExisting(
            actor,
            "ActiveEffect",
            consumedEffectDocs.map((e) => e.id!).filter(Boolean),
        );
    }

    // 5. Create any self-targeted next-attack or long-lived status effects granted by this move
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
        targets,
        damageFormula: adjustedFormula,
        damageFlatBonus: actorSys.damageBonus + input.situationalDamage,
        nonlethal: auto.nonlethal,
        critRules: effectiveCritRules,
        ...(critBonusDamageDice ? { critBonusDamageDice } : {}),
        ...(auto.selfHealFormula ? { selfHealFormula: auto.selfHealFormula, selfHealTotal, selfHealDice } : {}),
        ...(auto.d6Roll ? { d6RollSpec: auto.d6Roll } : {}),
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
