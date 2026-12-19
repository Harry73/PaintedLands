/**
 * Parse the semi-structured move definitions from `rulebook/*_moveset.json` into typed automation fields while
 * preserving every unparsed line as a readable note so nothing from the rulebook is ever dropped.
 */

export interface CritRule {
    rolls: number[];
    multiplier?: number;
    instantKill?: boolean;
    bonusDamage?: string;
    poiseGain?: number;
    poiseDamage?: number;
    stun?: boolean;
    heal?: string;
    text: string;
}

export interface D6RollRule {
    stunOn: number[];
    poiseLossTimes5: boolean;
    lines: string[];
}

export interface NextAttackEffectSpec {
    /** Who receives the one-shot ActiveEffect ("self" on move execution, "target" on hit Apply). */
    target: "self" | "target";
    /** Change to damage dice count on the bearer's next attack (e.g. +1 for +1D, -1 for -1D). */
    damageDice?: number;
    /** Extra damage dice on top of `damageDice` when the next attack is a Critical Strike. */
    critBonusDamageDice?: number;
    /** Flat attack roll modifier on the bearer's next attack (e.g. -1 to hit). */
    attackMod?: number;
    /** Expand minimum critical strike roll requirement downward by this value (e.g. Focus: 1). */
    critRangeExpand?: number;
    /** Short label for status icon badge (e.g. "+1D", "−1D", "−1", "Crit+1"). */
    badge: string;
    /** Original rule text shown in tooltips and cards. */
    summary: string;
}

export interface MoveAutomation {
    isAttack: boolean;
    damageFormula: string;
    nonlethal: boolean;
    accuracyMod: number;
    critRules: CritRule[];
    gainAccuracyTokens: number;
    gainArmorTokens: number;
    tokenChoice: number;
    poiseDamage: number;
    bleedFormula: string;
    nextAttackEffects: NextAttackEffectSpec[];
    d6Roll: D6RollRule | null;
    maneuver: string;
    aoe: string;
    positionalNote: string;
    notes: string[];
}

export interface RawRulebookMove {
    order: string;
    name: string;
    poise_requirement: string;
    poise_cost: string;
    description: string[];
    additional_requirements: string[];
    effects: string[];
}

export function stripBullet(line: string): string {
    return line.replace(/^\s*\*\s*/, "").trim();
}

export function parsePoiseNumber(raw: string | number | null | undefined): number {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
    const s = String(raw ?? "").trim();
    if (!s || s.toLowerCase() === "none") return 0;
    const n = Number.parseInt(s, 10);
    return Number.isFinite(n) ? n : 0;
}

/** Parse "10, 11, or 12", "11 or 12", "12" into [10, 11, 12]. */
function parseRollNumbers(raw: string): number[] {
    const nums = raw.match(/\d+/g)?.map((n) => Number.parseInt(n, 10)).filter((n) => Number.isFinite(n)) ?? [];
    return [...new Set(nums)].sort((a, b) => a - b);
}

function parseCritLine(text: string): CritRule | null {
    const m = text.match(/^On Attack Roll of ([^-]+?)\s*-\s*(.+)$/i);
    if (!m) return null;
    const rolls = parseRollNumbers(m[1]);
    if (!rolls.length) return null;
    const body = m[2].trim();
    const rule: CritRule = { rolls, text: body };

    const mult = body.match(/(\d+)x\s*damage/i);
    if (mult) rule.multiplier = Number.parseInt(mult[1], 10);

    if (/instant kill/i.test(body)) rule.instantKill = true;

    const bonusDmg = body.match(/deal\s*\+(\d+d\d+)\s*damage/i);
    if (bonusDmg) rule.bonusDamage = bonusDmg[1];

    const poiseGain = body.match(/gain\s+(\d+)\s+poise/i);
    if (poiseGain) rule.poiseGain = Number.parseInt(poiseGain[1], 10);

    const poiseLoss = body.match(/target loses(?:\s+an additional)?\s+(\d+)\s+poise/i);
    if (poiseLoss) rule.poiseDamage = Number.parseInt(poiseLoss[1], 10);

    if (/target is stunned/i.test(body)) rule.stun = true;

    const heal = body.match(/heal for\s+(\d+d\d+)\s+health/i);
    if (heal) rule.heal = heal[1];

    return rule;
}

function parseInlineCritLine(text: string): CritRule | null {
    const m = text.match(/^Critical Strike:\s*(\d+)x\s*damage\s+on\s+(.+)$/i);
    if (!m) return null;
    const multiplier = Number.parseInt(m[1], 10);
    const rolls = parseRollNumbers(m[2]);
    if (!rolls.length) return null;
    return { rolls, multiplier, text: `Deal ${multiplier}x damage` };
}

function formatSignedBadge(n: number, suffix = ""): string {
    return `${n > 0 ? "+" : "−"}${Math.abs(n)}${suffix}`;
}

function parseNextAttackEffect(line: string): NextAttackEffectSpec | null {
    // Self: "Your next attack has +1D damage on a regular hit or +2D damage on a critical strike" (Shortblades Sharpen / Stiletto)
    const regOrCrit = line.match(
        /^Your next attack (?:gains|has)\s+([+-]\d+)D damage on a regular hit or ([+-]\d+)D damage on a critical strike$/i,
    );
    if (regOrCrit) {
        const reg = Number.parseInt(regOrCrit[1], 10);
        const crit = Number.parseInt(regOrCrit[2], 10);
        return {
            target: "self",
            damageDice: reg,
            critBonusDamageDice: Math.max(0, crit - reg),
            badge: formatSignedBadge(reg, "D"),
            summary: line,
        };
    }

    // Self: "Your next attack gains +1D damage" / "Your next attack has +1D damage" / "+1D damage on your next attack"
    const selfDmgDice =
        line.match(/^Your next attack (?:gains|has)\s+([+-]\d+)D damage$/i) ??
        line.match(/^([+-]\d+)D damage on your next attack$/i);
    if (selfDmgDice) {
        const d = Number.parseInt(selfDmgDice[1], 10);
        return { target: "self", damageDice: d, badge: formatSignedBadge(d, "D"), summary: line };
    }

    // Self: "Your next move has its minimum critical strike requirement expanded by 1 value" (Focus)
    const selfCritExpand = line.match(
        /^Your next (?:move|attack) has its minimum critical strike requirement expanded by (\d+)(?:\s+values?)?$/i,
    );
    if (selfCritExpand) {
        const n = Number.parseInt(selfCritExpand[1], 10);
        return { target: "self", critRangeExpand: n, badge: `Crit+${n}`, summary: line };
    }

    // Target: "Target's next attack has -1D damage" / "Target has -1D damage on their next attack"
    const targetDmgDice =
        line.match(/^(?:The\s+)?Target(?:'s)? next attack has\s+([+-]\d+)D damage$/i) ??
        line.match(/^(?:The\s+)?Target has\s+([+-]\d+)D damage on their next attack$/i);
    if (targetDmgDice) {
        const d = Number.parseInt(targetDmgDice[1], 10);
        return { target: "target", damageDice: d, badge: formatSignedBadge(d, "D"), summary: line };
    }

    // Target: "Target's next attack has -1 to hit" / "Target has -1 to hit on their next attack"
    const targetAcc =
        line.match(/^(?:The\s+)?Target(?:'s)? next attack has\s+([+-]\d+) to hit$/i) ??
        line.match(/^(?:The\s+)?Target has\s+([+-]\d+) to hit on their next attack$/i);
    if (targetAcc) {
        const mod = Number.parseInt(targetAcc[1], 10);
        return { target: "target", attackMod: mod, badge: formatSignedBadge(mod), summary: line };
    }

    return null;
}

/**
 * Parse a move's `effects` bullet list into structured automation + remaining notes.
 */
export function parseMoveEffects(rawEffects: readonly string[]): MoveAutomation {
    const out: MoveAutomation = {
        isAttack: false,
        damageFormula: "",
        nonlethal: false,
        accuracyMod: 0,
        critRules: [],
        gainAccuracyTokens: 0,
        gainArmorTokens: 0,
        tokenChoice: 0,
        poiseDamage: 0,
        bleedFormula: "",
        nextAttackEffects: [],
        d6Roll: null,
        maneuver: "",
        aoe: "",
        positionalNote: "",
        notes: [],
    };

    const lines = rawEffects.map(stripBullet).filter((l) => l && l.toLowerCase() !== "none");
    let inD6Block = false;
    let inConditionalBlock = false;

    for (const line of lines) {
        if (/^Attack$/i.test(line)) {
            out.isAttack = true;
            inD6Block = false;
            inConditionalBlock = false;
            continue;
        }

        // A conditional or granted block ("If X, ... has the following:") scopes subsequent Critical Strike /
        // On Attack Roll lines to that condition. Keep the entire block verbatim in notes rather than firing it
        // unconditionally on every roll.
        if (/\bfollowing:\s*$/i.test(line)) {
            inD6Block = false;
            inConditionalBlock = true;
            out.notes.push(line);
            continue;
        }

        if (inConditionalBlock) {
            out.notes.push(line);
            continue;
        }

        if (/^Critical Strike:?$/i.test(line)) {
            inD6Block = false;
            continue;
        }

        // Inline Critical Strike (e.g. Paragon: "Critical Strike: 2x Damage on 12")
        const inlineCrit = parseInlineCritLine(line);
        if (inlineCrit) {
            out.critRules.push(inlineCrit);
            inD6Block = false;
            continue;
        }

        // Damage line: "Damage: 2d6" or "Damage: 1d6 nonlethal"
        const dmg = line.match(/^Damage:\s*(\d+d\d+)(?:\s+(nonlethal))?$/i);
        if (dmg) {
            out.damageFormula = dmg[1];
            out.nonlethal = Boolean(dmg[2]);
            inD6Block = false;
            continue;
        }

        // Accuracy Modifier: "+2 to hit", "-1 to hit", "-3 to hit"
        const acc = line.match(/^Accuracy Modifier:\s*([+-]?\d+)\s*to hit$/i);
        if (acc) {
            out.accuracyMod += Number.parseInt(acc[1], 10);
            inD6Block = false;
            continue;
        }

        // Critical Strike rule line
        const crit = parseCritLine(line);
        if (crit) {
            out.critRules.push(crit);
            inD6Block = false;
            continue;
        }

        // Token choice: "+1 Accuracy or Armor Token"
        const tokChoice = line.match(/^\+(\d+)\s+Accuracy or Armor Tokens?$/i);
        if (tokChoice) {
            out.tokenChoice += Number.parseInt(tokChoice[1], 10);
            inD6Block = false;
            continue;
        }

        // Accuracy / Armor token grants
        const accTok = line.match(/^\+(\d+)\s+Accuracy Tokens?$/i);
        if (accTok) {
            out.gainAccuracyTokens += Number.parseInt(accTok[1], 10);
            inD6Block = false;
            continue;
        }
        const armTok = line.match(/^\+(\d+)\s+Armor Tokens?$/i);
        if (armTok) {
            out.gainArmorTokens += Number.parseInt(armTok[1], 10);
            inD6Block = false;
            continue;
        }

        // One-shot "next attack" / "next move" buffs & debuffs (e.g. Sharpen +1D, Full Draw +1D, Weakening Thrust -1D, Focus Crit+1)
        const nextAtk = parseNextAttackEffect(line);
        if (nextAtk) {
            out.nextAttackEffects.push(nextAtk);
            inD6Block = false;
            continue;
        }

        // Bleed infliction: "Inflict Bleed 1d4" / "Inflict Bleed 2d4"
        const bleed = line.match(/^Inflict Bleed\s+(\d+d\d+)$/i);
        if (bleed) {
            out.bleedFormula = bleed[1];
            inD6Block = false;
            continue;
        }

        // Unconditional flat poise damage: "Target loses 10 poise", "The target loses 15 poise", "All targets lose 5 poise"
        const pDmg = line.match(/^(?:The\s+|All\s+)?targets?\s+loses?\s+(\d+)\s+poise$/i);
        if (pDmg) {
            out.poiseDamage += Number.parseInt(pDmg[1], 10);
            inD6Block = false;
            continue;
        }

        // Roll a d6 sub-block
        if (/^Roll a d6:?$/i.test(line)) {
            out.d6Roll = out.d6Roll ?? { stunOn: [], poiseLossTimes5: false, lines: [] };
            inD6Block = true;
            continue;
        }
        if (inD6Block && out.d6Roll) {
            const stunOn = line.match(/^On\s+(?:a\s+)?([^:-]+?)\s*-\s*Target is stunned$/i);
            if (stunOn) {
                out.d6Roll.stunOn.push(...parseRollNumbers(stunOn[1]));
                out.d6Roll.lines.push(line);
                continue;
            }
            if (/^The target loses poise equal to the rolled value times 5$/i.test(line)) {
                out.d6Roll.poiseLossTimes5 = true;
                out.d6Roll.lines.push(line);
                continue;
            }
            if (/^On\s+(?:a\s+)?\d/i.test(line)) {
                out.d6Roll.lines.push(line);
                continue;
            }
            inD6Block = false;
        }

        // Maneuver lines
        if (/^Maneuver\s+(?:Forward|Backward)/i.test(line)) {
            out.maneuver = out.maneuver ? `${out.maneuver}; ${line}` : line;
            continue;
        }

        // Positional overrides (kept prominently as positionalNote so the player sees them in the roll dialog!)
        if (
            /^This attack ignores (?:all )?positional/i.test(line) ||
            /^This attack is made with one level of advantage/i.test(line)
        ) {
            out.positionalNote = out.positionalNote ? `${out.positionalNote}; ${line}` : line;
            continue;
        }

        // Standard AoE targeting notes
        if (/^This attack hits all enemies/i.test(line)) {
            out.aoe = out.aoe ? `${out.aoe}; ${line}` : line;
            continue;
        }

        // Everything else stays verbatim in notes
        out.notes.push(line);
    }

    return out;
}
