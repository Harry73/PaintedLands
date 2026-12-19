/**
 * Blind Round Planning — secret per-combatant action selection integrated directly into the Combat Tracker.
 *
 * Privacy model:
 * - Publicly, `combat.flags["painted-lands"].readyList` holds only `{ combatantId, name, poise }[]` so everyone
 *   sees who is Ready and at what Poise, without seeing anyone's chosen action.
 * - Secret actions are relayed to the active GM via socket and stored in a GM-only `user`-scoped setting
 *   (`secretPlans`), which Foundry never broadcasts to other clients. Each player also keeps their own local
 *   submission keyed by `${combatId}:${round}:${combatantId}` so stale plans from earlier rounds never bleed over.
 * - All GM mutations (record, clear, reveal, purge) run through one serialized queue so simultaneous lock-ins and
 *   reveals never race.
 */
import { BASIC_ACTIONS, SYSTEM_ID, WEAPON_SKILLS } from "../config.ts";
import { esc } from "../chat/html.ts";
import type { CharacterModel } from "../data/actor.ts";
import type { MoveModel, SpellModel } from "../data/item.ts";
import type { PaintedLandsCombat } from "../documents/combat.ts";
import { checkMovePoiseEligibility, getGroupedActorMoves } from "../rules/moves.ts";
import { requestPlanClear, requestPlanSubmit, type PlanClearPayload, type PlanSubmitPayload } from "../socket.ts";

const SETTING_KEY = "secretPlans";

export interface ReadyEntry {
    combatantId: string;
    name: string;
    poise: number;
}

export interface RevealedPlanEntry {
    combatantId: string;
    actionText: string;
    preset?: string;
}

interface StoredSecretPlan {
    combatId: string;
    round: number;
    combatantId: string;
    actorUuid: string;
    name: string;
    poise: number;
    actionText: string;
    preset?: string;
    moveId?: string;
}

/** Local-client memory keyed by `${combatId}:${round}:${combatantId}` so players see their own locked-in text for the current round only. */
const localSubmitted = new Map<string, { actionText: string; preset?: string }>();
function localKey(combatId: string, round: number, combatantId: string): string {
    return `${combatId}:${round}:${combatantId}`;
}

export function registerBlindPlanningSettings(): void {
    game.settings?.register(SYSTEM_ID as never, SETTING_KEY as never, {
        name: "Blind Planning Secret Store",
        scope: "user",
        config: false,
        type: Array,
        default: [],
    } as never);
}

function readGmPlans(): StoredSecretPlan[] {
    if (!game.user?.isGM) return [];
    const raw = game.settings?.get(SYSTEM_ID as never, SETTING_KEY as never);
    return Array.isArray(raw) ? (raw as StoredSecretPlan[]) : [];
}

async function writeGmPlans(plans: StoredSecretPlan[]): Promise<void> {
    if (!game.user?.isGM) return;
    await game.settings?.set(SYSTEM_ID as never, SETTING_KEY as never, plans as never);
}

export function readyListOf(combat: Combat): ReadyEntry[] {
    const flags = (combat.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
    const list = flags?.readyList;
    return Array.isArray(list) ? (list as ReadyEntry[]) : [];
}

export function revealedPlansOf(combat: Combat): RevealedPlanEntry[] {
    const flags = (combat.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
    const list = flags?.revealedPlans;
    return Array.isArray(list) ? (list as RevealedPlanEntry[]) : [];
}

/** Return the current user's own (or GM's) locked-in plan for a combatant in the given round, if any. */
export function getOwnSubmittedPlanEntry(
    combatId: string,
    round: number,
    combatantId: string,
): { actionText: string; preset?: string } | null {
    if (game.user?.isGM) {
        const hit = readGmPlans().find(
            (p) => p.combatId === combatId && p.round === round && p.combatantId === combatantId,
        );
        if (hit) return { actionText: hit.actionText, preset: hit.preset };
    }
    return localSubmitted.get(localKey(combatId, round, combatantId)) ?? null;
}

/** Return the current user's own (or GM's) locked-in action text for a combatant in the given round, if any. */
export function getOwnSubmittedPlan(combatId: string, round: number, combatantId: string): string {
    return getOwnSubmittedPlanEntry(combatId, round, combatantId)?.actionText ?? "";
}

/** Submit a combatant's secret plan for the current round (used by both the tracker popup and character sheet). */
export async function submitCombatantPlan(
    combat: PaintedLandsCombat,
    combatant: Combatant.Implementation,
    preset: string,
    notes: string,
): Promise<boolean> {
    if (combat.phase === "between") {
        ui.notifications?.warn(`Round ${combat.round} has ended — wait for the GM to open Round ${combat.round + 1} planning.`);
        return false;
    }
    const actor = combatant.actor as Actor.Implementation | null;
    if (!actor) return false;
    const cleanPreset = preset.trim();
    const cleanNotes = notes.trim();
    const actionText =
        cleanPreset && cleanNotes ? `${cleanPreset} — ${cleanNotes}` : cleanPreset || cleanNotes;
    if (!actionText) {
        ui.notifications?.warn("Choose a Move/Action or type a custom action first.");
        return false;
    }

    const round = combat.round || 1;
    localSubmitted.set(localKey(combat.id!, round, combatant.id!), {
        actionText,
        ...(cleanPreset ? { preset: cleanPreset } : {}),
    });
    await requestPlanSubmit({
        combatId: combat.id!,
        round,
        combatantId: combatant.id!,
        actorUuid: actor.uuid ?? "",
        name: combatant.name ?? actor.name ?? "Combatant",
        poise: (actor.system as unknown as CharacterModel).poise.value,
        actionText,
        ...(cleanPreset ? { preset: cleanPreset } : {}),
    });
    return true;
}

/** Clear a combatant's locked-in ready state for the current round. */
export async function clearCombatantPlan(
    combat: PaintedLandsCombat,
    combatant: Combatant.Implementation,
): Promise<void> {
    const round = combat.round || 1;
    localSubmitted.delete(localKey(combat.id!, round, combatant.id!));
    await requestPlanClear({
        combatId: combat.id!,
        round,
        combatantId: combatant.id!,
    });
}

export interface ActorCombatPlanContext {
    combat: PaintedLandsCombat;
    combatant: Combatant.Implementation;
    round: number;
    phase: PaintedLandsCombat["phase"];
    isReady: boolean;
    lockedText: string;
    lockedPreset: string;
    revealedText: string;
    revealedPreset: string;
}

/** Look up an actor's active combatant and blind-planning state for rendering on the Character Sheet. */
export function getActorCombatPlanContext(actor: Actor.Implementation): ActorCombatPlanContext | null {
    const combat = (game.combat ?? game.combats?.contents[0] ?? null) as PaintedLandsCombat | null;
    if (!combat || !combat.started) return null;
    const combatant = [...combat.combatants].find((c) => c.actor?.id === actor.id) as
        | Combatant.Implementation
        | undefined;
    if (!combatant?.id) return null;

    const round = combat.round || 1;
    const isReady = readyListOf(combat).some((r) => r.combatantId === combatant.id);
    const own = isReady ? getOwnSubmittedPlanEntry(combat.id!, round, combatant.id) : null;
    const revealed = revealedPlansOf(combat).find((r) => r.combatantId === combatant.id) ?? null;

    return {
        combat,
        combatant,
        round,
        phase: combat.phase,
        isReady,
        lockedText: own?.actionText ?? "",
        lockedPreset: own?.preset ?? "",
        revealedText: revealed?.actionText ?? "",
        revealedPreset: revealed?.preset ?? "",
    };
}

/** Serialize ALL GM-side plan mutations (record, clear, reveal, purge) so concurrent lock-ins and reveals never race. */
let gmPlanQueue: Promise<unknown> = Promise.resolve();
function enqueueGmPlan<T>(fn: () => Promise<T>): Promise<T> {
    const next = gmPlanQueue.then(fn, fn);
    gmPlanQueue = next.catch(() => {});
    return next;
}

/** GM-side handler: store secret plan, update public ready list, and post a public Ready banner to chat. */
export function gmRecordPlan(payload: PlanSubmitPayload): Promise<void> {
    return enqueueGmPlan(async () => {
        if (!game.user?.isGM) return;
        const combat = game.combats?.get(payload.combatId) as PaintedLandsCombat | undefined;
        if (!combat || combat.phase === "between") return;

        const plans = readGmPlans().filter(
            (p) => !(p.combatId === payload.combatId && p.round === payload.round && p.combatantId === payload.combatantId),
        );
        plans.push({ ...payload });
        await writeGmPlans(plans);

        const ready = readyListOf(combat).filter((r) => r.combatantId !== payload.combatantId);
        ready.push({ combatantId: payload.combatantId, name: payload.name, poise: payload.poise });
        await combat.update({ [`flags.${SYSTEM_ID}.readyList`]: ready } as never);

        const html = `
            <div class="pl-card pl-ready-card">
                <header class="pl-card-header">
                    <span class="pl-card-title">${esc(payload.name)} is Ready</span>
                    <span class="pl-badge">Poise ${payload.poise}</span>
                </header>
            </div>
        `;
        await ChatMessage.create({ content: html } as never);
    });
}

/** GM-side handler: remove a combatant's ready state for the current round. */
export function gmClearPlan(payload: PlanClearPayload): Promise<void> {
    return enqueueGmPlan(async () => {
        if (!game.user?.isGM) return;
        const combat = game.combats?.get(payload.combatId);
        if (!combat) return;

        const plans = readGmPlans().filter(
            (p) => !(p.combatId === payload.combatId && p.round === payload.round && p.combatantId === payload.combatantId),
        );
        await writeGmPlans(plans);

        const ready = readyListOf(combat).filter((r) => r.combatantId !== payload.combatantId);
        await combat.update({ [`flags.${SYSTEM_ID}.readyList`]: ready } as never);
    });
}

/** GM-side cleanup when a combat is deleted. */
export function gmPurgeCombatPlans(combatId: string): Promise<void> {
    return enqueueGmPlan(async () => {
        if (!game.user?.isGM) return;
        const remaining = readGmPlans().filter((p) => p.combatId !== combatId);
        await writeGmPlans(remaining);
    });
}

/**
 * GM-side reveal: sort all queued actions by Poise descending, sync initiatives if in Planning Phase,
 * post the round action table, clear the queue, and start the round's turn order (turn 0).
 */
export function gmRevealRound(combat: PaintedLandsCombat): Promise<ChatMessage.Implementation | null> {
    return enqueueGmPlan(async () => {
        if (!game.user?.isGM) return null;
        if (combat.phase === "between") {
            ui.notifications?.warn(`Round ${combat.round} has ended. Open Round ${combat.round + 1} for planning first.`);
            return null;
        }
        const round = combat.round || 1;
        const allPlans = readGmPlans();
        const roundPlans = allPlans
            .filter((p) => p.combatId === combat.id && p.round === round)
            .sort((a, b) => b.poise - a.poise);

        if (!roundPlans.length) {
            ui.notifications?.warn("No actions have been queued for this round yet.");
            return null;
        }

        // If combat hasn't started yet, start it first (snapshots pre-combat Poise, applies armor/shield start rules, enters Round 1 Planning).
        if (!combat.started) {
            await combat.startCombat();
        }

        // Only re-sort turn order while still in Planning Phase (`turn === null`) so mid-round reveals don't reshuffle active turns.
        const inPlanning = combat.turn === null;
        if (inPlanning) {
            await combat.syncPoiseInitiatives();
        }

        const rows = roundPlans
            .map(
                (p) => `
                <tr>
                    <td class="pl-reveal-entity">${esc(p.name)}</td>
                    <td class="pl-reveal-poise">${p.poise}</td>
                    <td class="pl-reveal-action">${esc(p.actionText)}</td>
                </tr>`,
            )
            .join("");

        const html = `
            <div class="pl-card pl-reveal-card">
                <header class="pl-card-header">
                    <span class="pl-card-title">Combat Round ${round} — Actions Revealed</span>
                    <span class="pl-badge">${roundPlans.length} Ready</span>
                </header>
                <div class="pl-card-body">
                    <table class="pl-reveal-table">
                        <thead>
                            <tr>
                                <th>Combatant</th>
                                <th>Poise</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>${rows}</tbody>
                    </table>
                </div>
            </div>
        `;

        const remaining = allPlans.filter((p) => !(p.combatId === combat.id && p.round === round));
        await writeGmPlans(remaining);
        const existingRevealed = inPlanning ? [] : revealedPlansOf(combat);
        const mergedRevealed = [
            ...existingRevealed.filter((r) => !roundPlans.some((p) => p.combatantId === r.combatantId)),
            ...roundPlans.map((p) => ({
                combatantId: p.combatantId,
                actionText: p.actionText,
                ...(p.preset ? { preset: p.preset } : {}),
            })),
        ];
        await combat.update({
            [`flags.${SYSTEM_ID}.readyList`]: [],
            [`flags.${SYSTEM_ID}.revealedPlans`]: mergedRevealed,
        } as never);
        for (const p of roundPlans) localSubmitted.delete(localKey(combat.id!, round, p.combatantId));

        const msg = (await ChatMessage.create({ content: html } as never)) as ChatMessage.Implementation;

        // Begin the round's turn order (turn 0, highest Poise) once actions are revealed.
        if (inPlanning && combat.turns.length > 0) {
            await combat.nextTurn();
        }

        return msg;
    });
}

/* -------------------------------------------- */
/*  Per-Combatant Plan Popup Dialog             */
/* -------------------------------------------- */

interface PlanChoice {
    value: string;
    label: string;
    disabled?: boolean;
}

interface PlanChoiceGroup {
    label: string;
    choices: PlanChoice[];
}

function buildChoiceGroupsForActor(actor: Actor.Implementation, poise: number): PlanChoiceGroup[] {
    const groups: PlanChoiceGroup[] = [];

    for (const grp of getGroupedActorMoves(actor)) {
        const skillLabel = WEAPON_SKILLS[grp.key]?.label ?? grp.key;
        const choices: PlanChoice[] = grp.moves.map((m) => {
            const ms = m.system as unknown as MoveModel;
            const check = checkMovePoiseEligibility(ms, poise);
            const parts: string[] = [];
            if (ms.poiseRequirement > 0) parts.push(`Req ${ms.poiseRequirement}`);
            if (ms.poiseCost !== 0) parts.push(`${ms.poiseCostLabel} Poise`);
            const meta = parts.length ? ` (${parts.join(", ")})` : "";
            return {
                value: m.name ?? "Move",
                label: `${m.name}${meta}`,
                disabled: !check.eligible,
            };
        });
        groups.push({ label: skillLabel, choices });
    }

    const spiritSpells = [...actor.items].filter(
        (i) => i.type === "spell" && (i.system as unknown as SpellModel).school === "spiritwresting",
    );
    if (spiritSpells.length) {
        groups.push({
            label: "Spiritwresting Spells",
            choices: spiritSpells.map((sp) => {
                const ss = sp.system as unknown as SpellModel;
                const status = ss.usedThisRest ? "Used this rest" : ss.charged ? "Charged" : "Uncharged";
                return {
                    value: `Cast ${sp.name}`,
                    label: `${sp.name} (${status})`,
                };
            }),
        });
    }

    groups.push({
        label: "Basic Actions",
        choices: BASIC_ACTIONS.map((ba) => ({ value: ba.name, label: ba.name })),
    });

    return groups;
}

/** Open a focused popup dialog for one combatant to secretly pick and lock in their action for the current round. */
export async function openCombatantPlanDialog(
    combat: PaintedLandsCombat,
    combatant: Combatant.Implementation,
): Promise<void> {
    if (combat.phase === "between") {
        ui.notifications?.warn(`Round ${combat.round} has ended — wait for the GM to open Round ${combat.round + 1} planning.`);
        return;
    }
    const actor = combatant.actor as Actor.Implementation | null;
    if (!actor) return;
    if (!actor.isOwner && !game.user?.isGM) {
        ui.notifications?.warn(`Only ${combatant.name}'s owner or the GM can plan their action.`);
        return;
    }

    const round = combat.round || 1;
    const sys = actor.system as unknown as CharacterModel;
    const poise = sys.poise.value;
    const isReady = readyListOf(combat).some((r) => r.combatantId === combatant.id);
    const groups = buildChoiceGroupsForActor(actor, poise);
    const allChoices = groups.flatMap((g) => g.choices);

    const existing = isReady ? getOwnSubmittedPlan(combat.id!, round, combatant.id!) : "";
    let selectedPreset = "";
    let customText = existing;
    if (existing) {
        const exact = allChoices.find((c) => c.value === existing && !c.disabled);
        if (exact) {
            selectedPreset = exact.value;
            customText = "";
        } else {
            const prefixed = allChoices.find((c) => !c.disabled && existing.startsWith(`${c.value} — `));
            if (prefixed) {
                selectedPreset = prefixed.value;
                customText = existing.slice(prefixed.value.length + 3);
            }
        }
    }

    const optionsHtml = groups
        .map(
            (g) =>
                `<optgroup label="${esc(g.label)}">${g.choices
                    .map(
                        (ch) =>
                            `<option value="${esc(ch.value)}"${ch.disabled ? " disabled" : ""}${
                                ch.value === selectedPreset ? " selected" : ""
                            }>${esc(ch.label)}</option>`,
                    )
                    .join("")}</optgroup>`,
        )
        .join("");

    const content = `
        <div class="pl-dialog pl-plan-dialog" data-combatant-id="${esc(combatant.id!)}">
            <p class="pl-dialog-hint">
                Secretly choose <strong>${esc(combatant.name)}</strong>'s action for the round.
            </p>
            <div class="form-group">
                <label>Action:</label>
                <select name="presetAction">
                    <option value="">— Pick Move / Action —</option>
                    ${optionsHtml}
                </select>
            </div>
            <div class="form-group">
                <label>Notes (or Custom Action):</label>
                <input type="text" name="customAction" value="${esc(customText)}" placeholder="e.g. target, or custom action..." />
            </div>
        </div>
    `;

    const buttons: Record<string, unknown>[] = [
        {
            action: "lockIn",
            label: isReady ? "Update Plan" : "Lock In",
            icon: "fa-solid fa-check",
            class: "pl-btn-use pl-btn-lockin",
            default: true,
            callback: (_ev: Event, button: HTMLButtonElement) => {
                const form = button.form;
                const preset = ((form?.elements.namedItem("presetAction") as HTMLSelectElement | null)?.value ?? "").trim();
                const custom = ((form?.elements.namedItem("customAction") as HTMLInputElement | null)?.value ?? "").trim();
                return { action: "lockIn" as const, preset, custom };
            },
        },
    ];
    if (isReady) {
        buttons.push({
            action: "clear",
            label: "Unready",
            icon: "fa-solid fa-xmark",
            callback: () => ({ action: "clear" as const }),
        });
    }
    buttons.push({ action: "cancel", label: "Cancel" });

    const result = (await foundry.applications.api.DialogV2.wait({
        id: `painted-lands-plan-${combatant.id}`,
        classes: [SYSTEM_ID],
        position: { width: 480 },
        window: { title: `Plan Round ${round} — ${combatant.name}` },
        content,
        buttons,
        rejectClose: false,
    } as never)) as unknown as { action: "lockIn"; preset: string; custom: string } | { action: "clear" } | string | null;

    if (!result || typeof result === "string") return;

    if (result.action === "clear") {
        await clearCombatantPlan(combat, combatant);
        return;
    }

    await submitCombatantPlan(combat, combatant, result.preset, result.custom);
}
