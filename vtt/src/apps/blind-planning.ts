/**
 * Blind Round Planning window — modernizes Roll20's `!pl combat` / `!pl execute` workflow for Foundry v14.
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

/** Local-client memory keyed by `${combatId}:${round}:${combatantId}` so players see their own locked-in text for the current round only. */
const localSubmitted = new Map<string, string>();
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

function readyListOf(combat: Combat): ReadyEntry[] {
    const flags = (combat.flags as Record<string, Record<string, unknown>>)?.[SYSTEM_ID];
    const list = flags?.readyList;
    return Array.isArray(list) ? (list as ReadyEntry[]) : [];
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
        await combat.update({ [`flags.${SYSTEM_ID}.readyList`]: [] } as never);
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
            openNextRound: BlindPlanningApp.#onOpenNextRound as ActionHandler,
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

                const ownPlan = ready
                    ? (gmPlans.get(c.id!)?.actionText ?? localSubmitted.get(localKey(combat.id!, round, c.id!)) ?? "")
                    : "";
                const matchesPreset = Boolean(ownPlan && choices.some((ch) => ch.value === ownPlan));

                return {
                    combatantId: c.id!,
                    actorUuid: actor?.uuid ?? "",
                    name: c.name ?? actor?.name ?? "Combatant",
                    poise,
                    ready,
                    isOwner,
                    choices,
                    selectedPreset: matchesPreset ? ownPlan : "",
                    customText: matchesPreset ? "" : ownPlan,
                };
            })
            .sort((a, b) => b.poise - a.poise);

        const isBetween = combat.phase === "between";
        const isPlanning = combat.phase === "planning" || combat.phase === "idle";
        const midRound = combat.phase === "turns";

        return {
            ...context,
            hasCombat: true,
            combatId: combat.id,
            round,
            nextRound: round + 1,
            started: combat.started,
            isBetween,
            isPlanning,
            midRound,
            isGM: Boolean(game.user?.isGM),
            readyCount: readyMap.size,
            totalCount: rows.length,
            rows,
        } as never;
    }

    protected override async _onRender(context: never, options: never): Promise<void> {
        await super._onRender(context, options);
        // Picking a preset from the dropdown clears customAction so the dropdown choice isn't silently overridden by old custom text.
        for (const select of this.element.querySelectorAll<HTMLSelectElement>('select[name="presetAction"]')) {
            select.addEventListener("change", () => {
                if (!select.value) return;
                const custom = select.closest(".pl-planning-row")?.querySelector<HTMLInputElement>('input[name="customAction"]');
                if (custom) custom.value = "";
            });
        }
    }

    static async #onLockIn(this: BlindPlanningApp, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const combat = activeCombat();
        if (!combat) return;
        if (combat.phase === "between") {
            ui.notifications?.warn(`Round ${combat.round} has ended — wait for the GM to open Round ${combat.round + 1} planning.`);
            return;
        }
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

        const round = combat.round || 1;
        const sys = actor.system as unknown as CharacterModel;
        localSubmitted.set(localKey(combat.id!, round, combatantId), actionText);
        await requestPlanSubmit({
            combatId: combat.id!,
            round,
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
        const round = combat.round || 1;
        localSubmitted.delete(localKey(combat.id!, round, combatantId));
        await requestPlanClear({
            combatId: combat.id!,
            round,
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
        if (combat.phase === "turns") {
            ui.notifications?.warn("Turn order is fixed for the round once turns have begun.");
            return;
        }
        await combat.syncPoiseInitiatives();
        this.refresh();
    }

    static async #onOpenNextRound(this: BlindPlanningApp): Promise<void> {
        const combat = activeCombat();
        if (!combat || !game.user?.isGM) return;
        await combat.nextRound();
        this.refresh();
    }

    registerHooks(): void {
        const refresh = () => this.refresh();
        for (const hook of ["updateCombat", "deleteCombat", "createCombatant", "updateCombatant", "deleteCombatant"]) {
            Hooks.on(hook as never, refresh as never);
        }
        // Only refresh on actor updates that actually touch Poise of a combatant in the active combat,
        // avoiding wiping half-typed drafts when unrelated actors change.
        Hooks.on("updateActor" as never, ((actor: Actor.Implementation, changed: Record<string, unknown>) => {
            const combat = activeCombat();
            if (!combat || !this.rendered) return;
            if (!combat.combatants.some((c) => c.actor?.id === actor.id)) return;
            if (foundry.utils.hasProperty(changed, "system.poise")) this.refresh();
        }) as never);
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
