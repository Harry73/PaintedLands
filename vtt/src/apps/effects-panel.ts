/**
 * Top-right status/effect icon strip for the controlled token (or user's character), matching Barbs / PF2e.
 * Hover for human-readable tooltip, left-click to edit, right-click to remove.
 */
import { SYSTEM_ID } from "../config.ts";
import { esc } from "../chat/html.ts";
import type { PaintedLandsEffectModel } from "../data/effect.ts";
import { requestDeleteEffect } from "../socket.ts";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

type ActionHandler = (this: EffectsPanel, event: PointerEvent, target: HTMLElement) => void | Promise<void>;

function durationBadge(effect: ActiveEffect.Implementation): string {
    const d = effect.duration as unknown as { units?: string; remaining?: number };
    if (!Number.isFinite(d?.remaining ?? Infinity)) return "";
    if (d.units === "rounds") return `${Math.max(0, d.remaining!)}r`;
    if (d.units === "turns") return `${Math.max(0, d.remaining!)}t`;
    return "";
}

export class EffectsPanel extends HandlebarsApplicationMixin(ApplicationV2) {
    static override DEFAULT_OPTIONS = {
        id: "painted-lands-effects-panel",
        tag: "aside",
        classes: [SYSTEM_ID],
        window: { frame: false, positioned: false },
        actions: {
            effect: { handler: EffectsPanel.#onEffectClick as ActionHandler, buttons: [0, 2] },
        },
    };

    static override PARTS = {
        main: { template: `systems/${SYSTEM_ID}/templates/apps/effects-panel.hbs`, root: true },
    };

    refresh = foundry.utils.debounce(() => void this.render(), 100);

    get actor(): Actor.Implementation | null {
        return (
            (canvas?.tokens?.controlled[0]?.actor as Actor.Implementation | undefined) ??
            (game.user?.character as Actor.Implementation | null) ??
            null
        );
    }

    protected override async _prepareContext(options: never): Promise<never> {
        const context = (await super._prepareContext(options)) as unknown as Record<string, unknown>;
        const actor = this.actor;
        const effects = [];

        for (const effect of actor?.allApplicableEffects() ?? []) {
            if (!effect.active) continue;
            const parent = effect.parent as Item.Implementation | null;
            if (parent?.documentName === "Item" && parent.type === "equipment") continue;

            const sys = effect.system as unknown as PaintedLandsEffectModel;
            const remaining = (effect.duration as { label?: string })?.label;
            const tooltip = [
                `<h4>${esc(effect.name)}</h4>`,
                sys.category ? `<p><em>${esc(sys.category.capitalize())}</em></p>` : "",
                remaining && Number.isFinite((effect.duration as { remaining?: number }).remaining ?? Infinity)
                    ? `<p>Remaining: ${esc(remaining)}</p>`
                    : "",
                sys.bleedFormula ? `<p>Bleed: <strong>${esc(sys.bleedFormula)}</strong> at start of turn.</p>` : "",
                sys.summary ? `<p>${esc(sys.summary)}</p>` : "",
                sys.consumeOnAttack ? `<p><em>Automatically applied &amp; removed on next attack.</em></p>` : "",
                effect.description ?? "",
                effect.isOwner && effect.parent === actor ? `<p class="hint">Left-click to edit, right-click to remove.</p>` : "",
            ].join("");

            effects.push({
                uuid: effect.uuid,
                name: effect.name,
                img: effect.img,
                badge: sys.badge || sys.bleedFormula || durationBadge(effect as ActiveEffect.Implementation),
                category: sys.category || "other",
                tooltip,
            });
        }

        const order: Record<string, number> = { buff: 0, condition: 1, other: 2 };
        effects.sort((a, b) => order[a.category] - order[b.category]);
        return { ...context, effects } as never;
    }

    protected override async _onRender(context: never, options: never): Promise<void> {
        await super._onRender(context, options);
        const column = document.getElementById("ui-right-column-1");
        if (column && this.element.parentElement !== column) column.prepend(this.element);
    }

    static async #onEffectClick(this: EffectsPanel, event: PointerEvent, target: HTMLElement): Promise<void> {
        const effect = fromUuidSync(target.dataset.uuid ?? "") as ActiveEffect.Implementation | null;
        if (!effect?.isOwner) return;
        if (event.button === 2) {
            if (effect.parent !== this.actor) {
                ui.notifications?.info(`${effect.name} comes from ${effect.parent?.name}. Unequip it to remove.`);
                return;
            }
            await requestDeleteEffect(effect);
        } else {
            void effect.sheet?.render(true);
        }
    }

    registerHooks(): void {
        const refresh = () => this.refresh();
        for (const hook of [
            "controlToken",
            "updateUser",
            "updateCombat",
            "deleteCombat",
            "updateActor",
            "updateToken",
        ]) {
            Hooks.on(hook as never, refresh as never);
        }
        for (const event of ["create", "update", "delete"]) {
            Hooks.on(`${event}ActiveEffect` as never, refresh as never);
            Hooks.on(`${event}Item` as never, refresh as never);
        }
    }
}
