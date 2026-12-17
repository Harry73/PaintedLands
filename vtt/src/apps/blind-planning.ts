/**
 * Blind Round Planning window — modernizes Roll20's `!pl combat` / `!pl execute` workflow for Foundry v14.
 *
 * Privacy model:
 * - Publicly, `combat.flags["painted-lands"].readyList` holds only `{ combatantId, name, poise }[]` so everyone
 *   sees who is Ready and at what Poise, without seeing anyone's chosen action.
 * - Secret actions are relayed to the active GM via socket and stored in a GM-only `user`-scoped setting
 *   (`secretPlans`), which Foundry never broadcasts to other clients. Each player also keeps their own local draft
 *   in memory so they can see/revise what they locked in.
 * - When the GM clicks "Reveal Round", all queued actions are sorted by Poise descending, initiatives are synced,
 *   a Poise-sorted Combat Round table is posted to chat, and the round queue is cleared.
 */
import { BASIC_ACTIONS, SYSTEM_ID } from "../config.ts";
import { esc } from "../chat/html.ts";
import type { CharacterModel } from "../data/actor.ts";
import type { MoveModel, SpellModel } from "../data/item.ts";
import type { PaintedLandsCombat } from "../documents/combat.ts";
import { requestPlanClear, requestPlanSubmit, type PlanClearPayload, type PlanSubmitPayload } from "../socket.ts";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

const SETTING_KEY = "secretPlans";

export interface ReadyEntry {
    combatantId: string;
    name: string;
    poise: number;
}

interface StoredSecretPlan {
    combatId: string;
    round: number;
    combatantId: string;
    actorUuid: string;
    name: string;
    poise: number;
    actionText: string;
    moveId?: string;
}

/** Local-client memory of what this user submitted per combatantId, so players see their own locked-in text. */
const localSubmitted = new Map<string, string>();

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

function readyListOf(combat: Combat): ReadyEntry[] {
    const flags = (combat.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
    const list = flags?.readyList;
    return Array.isArray(list) ? (list as ReadyEntry[]) : [];
}

/** Serialize GM-side plan mutations so simultaneous player Lock-Ins never race on readyList/secretPlans. */
let gmPlanQueue: Promise<void> = Promise.resolve();
function enqueueGmPlan(fn: () => Promise<void>): Promise<void> {
    const next = gmPlanQueue.then(fn, fn);
    gmPlanQueue = next.catch(() => {});
    return next;
}

/** GM-side handler: store secret plan, update public ready list, and post a public Ready banner to chat. */
export function gmRecordPlan(payload: PlanSubmitPayload): Promise<void> {
    return enqueueGmPlan(async () => {
        if (!game.user?.isGM) return;
        const combat = game.combats?.get(payload.combatId);
        if (!combat) return;

        const plans = readGmPlans().filter(
            (p) => !(p.combatId === payload.combatId && p.round === payload.round && p.combatantId === payload.combatantId),
        );
        plans.push({ ...payload });
        await writeGmPlans(plans);

        const ready = readyListOf(combat).filter((r) => r.combatantId !== payload.combatantId);
        ready.push({ combatantId: payload.combatantId, name: payload.name, poise: payload.poise });
        await combat.update({ [`flags.${SYSTEM_ID}.readyList`]: ready } as never);

        // Public Ready banner (without leaking the action), matching Roll20's "<Entity> is Ready | Poise: <N>".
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
export async function gmPurgeCombatPlans(combatId: string): Promise<void> {
    if (!game.user?.isGM) return;
    const remaining = readGmPlans().filter((p) => p.combatId !== combatId);
    await writeGmPlans(remaining);
}

/** GM-side reveal: sort all queued actions by Poise descending, sync initiatives, post round table, and clear queue. */
export async function gmRevealRound(combat: PaintedLandsCombat): Promise<ChatMessage.Implementation | null> {
    if (!game.user?.isGM) return null;
    const round = combat.round || 1;
    const allPlans = readGmPlans();
    const roundPlans = allPlans
        .filter((p) => p.combatId === combat.id && p.round === round)
        .sort((a, b) => b.poise - a.poise);

    if (!roundPlans.length) {
        ui.notifications?.warn("No actions have been queued for this round yet.");
        return null;
    }

    // Sync initiatives to each combatant's queued Poise (highest goes first).
    const initUpdates = roundPlans
        .filter((p) => combat.combatants.has(p.combatantId))
        .map((p) => ({ _id: p.combatantId, initiative: p.poise }));
    if (initUpdates.length) {
        await combat.updateEmbeddedDocuments("Combatant", initUpdates as never);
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

    // Clear this round's secret plans and public ready list.
    const remaining = allPlans.filter((p) => !(p.combatId === combat.id && p.round === round));
    await writeGmPlans(remaining);
    await combat.update({ [`flags.${SYSTEM_ID}.readyList`]: [] } as never);
    for (const p of roundPlans) localSubmitted.delete(p.combatantId);

    return (await ChatMessage.create({ content: html } as never)) as ChatMessage.Implementation;
}

/* -------------------------------------------- */
/*  ApplicationV2 Window                        */
/* -------------------------------------------- */

type ActionHandler = (this: BlindPlanningApp, event: PointerEvent, target: HTMLElement) => void | Promise<void>;

function activeCombat(): PaintedLandsCombat | null {
    return (game.combat ?? game.combats?.contents[0] ?? null) as PaintedLandsCombat | null;
}

export class BlindPlanningApp extends HandlebarsApplicationMixin(ApplicationV2) {
    static override DEFAULT_OPTIONS = {
        id: "painted-lands-blind-planning",
        classes: [SYSTEM_ID, "blind-planning"],
        position: { width: 620, height: 520 },
        window: { title: "Blind Round Planning", resizable: true },
        actions: {
            lockIn: BlindPlanningApp.#onLockIn as ActionHandler,
            clearPlan: BlindPlanningApp.#onClearPlan as ActionHandler,
            revealRound: BlindPlanningApp.#onRevealRound as ActionHandler,
            syncPoise: BlindPlanningApp.#onSyncPoise as ActionHandler,
        },
    };

    static override PARTS = {
        main: { template: `systems/${SYSTEM_ID}/templates/apps/blind-planning.hbs`, scrollable: [""] },
    };

    refresh = foundry.utils.debounce(() => {
        if (this.rendered) void this.render();
    }, 100);

    protected override async _prepareContext(options: never): Promise<never> {
        const context = (await super._prepareContext(options)) as unknown as Record<string, unknown>;
        const combat = activeCombat();
        if (!combat) {
            return { ...context, hasCombat: false, isGM: Boolean(game.user?.isGM) } as never;
        }

        const round = combat.round || 1;
        const readyMap = new Map(readyListOf(combat).map((r) => [r.combatantId, r]));
        const gmPlans = new Map(
            readGmPlans()
                .filter((p) => p.combatId === combat.id && p.round === round)
                .map((p) => [p.combatantId, p]),
        );

        const rows = [...combat.combatants]
            .map((c) => {
                const actor = c.actor as Actor.Implementation | null;
                const sys = actor?.system as unknown as CharacterModel | undefined;
                const poise = sys?.poise.value ?? 0;
                const isOwner = Boolean(actor?.isOwner || game.user?.isGM);
                const ready = readyMap.has(c.id!);

                const choices: { value: string; label: string }[] = [];
                if (isOwner && actor) {
                    const moves = [...actor.items]
                        .filter((i) => i.type === "move")
                        .sort((a, b) => (a.system as unknown as MoveModel).order - (b.system as unknown as MoveModel).order);
                    for (const m of moves) {
                        const ms = m.system as unknown as MoveModel;
                        const reqNote = ms.poiseRequirement > poise ? ` [needs ${ms.poiseRequirement}]` : "";
                        choices.push({
                            value: m.name ?? "Move",
                            label: `${m.name} (${ms.poiseCostLabel} Poise)${reqNote}`,
                        });
                    }
                    const spells = [...actor.items].filter((i) => i.type === "spell");
                    for (const sp of spells) {
                        const ss = sp.system as unknown as SpellModel;
                        if (ss.school === "spiritwresting") {
                            choices.push({
                                value: `Cast ${sp.name}`,
                                label: `Spell: ${sp.name}${ss.charged ? " (Charged)" : " (Uncharged)"}`,
                            });
                        }
                    }
                    for (const ba of BASIC_ACTIONS) {
                        choices.push({ value: ba.name, label: `Action: ${ba.name}` });
                    }
                }

                const ownPlan = gmPlans.get(c.id!)?.actionText ?? localSubmitted.get(c.id!) ?? "";

                return {
                    combatantId: c.id!,
                    actorUuid: actor?.uuid ?? "",
                    name: c.name ?? actor?.name ?? "Combatant",
                    poise,
                    ready,
                    isOwner,
                    choices,
                    ownPlan,
                };
            })
            .sort((a, b) => b.poise - a.poise);

        return {
            ...context,
            hasCombat: true,
            combatId: combat.id,
            round,
            started: combat.started,
            isGM: Boolean(game.user?.isGM),
            readyCount: readyMap.size,
            totalCount: rows.length,
            rows,
        } as never;
    }

    static async #onLockIn(this: BlindPlanningApp, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const combat = activeCombat();
        if (!combat) return;
        const row = target.closest<HTMLElement>("[data-combatant-id]");
        const combatantId = row?.dataset.combatantId;
        if (!combatantId) return;
        const combatant = combat.combatants.get(combatantId);
        const actor = combatant?.actor as Actor.Implementation | null;
        if (!combatant || !actor) return;

        const select = row.querySelector<HTMLSelectElement>('select[name="presetAction"]');
        const custom = row.querySelector<HTMLInputElement>('input[name="customAction"]');
        const actionText = (custom?.value.trim() || select?.value.trim() || "").trim();
        if (!actionText) {
            ui.notifications?.warn("Choose a Move/Action or type a custom action first.");
            return;
        }

        const sys = actor.system as unknown as CharacterModel;
        localSubmitted.set(combatantId, actionText);
        await requestPlanSubmit({
            combatId: combat.id!,
            round: combat.round || 1,
            combatantId,
            actorUuid: actor.uuid ?? "",
            name: combatant.name ?? actor.name ?? "Combatant",
            poise: sys.poise.value,
            actionText,
        });
        this.refresh();
    }

    static async #onClearPlan(this: BlindPlanningApp, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const combat = activeCombat();
        if (!combat) return;
        const combatantId = target.closest<HTMLElement>("[data-combatant-id]")?.dataset.combatantId;
        if (!combatantId) return;
        localSubmitted.delete(combatantId);
        await requestPlanClear({
            combatId: combat.id!,
            round: combat.round || 1,
            combatantId,
        });
        this.refresh();
    }

    static async #onRevealRound(this: BlindPlanningApp): Promise<void> {
        const combat = activeCombat();
        if (!combat) return;
        await gmRevealRound(combat);
        this.refresh();
    }

    static async #onSyncPoise(this: BlindPlanningApp): Promise<void> {
        const combat = activeCombat();
        if (!combat) return;
        await combat.syncPoiseInitiatives();
        this.refresh();
    }

    registerHooks(): void {
        const refresh = () => this.refresh();
        for (const hook of [
            "updateCombat",
            "deleteCombat",
            "createCombatant",
            "updateCombatant",
            "deleteCombatant",
            "updateActor",
        ]) {
            Hooks.on(hook as never, refresh as never);
        }
    }
}

let singleton: BlindPlanningApp | null = null;

export function getBlindPlanningApp(): BlindPlanningApp {
    if (!singleton) {
        singleton = new BlindPlanningApp();
        singleton.registerHooks();
    }
    return singleton;
}

export function openBlindPlanning(): void {
    void getBlindPlanningApp().render({ force: true });
}
