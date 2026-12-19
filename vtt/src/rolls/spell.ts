/**
 * Casting Earthcalling rituals and Spiritwresting combat spells, plus capturing spirits to charge Spiritwrests.
 */
import { MAGIC_SKILLS, SYSTEM_ID, type MagicSkillKey } from "../config.ts";
import { esc, extractDice, renderDiceChips } from "../chat/html.ts";
import type { UndoRecord } from "../chat/undo.ts";
import type { SpellModel } from "../data/item.ts";
import type { SpellBuffPayload } from "../effects/apply.ts";

export interface SpellCardFlags {
    actorUuid: string;
    spellName: string;
    damage?: number;
    healHealth?: number;
    healPoise?: number;
    buff?: Omit<SpellBuffPayload, "sourceName" | "requesterId">;
}

/** Prompt the player to capture a spirit into a Spiritwresting spell. */
export async function chargeSpiritwrest(actor: Actor.Implementation, item: Item.Implementation): Promise<void> {
    const spell = item.system as unknown as SpellModel;
    const req = spell.spiritualRequirement ? `<p class="pl-dialog-hint">Requires: <strong>${esc(spell.spiritualRequirement)}</strong></p>` : "";
    const spirit = await foundry.applications.api.DialogV2.wait({
        window: { title: `Charge ${item.name}` },
        content: `
            <div class="pl-dialog">
                ${req}
                <div class="form-group">
                    <label>Captured Spirit</label>
                    <input type="text" name="spirit" value="${esc(spell.capturedSpirit)}" placeholder="e.g. Vengeful Bandit" />
                </div>
            </div>
        `,
        buttons: [
            {
                action: "charge",
                label: "Charge Spell",
                icon: "fa-solid fa-ghost",
                default: true,
                callback: (_ev: Event, button: HTMLButtonElement) =>
                    (button.form?.elements.namedItem("spirit") as HTMLInputElement | null)?.value.trim() || "Captured Spirit",
            },
            { action: "cancel", label: "Cancel" },
        ],
        rejectClose: false,
    } as never);
    if (!spirit || spirit === "cancel") return;
    await item.update({ "system.charged": true, "system.capturedSpirit": String(spirit) } as never);
    ui.notifications?.info(`${actor.name} charged ${item.name} with "${spirit}".`);
}

/** Cast an Earthcalling or Spiritwresting spell and post a chat card. */
export async function castSpell(actor: Actor.Implementation, item: Item.Implementation): Promise<ChatMessage.Implementation | null> {
    const spell = item.system as unknown as SpellModel;
    const schoolMeta = MAGIC_SKILLS[spell.school as MagicSkillKey];

    let chosenOption = "";
    if (spell.school === "spiritwresting") {
        const blockedReasons: string[] = [];
        if (!spell.charged) blockedReasons.push("No captured spirit is charged in this Spiritwrest.");
        if (spell.usedThisRest) blockedReasons.push("Already cast once since last rest.");

        if (blockedReasons.length && !game.user?.isGM) {
            ui.notifications?.warn(`Cannot cast ${item.name}: ${blockedReasons.join(" ")}`);
            return null;
        }

        const optionInputs = spell.options.length
            ? `<div class="form-group">
                   <label>Effect Option</label>
                   <select name="option">
                       ${spell.options.map((o, idx) => `<option value="${idx}">${esc(o)}</option>`).join("")}
                   </select>
               </div>`
            : "";

        const result = await foundry.applications.api.DialogV2.wait({
            window: { title: `Cast ${item.name}` },
            content: `
                <div class="pl-dialog">
                    ${blockedReasons.length ? `<div class="pl-dialog-warn"><i class="fa-solid fa-triangle-exclamation"></i> ${blockedReasons.map(esc).join(" ")}</div>` : ""}
                    ${spell.capturedSpirit ? `<p class="pl-dialog-hint">Expending spirit: <strong>${esc(spell.capturedSpirit)}</strong></p>` : ""}
                    ${optionInputs}
                </div>
            `,
            buttons: [
                {
                    action: "cast",
                    label: blockedReasons.length ? "GM Override Cast" : "Cast",
                    icon: "fa-solid fa-sparkles",
                    default: !blockedReasons.length,
                    callback: (_ev: Event, button: HTMLButtonElement) => {
                        const raw = (button.form?.elements.namedItem("option") as HTMLSelectElement | null)?.value;
                        const idx = raw !== undefined ? Number.parseInt(raw, 10) : -1;
                        return idx >= 0 ? spell.options[idx] ?? "" : "";
                    },
                },
                { action: "cancel", label: "Cancel", default: Boolean(blockedReasons.length) },
            ],
            rejectClose: false,
        } as never);
        if (result === null || result === undefined || result === "cancel") return null;
        chosenOption = String(result);
    }

    const rolls: Roll[] = [];
    let damage: number | undefined;
    let healHealth: number | undefined;
    let healPoise: number | undefined;
    let buff: SpellCardFlags["buff"];
    const rollBoxes: string[] = [];

    // Auto-roll dice or parse timed buff options (e.g. Spiritbolt damage, Enrich the Soul +1D/+1 hit, +2 AC, or 2d10 recovery)
    if (chosenOption) {
        const dmgMatch = chosenOption.match(/(\d+d\d+)\s+damage/i);
        if (dmgMatch) {
            const r = await new Roll(dmgMatch[1]).evaluate();
            rolls.push(r);
            damage = r.total ?? 0;
            rollBoxes.push(`
                <div class="pl-roll-box pl-roll-damage">
                    <div class="pl-roll-summary" data-card-action="toggleDice">
                        <span class="pl-roll-label">Spell Damage</span>
                        <span class="pl-roll-total">${damage}</span>
                        <span class="pl-roll-sub">${esc(dmgMatch[1])}</span>
                    </div>
                    <div class="pl-dice-detail pl-collapsed">${renderDiceChips(extractDice(r))}</div>
                </div>
            `);
        }
        const healHpMatch = chosenOption.match(/(\d+d\d+)\s+health/i);
        if (healHpMatch) {
            const r = await new Roll(healHpMatch[1]).evaluate();
            rolls.push(r);
            healHealth = r.total ?? 0;
            rollBoxes.push(`
                <div class="pl-roll-box">
                    <div class="pl-roll-summary" data-card-action="toggleDice">
                        <span class="pl-roll-label">Recover Health</span>
                        <span class="pl-roll-total">+${healHealth}</span>
                        <span class="pl-roll-sub">${esc(healHpMatch[1])}</span>
                    </div>
                    <div class="pl-dice-detail pl-collapsed">${renderDiceChips(extractDice(r))}</div>
                </div>
            `);
        }
        const healPoiseMatch = chosenOption.match(/(\d+d\d+)\s+poise/i);
        if (healPoiseMatch) {
            const r = await new Roll(healPoiseMatch[1]).evaluate();
            rolls.push(r);
            healPoise = r.total ?? 0;
            rollBoxes.push(`
                <div class="pl-roll-box">
                    <div class="pl-roll-summary" data-card-action="toggleDice">
                        <span class="pl-roll-label">Recover Poise</span>
                        <span class="pl-roll-total">+${healPoise}</span>
                        <span class="pl-roll-sub">${esc(healPoiseMatch[1])}</span>
                    </div>
                    <div class="pl-dice-detail pl-collapsed">${renderDiceChips(extractDice(r))}</div>
                </div>
            `);
        }

        // Timed buff options: e.g. "A target ally gains +1D and +1 to hit for 3 rounds" or "gains +2 AC for 3 rounds"
        const roundsMatch = chosenOption.match(/for\s+(\d+)\s+rounds?/i);
        if (roundsMatch) {
            const rounds = Number.parseInt(roundsMatch[1], 10);
            const diceM = chosenOption.match(/([+-]\d+)D\b/i);
            const hitM = chosenOption.match(/([+-]\d+)\s+to hit/i);
            const acM = chosenOption.match(/([+-]\d+)\s+AC\b/i);
            const damageDice = diceM ? Number.parseInt(diceM[1], 10) : 0;
            const attackMod = hitM ? Number.parseInt(hitM[1], 10) : 0;
            const acMod = acM ? Number.parseInt(acM[1], 10) : 0;
            if (damageDice || attackMod || acMod) {
                const badgeParts: string[] = [];
                if (damageDice) badgeParts.push(`${damageDice > 0 ? "+" : "−"}${Math.abs(damageDice)}D`);
                if (attackMod) badgeParts.push(`${attackMod > 0 ? "+" : "−"}${Math.abs(attackMod)}`);
                if (acMod) badgeParts.push(`${acMod > 0 ? "+" : "−"}${Math.abs(acMod)} AC`);
                buff = {
                    ...(damageDice ? { damageDice } : {}),
                    ...(attackMod ? { attackMod } : {}),
                    ...(acMod ? { acMod } : {}),
                    rounds,
                    badge: badgeParts.join("/"),
                    summary: chosenOption,
                };
            }
        }
    }

    const undo: UndoRecord = {};
    if (spell.school === "spiritwresting") {
        undo.itemUpdates = [
            {
                itemUuid: item.uuid!,
                previous: {
                    "system.charged": spell.charged,
                    "system.capturedSpirit": spell.capturedSpirit,
                    "system.usedThisRest": spell.usedThisRest,
                },
            },
        ];
        await item.update({
            "system.charged": false,
            "system.capturedSpirit": "",
            "system.usedThisRest": true,
        } as never);
    }

    const metaLines: string[] = [];
    if (spell.castTime) metaLines.push(`<strong>Cast Time:</strong> ${esc(spell.castTime)}`);
    if (spell.materialRequirements) metaLines.push(`<strong>Materials:</strong> ${esc(spell.materialRequirements)}`);
    if (spell.locationRequirements) metaLines.push(`<strong>Location:</strong> ${esc(spell.locationRequirements)}`);
    if (spell.spiritualRequirement) metaLines.push(`<strong>Spirit:</strong> ${esc(spell.spiritualRequirement)}`);

    const canApply = Boolean(damage || healHealth || healPoise || buff);
    const spellCard: SpellCardFlags = {
        actorUuid: actor.uuid!,
        spellName: item.name ?? "Spell",
        damage,
        healHealth,
        healPoise,
        ...(buff ? { buff } : {}),
    };

    const html = `
        <div class="pl-card pl-spell-card">
            <header class="pl-card-header">
                <div class="pl-card-heading">
                    <span class="pl-card-title">${esc(item.name)}</span>
                    <span class="pl-card-subtitle">${esc(schoolMeta?.label ?? spell.school)}</span>
                </div>
            </header>
            <div class="pl-card-body">
                ${metaLines.length ? `<div class="pl-spell-meta">${metaLines.map((l) => `<div>${l}</div>`).join("")}</div>` : ""}
                ${chosenOption ? `<p class="pl-chosen-option"><strong>Effect:</strong> ${esc(chosenOption)}</p>` : ""}
                ${rollBoxes.join("")}
                ${!chosenOption && spell.options.length ? `<ul class="pl-notes-list">${spell.options.map((o) => `<li>${esc(o)}</li>`).join("")}</ul>` : ""}
            </div>
            <footer class="pl-card-footer">
                ${
                    canApply
                        ? `<button type="button" class="pl-btn pl-btn-primary" data-card-action="applySpell">
                               <i class="fa-solid fa-sparkles"></i> Apply to Targets
                           </button>`
                        : `<span class="pl-footer-spacer"></span>`
                }
                ${
                    undo.itemUpdates?.length
                        ? `<button type="button" class="pl-btn pl-btn-undo" data-card-action="undo" title="Undo cast"><i class="fa-solid fa-rotate-left"></i></button>`
                        : ""
                }
            </footer>
        </div>
    `;

    return (await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ actor: actor as never }),
        content: html,
        rolls,
        flags: {
            [SYSTEM_ID]: {
                spellCard,
                ...(undo.itemUpdates?.length ? { undo } : {}),
            },
        },
    } as never)) as ChatMessage.Implementation;
}
