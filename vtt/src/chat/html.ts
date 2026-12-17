/**
 * HTML escaping and dice-display helpers for chat cards.
 * User-typed strings stay plain text in flags and are escaped here when interpolated into HTML.
 */

export function esc(text: string | number | null | undefined): string {
    return foundry.utils.escapeHTML(String(text ?? ""));
}

export interface DieDisplay {
    value: number;
    faces: number;
    active: boolean;
    discarded: boolean;
}

/** Extract individual die results (including dropped advantage/disadvantage dice) from an evaluated Foundry Roll. */
export function extractDice(roll: Roll): DieDisplay[] {
    const out: DieDisplay[] = [];
    for (const term of roll.terms as unknown as Array<{ faces?: number; results?: Array<{ result: number; active?: boolean; discarded?: boolean }> }>) {
        if (!term?.results || !term.faces) continue;
        for (const r of term.results) {
            out.push({
                value: r.result,
                faces: term.faces,
                active: r.active !== false && !r.discarded,
                discarded: Boolean(r.discarded) || r.active === false,
            });
        }
    }
    return out;
}

/** Render dice as small inline pip chips (dropped dice dimmed + struck through). */
export function renderDiceChips(dice: readonly DieDisplay[]): string {
    return dice
        .map((d) => {
            const cls = d.discarded ? "pl-die pl-die-dropped" : "pl-die";
            return `<span class="${cls}" title="d${d.faces}">${d.value}</span>`;
        })
        .join("");
}

export function signed(n: number): string {
    return n >= 0 ? `+${n}` : `${n}`;
}
