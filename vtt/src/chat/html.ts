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

/**
 * Render 2-space-indented rulebook lines (e.g. "Attack", "  Damage: 1d4", "    On Attack Roll of 12 - Deal 2x damage")
 * as properly nested HTML `<ul><li>` markup with HTML escaping.
 */
export function renderNestedListHtml(lines: readonly string[], className = "pl-effect-bullets"): string {
    const cleaned = lines
        .map((raw) => {
            const m = raw.match(/^(\s*)(?:\*\s*)?(.*)$/);
            const spaces = m ? m[1].length : 0;
            const text = (m ? m[2] : raw).trim();
            return { depth: Math.floor(spaces / 2), text };
        })
        .filter((item) => item.text.length > 0);

    if (!cleaned.length) return "";

    let out = `<ul class="${esc(className)}">`;
    let depth = 0;
    for (let i = 0; i < cleaned.length; i++) {
        const { depth: nextDepth, text } = cleaned[i];
        if (i === 0) {
            for (let d = 0; d < nextDepth; d++) out += "<li><ul>";
            out += `<li>${esc(text)}`;
            depth = nextDepth;
        } else if (nextDepth === depth) {
            out += `</li><li>${esc(text)}`;
        } else if (nextDepth > depth) {
            for (let d = depth; d < nextDepth; d++) out += "<ul>";
            out += `<li>${esc(text)}`;
            depth = nextDepth;
        } else {
            for (let d = nextDepth; d < depth; d++) out += "</li></ul>";
            out += `</li><li>${esc(text)}`;
            depth = nextDepth;
        }
    }
    for (let d = 0; d <= depth; d++) out += "</li></ul>";
    return out;
}
