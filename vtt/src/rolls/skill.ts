/**
 * Vagabond Skill Tests (2d6 roll-under per die) and escalating Poise Rerolls (5, 10, 15, ...).
 */
import { SYSTEM_ID, VAGABOND_SKILLS, type VagabondSkillKey } from "../config.ts";
import { esc, extractDice, type DieDisplay } from "../chat/html.ts";
import type { UndoRecord } from "../chat/undo.ts";
import type { CharacterModel } from "../data/actor.ts";
import {
    evaluateSkillTest,
    rerollPoiseCost,
    skillDiceFormula,
    type AdvMode,
    type SkillDieMod,
} from "../rules/dice.ts";

export interface SkillRollOptions {
    mode: AdvMode;
    dieMod: SkillDieMod;
    rerollCount?: number;
}

export interface SkillCardFlags {
    actorUuid: string;
    skillKey: VagabondSkillKey;
    mode: AdvMode;
    dieMod: SkillDieMod;
    rerollCount: number;
}

/** Prompt for Advantage/Neutral/Disadvantage and optional -1 die modifier, unless skipDialog is true. */
export async function promptAndRollSkill(
    actor: Actor.Implementation,
    skillKey: VagabondSkillKey,
    { skipDialog = false }: { skipDialog?: boolean } = {},
): Promise<ChatMessage.Implementation | null> {
    const meta = VAGABOND_SKILLS[skillKey];
    const sys = actor.system as unknown as CharacterModel;
    const rating = sys.skills.vagabond[skillKey];

    let options: SkillRollOptions = { mode: "neutral", dieMod: "none" };
    if (!skipDialog) {
        const content = `
            <div class="pl-dialog">
                <p class="pl-dialog-hint">Roll 2d6 under <strong>${esc(meta.label)} (${rating})</strong> — each die is evaluated separately.</p>
                <div class="form-group">
                    <label>Roll Mode</label>
                    <select name="mode">
                        <option value="neutral" selected>Neutral (2d6)</option>
                        <option value="advantage">Advantage (3d6, drop highest)</option>
                        <option value="disadvantage">Disadvantage (3d6, drop lowest)</option>
                    </select>
                </div>
                <div class="form-group">
                    <label>Die Modifier</label>
                    <select name="dieMod">
                        <option value="none" selected>None</option>
                        <option value="one-minus-1">-1 to one die</option>
                        <option value="both-minus-1">-1 to both dice</option>
                    </select>
                </div>
            </div>
        `;
        const result = await foundry.applications.api.DialogV2.wait({
            window: { title: `${meta.label} Skill Test` },
            content,
            buttons: [
                {
                    action: "roll",
                    label: "Roll",
                    icon: "fa-solid fa-dice",
                    default: true,
                    callback: (_ev: Event, button: HTMLButtonElement) => {
                        const form = button.form;
                        return {
                            mode: ((form?.elements.namedItem("mode") as HTMLSelectElement | null)?.value ?? "neutral") as AdvMode,
                            dieMod: ((form?.elements.namedItem("dieMod") as HTMLSelectElement | null)?.value ?? "none") as SkillDieMod,
                        };
                    },
                },
                { action: "cancel", label: "Cancel" },
            ],
            rejectClose: false,
        } as never);
        if (!result || result === "cancel") return null;
        options = result as SkillRollOptions;
    }

    return rollVagabondSkill(actor, skillKey, options);
}

/** Execute a Vagabond Skill Test and post the chat card. */
export async function rollVagabondSkill(
    actor: Actor.Implementation,
    skillKey: VagabondSkillKey,
    options: SkillRollOptions,
    { poiseSpent = 0, parentMessageId }: { poiseSpent?: number; parentMessageId?: string } = {},
): Promise<ChatMessage.Implementation> {
    const meta = VAGABOND_SKILLS[skillKey];
    const sys = actor.system as unknown as CharacterModel;
    const rating = sys.skills.vagabond[skillKey];
    const rerollCount = options.rerollCount ?? 0;

    const formula = skillDiceFormula(options.mode);
    const roll = await new Roll(formula).evaluate();
    const dice = extractDice(roll);
    const kept = dice.filter((d) => d.active).map((d) => d.value);
    const evalResult = evaluateSkillTest(kept, rating, options.dieMod);

    const nextCost = rerollPoiseCost(rerollCount);
    const modeLabel =
        options.mode === "advantage"
            ? "Advantage (3d6 drop high)"
            : options.mode === "disadvantage"
              ? "Disadvantage (3d6 drop low)"
              : "2d6";
    const modLabel =
        options.dieMod === "both-minus-1"
            ? "−1 both dice"
            : options.dieMod === "one-minus-1"
              ? "−1 one die"
              : "";

    // Render die chips: kept dice color-coded pass/fail against rating, dropped die struck through.
    let keptIdx = 0;
    const diceHtml = dice
        .map((d: DieDisplay) => {
            if (d.discarded) return `<span class="pl-die pl-die-dropped" title="Dropped">${d.value}</span>`;
            const adj = evalResult.adjustedDice[keptIdx++];
            const pass = adj <= rating;
            const cls = pass ? "pl-die pl-die-pass" : "pl-die pl-die-fail";
            const label = adj !== d.value ? `${d.value}→${adj}` : `${d.value}`;
            return `<span class="${cls}" title="${pass ? "Success" : "Fail"} (<= ${rating})">${label}</span>`;
        })
        .join("");

    const undo: UndoRecord | undefined =
        poiseSpent > 0 || parentMessageId
            ? {
                  actorChanges: poiseSpent > 0 ? [{ actorUuid: actor.uuid!, poiseDelta: -poiseSpent }] : [],
                  ...(parentMessageId ? { restoreRerollMessageId: parentMessageId } : {}),
              }
            : undefined;

    const cardFlags: SkillCardFlags = {
        actorUuid: actor.uuid!,
        skillKey,
        mode: options.mode,
        dieMod: options.dieMod,
        rerollCount,
    };

    const html = `
        <div class="pl-card pl-skill-card pl-outcome-${evalResult.outcome}">
            <header class="pl-card-header">
                <span class="pl-card-title">${esc(meta.label)} Test</span>
                <span class="pl-badge">Rating ${rating}</span>
            </header>
            <div class="pl-card-body">
                <div class="pl-skill-row">
                    <div class="pl-dice-row">${diceHtml}</div>
                    <span class="pl-outcome-badge pl-outcome-${evalResult.outcome}">${esc(evalResult.label)}</span>
                </div>
                <div class="pl-card-meta">
                    <span>${esc(modeLabel)}</span>
                    ${modLabel ? `<span>${esc(modLabel)}</span>` : ""}
                    ${rerollCount > 0 ? `<span>Reroll #${rerollCount} (−${poiseSpent} Poise)</span>` : ""}
                </div>
            </div>
            <footer class="pl-card-footer">
                <button type="button" class="pl-btn pl-btn-primary" data-card-action="rerollSkill">
                    <i class="fa-solid fa-dice"></i> Reroll (−${nextCost} Poise)
                </button>
                ${
                    undo
                        ? `<button type="button" class="pl-btn pl-btn-undo" data-card-action="undo" title="Undo Poise spend"><i class="fa-solid fa-rotate-left"></i></button>`
                        : ""
                }
            </footer>
        </div>
    `;

    return (await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ actor: actor as never }),
        content: html,
        rolls: [roll],
        flags: {
            [SYSTEM_ID]: {
                skillCard: cardFlags,
                ...(undo ? { undo } : {}),
            },
        },
    } as never)) as ChatMessage.Implementation;
}
