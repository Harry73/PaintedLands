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

export type StatusDurationKind =
    | "combat"
    | "end-of-round"
    | "end-of-next-round"
    | "next-turn-start"
    | "on-damage"
    | "below-poise-50"
    | "on-maneuver"
    | "next-attack";

export interface MoveStatusSpec {
    target: "self" | "target";
    category: "buff" | "condition";
    /** True when the effect is a grayed-out reminder icon only (not mechanically automated). */
    reminderOnly: boolean;
    duration: StatusDurationKind;
    acMod?: number;
    attackMod?: number;
    damageDice?: number;
    endOfRoundDamageFormula?: string;
    halfNextIncomingHit?: boolean;
    ignoreNextCrit?: boolean;
    doubleNextBleed?: boolean;
    badge: string;
    img?: string;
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
    selfHealFormula: string;
    nextAttackEffects: NextAttackEffectSpec[];
    statusEffects: MoveStatusSpec[];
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

function parseLongLivedStatusEffect(line: string, isAttackMove: boolean): MoveStatusSpec | null {
    // --- Tier 1: Fully automated numeric stat modifiers & end-of-round DoT ---

    // Lance of Longinus: "Until the end of the next round, the target has -1 to hit, -1D damage, and -1 AC"
    if (/^Until the end of the next round, the target has -1 to hit, -1D damage, and -1 AC$/i.test(line)) {
        return {
            target: "target",
            category: "condition",
            reminderOnly: false,
            duration: "end-of-next-round",
            attackMod: -1,
            damageDice: -1,
            acMod: -1,
            badge: "−1 All",
            img: "icons/svg/downgrade.svg",
            summary: line,
        };
    }

    // Target AC modifier until end of (this|next) round: Shredding Cleave, Axe of the Woodsman, Faltering Thrust
    const targetAc = line.match(/^(?:The\s+)?target has ([+-]?\d+)\s+AC until the end of the (next )?round$/i);
    if (targetAc) {
        const acMod = Number.parseInt(targetAc[1], 10);
        return {
            target: "target",
            category: acMod < 0 ? "condition" : "buff",
            reminderOnly: false,
            duration: targetAc[2] ? "end-of-next-round" : "end-of-round",
            acMod,
            badge: `${formatSignedBadge(acMod)} AC`,
            img: acMod < 0 ? "icons/svg/downgrade.svg" : "icons/svg/shield.svg",
            summary: line,
        };
    }

    // Target to-hit modifier until end of (this|next) round: Dazzling Smite
    const targetHit = line.match(/^(?:The\s+)?target has ([+-]?\d+)\s+to hit until the end of the (next )?round$/i);
    if (targetHit) {
        const attackMod = Number.parseInt(targetHit[1], 10);
        return {
            target: "target",
            category: attackMod < 0 ? "condition" : "buff",
            reminderOnly: false,
            duration: targetHit[2] ? "end-of-next-round" : "end-of-round",
            attackMod,
            badge: `${formatSignedBadge(attackMod)} Hit`,
            img: attackMod < 0 ? "icons/svg/blind.svg" : "icons/svg/upgrade.svg",
            summary: line,
        };
    }

    // Self AC modifier until end of (this|next) round: Fleet Footwork (+2 AC), Superior Shield Arm (-1 AC)
    const selfAc = line.match(/^You have ([+-]?\d+)\s+AC until the end of (?:this|the)( next)? round$/i);
    if (selfAc) {
        const acMod = Number.parseInt(selfAc[1], 10);
        return {
            target: "self",
            category: acMod < 0 ? "condition" : "buff",
            reminderOnly: false,
            duration: selfAc[2] ? "end-of-next-round" : "end-of-round",
            acMod,
            badge: `${formatSignedBadge(acMod)} AC`,
            img: acMod < 0 ? "icons/svg/downgrade.svg" : "icons/svg/shield.svg",
            summary: line,
        };
    }

    // Dual Tactics: "You an a target adjacent ally gain +1 to hit until the end of the next round"
    const dualHit = line.match(/^You an(?:d)? a target adjacent ally gain ([+-]?\d+) to hit until the end of the (next )?round$/i);
    if (dualHit) {
        const attackMod = Number.parseInt(dualHit[1], 10);
        return {
            target: "self",
            category: "buff",
            reminderOnly: false,
            duration: dualHit[2] ? "end-of-next-round" : "end-of-round",
            attackMod,
            badge: `${formatSignedBadge(attackMod)} Hit`,
            img: "icons/svg/upgrade.svg",
            summary: `${line} (apply ally bonus manually)`,
        };
    }

    // Stillness: "You have +1 to hit until the next time you take damage"
    const onDamageHit = line.match(/^You have ([+-]?\d+) to hit until the next time you take damage$/i);
    if (onDamageHit) {
        const attackMod = Number.parseInt(onDamageHit[1], 10);
        return {
            target: "self",
            category: "buff",
            reminderOnly: false,
            duration: "on-damage",
            attackMod,
            badge: `${formatSignedBadge(attackMod)} Hit`,
            img: "icons/svg/upgrade.svg",
            summary: line,
        };
    }

    // Recklessness: "Until you fall below 50 poise, you have -1 AC and +1D damage"
    const reckless = line.match(/^Until you fall below 50 poise, you have ([+-]?\d+) AC and ([+-]?\d+)D damage$/i);
    if (reckless) {
        return {
            target: "self",
            category: "buff",
            reminderOnly: false,
            duration: "below-poise-50",
            acMod: Number.parseInt(reckless[1], 10),
            damageDice: Number.parseInt(reckless[2], 10),
            badge: "+1D/−1",
            img: "icons/svg/combat.svg",
            summary: line,
        };
    }

    // Meteor Cleave: "Until the next time you maneuver, you have -1D damage"
    const onManeuverDmg = line.match(/^Until the next time you maneuver, you have ([+-]?\d+)D damage$/i);
    if (onManeuverDmg) {
        const d = Number.parseInt(onManeuverDmg[1], 10);
        return {
            target: "self",
            category: d < 0 ? "condition" : "buff",
            reminderOnly: false,
            duration: "on-maneuver",
            damageDice: d,
            badge: formatSignedBadge(d, "D"),
            img: "icons/svg/downgrade.svg",
            summary: line,
        };
    }

    // Serrated Cleave: "Until the end of the next round, the target takes 1d8 damage at the end of each round."
    const eorDot = line.match(
        /^Until the end of the (next )?round, the target takes (\d+d\d+) damage at the end of each round\.?$/i,
    );
    if (eorDot) {
        return {
            target: "target",
            category: "condition",
            reminderOnly: false,
            duration: eorDot[1] ? "end-of-next-round" : "end-of-round",
            endOfRoundDamageFormula: eorDot[2],
            badge: eorDot[2],
            img: "icons/svg/blood.svg",
            summary: line,
        };
    }

    // --- Tier 2: Automated one-shot defensive / bleed effects ---

    // Guard: "The next attack on you before your next turn deals half damage"
    if (/^The next attack on you before your next turn deals half damage$/i.test(line)) {
        return {
            target: "self",
            category: "buff",
            reminderOnly: false,
            duration: "next-turn-start",
            halfNextIncomingHit: true,
            badge: "½ Dmg",
            img: "icons/svg/shield.svg",
            summary: line,
        };
    }

    // Adamantium Armor: "Ignore the effects of the next Critical Strike against you this combat"
    if (/^Ignore the effects of the next Critical Strike against you this combat$/i.test(line)) {
        return {
            target: "self",
            category: "buff",
            reminderOnly: false,
            duration: "combat",
            ignoreNextCrit: true,
            badge: "No Crit",
            img: "icons/svg/shield.svg",
            summary: line,
        };
    }

    // Sawtooth Edge: "Your next move that applies a Bleed effect applies twice as much Bleed instead"
    if (/^Your next move that applies a Bleed effect applies twice as much Bleed instead$/i.test(line)) {
        return {
            target: "self",
            category: "buff",
            reminderOnly: false,
            duration: "combat",
            doubleNextBleed: true,
            badge: "2× Bld",
            img: "icons/svg/blood.svg",
            summary: line,
        };
    }

    // --- Tier 2 & Tier 3: Reminder-only status icons (grayed out, auto-expired when timed!) ---

    // Skip conditional lines ("If ...", "While ...") and instant attack-bonus lines ("This attack ...")
    if (/^(?:If|While|This attack)\b/i.test(line)) return null;

    // Cascade: "Your next attack gains two levels of advantage and hits all enemies in combat"
    if (/^Your next attack gains two levels of advantage/i.test(line)) {
        return {
            target: "self",
            category: "buff",
            reminderOnly: true,
            duration: "next-attack",
            badge: "1×",
            img: "icons/svg/aura.svg",
            summary: line,
        };
    }

    // Genesis: "Your next attack that gains benefits based on additional requirements..."
    if (/^Your next attack that gains benefits based on additional requirements/i.test(line)) {
        return {
            target: "self",
            category: "buff",
            reminderOnly: true,
            duration: "combat",
            badge: "1×",
            img: "icons/svg/aura.svg",
            summary: line,
        };
    }

    // Eclipse: "You gain an additional action during your next turn"
    if (/^You gain an additional action during your next turn$/i.test(line)) {
        return {
            target: "self",
            category: "buff",
            reminderOnly: true,
            duration: "end-of-next-round",
            badge: "+Act",
            img: "icons/svg/wing.svg",
            summary: line,
        };
    }

    // Paragon: "The next attack that hits you is fully negated; until that occurs..."
    if (/^The next attack that hits you is fully negated/i.test(line)) {
        return {
            target: "self",
            category: "buff",
            reminderOnly: true,
            duration: "combat",
            badge: "Neg",
            img: "icons/svg/shield.svg",
            summary: line,
        };
    }

    // Rapid Slice: "You automatically repeat this attack during your next turn..."
    if (/^You automatically repeat this attack during your next turn/i.test(line)) {
        return {
            target: "self",
            category: "buff",
            reminderOnly: true,
            duration: "next-turn-start",
            badge: "Repeat",
            img: "icons/svg/combat.svg",
            summary: line,
        };
    }

    // Walk in Shadows / Challenge: "Until your poise falls below 50..." / "Choose a target. Until you fall below 50 poise..."
    if (/Until (?:you|your poise) falls? below 50(?: poise)?/i.test(line)) {
        return {
            target: "self",
            category: "buff",
            reminderOnly: true,
            duration: "below-poise-50",
            badge: "50+",
            img: "icons/svg/aura.svg",
            summary: line,
        };
    }

    // Time-bound reminders: detect exact duration phrasing
    let duration: StatusDurationKind | null = null;
    if (/until the end of the next round|ends at the end of the next round/i.test(line)) {
        duration = "end-of-next-round";
    } else if (/until the beginning of your next turn/i.test(line)) {
        duration = "next-turn-start";
    } else if (/until the end of (?:the|this|the current) round|at the end of (?:the|this) round|\bthis round\b/i.test(line)) {
        duration = "end-of-round";
    }
    if (!duration) return null;

    // Determine whether this reminder attaches to the target (on hit Apply) or self (on move execution).
    // Self-explicit cues first (Bodyguard, Get Behind Me, Hardened Veteran, Retribution, On The Edge, Antimagic Bulwark,
    // Stalwart, Unbreakable, Invocation Armor, Line of Pikes, Evasive Footwork, Backup Slice, Scoundrel's Slice, Bloodlust).
    const isTargetDebuff =
        isAttackMove &&
        !/\b(?:you are|you gain|you have|your next|your maneuvers|targets you|attacks against you|attack against you)\b/i.test(
            line,
        ) &&
        /\b(?:target|enemy|enemies)\b/i.test(line);

    return {
        target: isTargetDebuff ? "target" : "self",
        category: isTargetDebuff ? "condition" : "buff",
        reminderOnly: true,
        duration,
        badge: duration === "next-turn-start" ? "Turn" : "",
        img: isTargetDebuff ? "icons/svg/hazard.svg" : "icons/svg/aura.svg",
        summary: line,
    };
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
        selfHealFormula: "",
        nextAttackEffects: [],
        statusEffects: [],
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

        // A conditional or granted block ("...following:" or "...critical strikes have:") scopes subsequent sub-lines.
        // Check whether the header itself is an unconditional lingering reminder (e.g. Hunter's Mark, Backup Slice,
        // Challenge, Walk in Shadows) before entering the block.
        if (/(?:\bfollowing|critical strikes have):\s*$/i.test(line)) {
            inD6Block = false;
            inConditionalBlock = true;
            const blockReminder = parseLongLivedStatusEffect(line, out.isAttack);
            if (blockReminder) out.statusEffects.push(blockReminder);
            out.notes.push(line);
            continue;
        }

        if (inConditionalBlock) {
            // Append sub-lines onto the block's reminder summary so the hover tooltip shows the full rule text!
            const lastStatus = out.statusEffects.at(-1);
            if (lastStatus?.reminderOnly) {
                lastStatus.summary = `${lastStatus.summary}\n${line}`;
            }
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

        // Unconditional self-heal: "Heal for 1d6 health" (Second Wind)
        const selfHeal = line.match(/^Heal for\s+(\d+d\d+)\s+health$/i);
        if (selfHeal) {
            out.selfHealFormula = selfHeal[1];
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

        // Long-lived automated statuses (Tier 1 & 2) and time-bound reminder icons (Tier 2 & 3)
        const statusEff = parseLongLivedStatusEffect(line, out.isAttack);
        if (statusEff) {
            out.statusEffects.push(statusEff);
            // Keep reminder-only lines in notes too so the move chat card still prints the full rule text!
            if (statusEff.reminderOnly) out.notes.push(line);
            inD6Block = false;
            continue;
        }

        // Everything else stays verbatim in notes
        out.notes.push(line);
    }

    return out;
}
