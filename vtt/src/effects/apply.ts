/**
 * Applying damage, poise loss, healing/recovery, and combat conditions (Bleed, Stunned) to actors,
 * always posting a clean summary card with a square Undo button.
 */
import { SYSTEM_ID } from "../config.ts";
import { esc } from "../chat/html.ts";
import type { UndoRecord } from "../chat/undo.ts";
import type { CharacterModel } from "../data/actor.ts";
import type { PaintedLandsEffectModel } from "../data/effect.ts";
import { deleteExisting } from "../documents/delete-existing.ts";
import { clampPoise } from "../rules/dice.ts";
import type { MoveStatusSpec, NextAttackEffectSpec } from "../rules/move-parser.ts";
import { applyTokenDelta } from "../rules/tokens.ts";

/** Build ActiveEffect creation data for a long-lived automated status or time-bound reminder icon. */
export function buildMoveStatusEffectData(
    sourceName: string,
    spec: MoveStatusSpec,
    currentRound: number,
): Record<string, unknown> {
    const changes: { key: string; type: string; value: string }[] = [];
    if (spec.acMod) changes.push({ key: "system.bonuses.ac", type: "add", value: String(spec.acMod) });
    if (spec.attackMod) changes.push({ key: "system.bonuses.attack", type: "add", value: String(spec.attackMod) });
    if (spec.damageDice) changes.push({ key: "system.bonuses.damageDice", type: "add", value: String(spec.damageDice) });

    let expiresAtEndOfRound: number | null = null;
    if (currentRound > 0) {
        if (spec.duration === "end-of-round") expiresAtEndOfRound = currentRound;
        else if (spec.duration === "end-of-next-round") expiresAtEndOfRound = currentRound + 1;
    }

    const nameSuffix = !spec.reminderOnly && spec.badge ? ` (${spec.badge})` : "";
    return {
        name: `${sourceName}${nameSuffix}`,
        img: spec.img ?? (spec.category === "condition" ? "icons/svg/hazard.svg" : "icons/svg/aura.svg"),
        system: {
            category: spec.category,
            reminderOnly: spec.reminderOnly,
            bleedFormula: "",
            endOfRoundDamageFormula: spec.endOfRoundDamageFormula ?? "",
            endsWithCombat: true,
            expiresAtEndOfRound,
            expiresOnTurnStart: spec.duration === "next-turn-start",
            expiresOnDamage: spec.duration === "on-damage",
            expiresBelowPoise: spec.duration === "below-poise-50" ? 50 : null,
            expiresOnManeuver: spec.duration === "on-maneuver",
            consumeOnAttack: spec.duration === "next-attack",
            halfNextIncomingHit: Boolean(spec.halfNextIncomingHit),
            ignoreNextCrit: Boolean(spec.ignoreNextCrit),
            doubleNextBleed: Boolean(spec.doubleNextBleed),
            badge: spec.badge,
            summary: spec.summary,
            changes,
        },
    };
}

/** Snapshot ActiveEffects for Undo restoration (preserving _id so `keepId: true` keeps earlier Undo links valid). */
export function snapshotEffectsForUndo(effects: ActiveEffect.Implementation[]): Record<string, unknown>[] {
    return effects.map((eff) => eff.toObject() as unknown as Record<string, unknown>);
}

export interface SpellBuffPayload {
    sourceName: string;
    acMod?: number;
    attackMod?: number;
    damageDice?: number;
    rounds: number;
    badge: string;
    summary: string;
    requesterId?: string;
}

/** Apply a timed spell buff (e.g. Enrich the Soul +1D/+1 to hit or +2 AC for 3 rounds) and post an undoable card. */
export async function applySpellBuffToActor(actor: Actor.Implementation, payload: SpellBuffPayload): Promise<void> {
    const changes: { key: string; type: string; value: string }[] = [];
    if (payload.acMod) changes.push({ key: "system.bonuses.ac", type: "add", value: String(payload.acMod) });
    if (payload.attackMod) changes.push({ key: "system.bonuses.attack", type: "add", value: String(payload.attackMod) });
    if (payload.damageDice) changes.push({ key: "system.bonuses.damageDice", type: "add", value: String(payload.damageDice) });

    const currentRound = game.combat?.round ?? 0;
    const expiresAtEndOfRound = currentRound > 0 ? currentRound + Math.max(1, payload.rounds) - 1 : null;

    const created = (await actor.createEmbeddedDocuments("ActiveEffect", [
        {
            name: `${payload.sourceName} (${payload.badge})`,
            img: payload.acMod ? "icons/svg/shield.svg" : "icons/svg/upgrade.svg",
            system: {
                category: "buff",
                reminderOnly: false,
                endsWithCombat: true,
                expiresAtEndOfRound,
                badge: payload.badge,
                summary: payload.summary,
                changes,
            },
        },
    ] as never)) as ActiveEffect.Implementation[];

    const createdIds = created.map((e) => e.id!).filter(Boolean);
    const undo: UndoRecord = {
        createdEffects: createdIds.length ? [{ actorUuid: actor.uuid!, effectIds: createdIds }] : [],
    };

    const html = `
        <div class="pl-card pl-apply-card">
            <header class="pl-card-header">
                <span class="pl-card-title">${esc(actor.name)}</span>
                <span class="pl-badge pl-badge-gain">${esc(payload.sourceName)}</span>
            </header>
            <div class="pl-card-body pl-apply-body">
                <div class="pl-apply-lines"><div>Gained <strong>${esc(payload.badge)}</strong> (${payload.rounds} rounds)</div></div>
                <button type="button" class="pl-btn pl-btn-undo" data-action="undo" title="Undo">
                    <i class="fa-solid fa-rotate-left"></i>
                </button>
            </div>
        </div>
    `;

    await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ actor: actor as never }),
        content: html,
        flags: {
            [SYSTEM_ID]: {
                undo,
                ...(payload.requesterId ? { requesterId: payload.requesterId } : {}),
            },
        },
    } as never);
}

/** Build ActiveEffect creation data for a one-shot next-attack buff or debuff (consumed on the bearer's next attack). */
export function buildNextAttackEffectData(sourceName: string, spec: NextAttackEffectSpec): Record<string, unknown> {
    const isBuff =
        (spec.damageDice ?? 0) > 0 ||
        (spec.attackMod ?? 0) > 0 ||
        (spec.critRangeExpand ?? 0) > 0;
    const changes: { key: string; type: string; value: string }[] = [];
    if (spec.damageDice) {
        changes.push({ key: "system.bonuses.damageDice", type: "add", value: String(spec.damageDice) });
    }
    if (spec.attackMod) {
        changes.push({ key: "system.bonuses.attack", type: "add", value: String(spec.attackMod) });
    }
    const img = isBuff
        ? "icons/svg/upgrade.svg"
        : spec.attackMod && !spec.damageDice
          ? "icons/svg/blind.svg"
          : "icons/svg/downgrade.svg";
    return {
        name: `${sourceName} (${spec.badge})`,
        img,
        system: {
            category: isBuff ? "buff" : "condition",
            bleedFormula: "",
            endsWithCombat: true,
            consumeOnAttack: true,
            critBonusDamageDice: spec.critBonusDamageDice ?? 0,
            critRangeExpand: spec.critRangeExpand ?? 0,
            badge: spec.badge,
            summary: spec.summary,
            changes,
        },
    };
}

export interface HitPayload {
    sourceName: string;
    damage: number;
    nonlethal?: boolean;
    instantKill?: boolean;
    poiseDamage?: number;
    bleedFormula?: string;
    stun?: boolean;
    /** One-shot next-attack debuffs inflicted on the target (e.g. Weakening Thrust -1D, Pinning Thrust -1 to hit). */
    nextAttackEffects?: NextAttackEffectSpec[];
    /** Long-lived automated debuffs or time-bound reminders inflicted on the target. */
    statusEffects?: MoveStatusSpec[];
    /** Whether this hit is a Critical Strike (checked against target's Adamantium Armor). */
    isCrit?: boolean;
    /** Non-crit baseline values used if target's Adamantium Armor negates the Critical Strike. */
    nonCritDamage?: number;
    nonCritPoiseDamage?: number;
    nonCritStun?: boolean;
    attackTotal?: number;
    /** Armor tokens the target already spent against this specific attack. */
    armorTokensBonus?: number;
    /** Skip the AC check (e.g. Shift-click Apply, direct damage spell, or bleed tick). */
    bypassAC?: boolean;
    /** True for DoT ticks (e.g. Bleed), which are not hits and bypass flat hit Damage Reduction. */
    bypassDR?: boolean;
    /** Foundry User ID of the player who initiated this Apply, so they still see the Undo button when GM-relayed. */
    requesterId?: string;
}

export interface RecoveryPayload {
    sourceName: string;
    health?: number;
    poise?: number;
    requesterId?: string;
}

export interface ActorDeltaPayload {
    healthDelta?: number;
    poiseDelta?: number;
    accuracyTokensDelta?: number;
    armorTokensDelta?: number;
}

/** Apply a direct resource/token delta to an actor and return an exact-delta UndoRecord for it. */
export async function applyActorDelta(actor: Actor.Implementation, delta: ActorDeltaPayload): Promise<UndoRecord> {
    const sys = actor.system as unknown as CharacterModel;
    const update: Record<string, unknown> = {};
    const record: NonNullable<UndoRecord["actorChanges"]>[number] = { actorUuid: actor.uuid! };

    if (delta.healthDelta) {
        const nextHealth = Math.max(0, Math.min(sys.health.max, sys.health.value + delta.healthDelta));
        const actual = nextHealth - sys.health.value;
        if (actual !== 0) {
            record.healthDelta = actual;
            update["system.health.value"] = nextHealth;
        }
    }
    if (delta.poiseDelta) {
        const nextPoise = clampPoise(sys.poise.value + delta.poiseDelta);
        const actual = nextPoise - sys.poise.value;
        if (actual !== 0) {
            record.poiseDelta = actual;
            update["system.poise.value"] = nextPoise;
        }
    }
    if (delta.accuracyTokensDelta || delta.armorTokensDelta) {
        const res = applyTokenDelta(sys.tokens, delta.accuracyTokensDelta ?? 0, delta.armorTokensDelta ?? 0);
        const accDiff = res.next.accuracy - sys.tokens.accuracy;
        const armDiff = res.next.armor - sys.tokens.armor;
        if (accDiff !== 0) record.accuracyTokensDelta = accDiff;
        if (armDiff !== 0) record.armorTokensDelta = armDiff;
        update["system.tokens.accuracy"] = res.next.accuracy;
        update["system.tokens.armor"] = res.next.armor;
    }

    if (Object.keys(update).length) {
        await actor.update(update as never);
    }
    return { actorChanges: Object.keys(update).length ? [record] : [] };
}

/** Apply health and/or poise recovery (e.g. Enrich the Soul) and post an undoable summary chat card. */
export async function applyRecoveryToActor(actor: Actor.Implementation, payload: RecoveryPayload): Promise<void> {
    const sys = actor.system as unknown as CharacterModel;
    const prevHealth = sys.health.value;
    const prevPoise = sys.poise.value;
    const lines: string[] = [];

    const undo = await applyActorDelta(actor, {
        healthDelta: payload.health ?? 0,
        poiseDelta: payload.poise ?? 0,
    });

    const cur = actor.system as unknown as CharacterModel;
    if (payload.health) {
        lines.push(`Recovered <strong>${cur.health.value - prevHealth}</strong> Health: ${prevHealth} → <strong>${cur.health.value}</strong>`);
    }
    if (payload.poise) {
        lines.push(`Recovered <strong>${cur.poise.value - prevPoise}</strong> Poise: ${prevPoise} → <strong>${cur.poise.value}</strong>`);
    }
    if (!lines.length) lines.push("No recovery applied.");

    const html = `
        <div class="pl-card pl-apply-card">
            <header class="pl-card-header">
                <span class="pl-card-title">${esc(actor.name)}</span>
                <span class="pl-badge pl-badge-gain">${esc(payload.sourceName)}</span>
            </header>
            <div class="pl-card-body pl-apply-body">
                <div class="pl-apply-lines">${lines.map((l) => `<div>${l}</div>`).join("")}</div>
                <button type="button" class="pl-btn pl-btn-undo" data-action="undo" title="Undo">
                    <i class="fa-solid fa-rotate-left"></i>
                </button>
            </div>
        </div>
    `;

    await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ actor: actor as never }),
        content: html,
        flags: {
            [SYSTEM_ID]: {
                undo,
                ...(payload.requesterId ? { requesterId: payload.requesterId } : {}),
            },
        },
    } as never);
}

/** Apply an incoming hit (or direct effect) to a single target actor and post an undoable chat card. */
export async function applyHitToActor(actor: Actor.Implementation, hit: HitPayload): Promise<void> {
    const sys = actor.system as unknown as CharacterModel;
    const effectiveAc = sys.ac + (hit.armorTokensBonus ?? 0);

    // Check hit vs AC unless bypassed (e.g., Shift-click, AoE spell, or bleed tick).
    if (!hit.bypassAC && hit.attackTotal !== undefined && hit.attackTotal < effectiveAc) {
        const html = `
            <div class="pl-card pl-apply-card pl-miss">
                <header class="pl-card-header">
                    <span class="pl-card-title">${esc(actor.name)} — Missed</span>
                    <span class="pl-badge pl-badge-muted">${esc(hit.sourceName)}</span>
                </header>
                <div class="pl-card-body">
                    <p>Attack <strong>${hit.attackTotal}</strong> missed.</p>
                </div>
            </div>
        `;
        await ChatMessage.create({
            speaker: ChatMessage.getSpeaker({ actor: actor as never }),
            content: html,
        } as never);
        return;
    }

    const update: Record<string, unknown> = {};
    const actorUndo: NonNullable<UndoRecord["actorChanges"]>[number] = { actorUuid: actor.uuid! };
    const summaryLines: string[] = [];
    const consumedEffectDocs: ActiveEffect.Implementation[] = [];

    let effectiveDamage = hit.damage;
    let effectiveInstantKill = Boolean(hit.instantKill);
    let effectivePoiseDamage = hit.poiseDamage ?? 0;
    let effectiveStun = Boolean(hit.stun);

    // 1. Adamantium Armor: negate the next Critical Strike against this actor
    if (hit.isCrit) {
        const critGuard = [...actor.effects].find(
            (e) => e.active && (e.system as unknown as PaintedLandsEffectModel).ignoreNextCrit && e.id,
        ) as ActiveEffect.Implementation | undefined;
        if (critGuard) {
            effectiveInstantKill = false;
            effectiveDamage = hit.nonCritDamage ?? effectiveDamage;
            effectivePoiseDamage = hit.nonCritPoiseDamage ?? effectivePoiseDamage;
            effectiveStun = hit.nonCritStun ?? effectiveStun;
            consumedEffectDocs.push(critGuard);
            summaryLines.push(`<strong>${esc(critGuard.name)}</strong> negated the Critical Strike!`);
        }
    }

    // 2. Guard: halve the next incoming attack's damage (not Bleed/DoT ticks)
    if (!hit.bypassDR && !effectiveInstantKill && effectiveDamage > 0) {
        const halfGuard = [...actor.effects].find(
            (e) => e.active && (e.system as unknown as PaintedLandsEffectModel).halfNextIncomingHit && e.id,
        ) as ActiveEffect.Implementation | undefined;
        if (halfGuard) {
            const beforeHalf = effectiveDamage;
            effectiveDamage = Math.floor(effectiveDamage / 2);
            consumedEffectDocs.push(halfGuard);
            summaryLines.push(`<strong>${esc(halfGuard.name)}</strong> halved damage (${beforeHalf} → ${effectiveDamage})`);
        }
    }

    const prevHealth = sys.health.value;
    let healthDamageTaken = 0;
    if (effectiveInstantKill) {
        const actualDelta = 0 - prevHealth;
        healthDamageTaken = prevHealth;
        if (actualDelta !== 0) actorUndo.healthDelta = actualDelta;
        update["system.health.value"] = 0;
        summaryLines.push(`<strong>Instant Kill!</strong>`);
    } else if (effectiveDamage > 0) {
        const dr = !hit.bypassDR ? sys.damageReduction : 0;
        const taken = Math.max(0, effectiveDamage - dr);
        healthDamageTaken = taken;
        const nextHealth = Math.max(0, prevHealth - taken);
        const actualDelta = nextHealth - prevHealth;
        if (actualDelta !== 0) actorUndo.healthDelta = actualDelta;
        update["system.health.value"] = nextHealth;
        const nl = hit.nonlethal ? " (nonlethal)" : "";
        const drAttr = dr > 0 ? ` data-tooltip="${effectiveDamage} − ${dr} DR"` : "";
        summaryLines.push(`<span${drAttr}>Took <strong>${taken}</strong> damage${nl}</span>`);
    }

    // 3. Stillness (expiresOnDamage): remove effects that end upon taking Health damage
    if (healthDamageTaken > 0) {
        for (const eff of actor.effects) {
            if (eff.active && (eff.system as unknown as PaintedLandsEffectModel).expiresOnDamage && eff.id) {
                consumedEffectDocs.push(eff as ActiveEffect.Implementation);
                summaryLines.push(`Lost <strong>${esc(eff.name)}</strong> on taking damage`);
            }
        }
    }

    if (effectivePoiseDamage > 0) {
        const nextPoise = clampPoise(sys.poise.value - effectivePoiseDamage);
        const actualDelta = nextPoise - sys.poise.value;
        if (actualDelta !== 0) {
            actorUndo.poiseDelta = actualDelta;
            update["system.poise.value"] = nextPoise;
        }
        summaryLines.push(`Lost <strong>${sys.poise.value - nextPoise}</strong> Poise: ${sys.poise.value} → <strong>${nextPoise}</strong>`);
    }

    if (Object.keys(update).length) {
        await actor.update(update as never);
    }

    const deletedEffectSnapshots = consumedEffectDocs.length ? snapshotEffectsForUndo(consumedEffectDocs) : [];
    if (consumedEffectDocs.length) {
        await deleteExisting(
            actor,
            "ActiveEffect",
            consumedEffectDocs.map((e) => e.id!).filter(Boolean),
        );
    }

    const createdEffectIds: string[] = [];
    const effectsToCreate: Record<string, unknown>[] = [];

    if (hit.bleedFormula) {
        effectsToCreate.push({
            name: `Bleed (${hit.bleedFormula})`,
            img: "icons/svg/blood.svg",
            statuses: ["bleed"],
            system: {
                category: "condition",
                bleedFormula: hit.bleedFormula,
                endsWithCombat: true,
                summary: `Takes ${hit.bleedFormula} Bleed damage at the start of each turn.`,
            },
        });
        summaryLines.push(`Inflicted <strong>Bleed ${esc(hit.bleedFormula)}</strong>`);
    }

    const currentRound = game.combat?.round ?? 0;

    if (effectiveStun) {
        effectsToCreate.push({
            name: "Stunned",
            img: "icons/svg/daze.svg",
            statuses: ["stunned"],
            system: {
                category: "condition",
                bleedFormula: "",
                endsWithCombat: true,
                expiresAtEndOfRound: currentRound > 0 ? currentRound + 1 : null,
                summary: "Stunned.",
            },
        });
        summaryLines.push(`Inflicted <strong>Stunned</strong>`);
    }

    for (const spec of hit.nextAttackEffects ?? []) {
        effectsToCreate.push(buildNextAttackEffectData(hit.sourceName, spec));
        summaryLines.push(`Inflicted <strong>${esc(hit.sourceName)} (${esc(spec.badge)})</strong> on next attack`);
    }

    for (const spec of hit.statusEffects ?? []) {
        effectsToCreate.push(buildMoveStatusEffectData(hit.sourceName, spec, currentRound));
        const label = !spec.reminderOnly && spec.badge ? `${hit.sourceName} (${spec.badge})` : hit.sourceName;
        summaryLines.push(
            spec.reminderOnly
                ? `Added reminder <strong>${esc(label)}</strong>`
                : `Inflicted <strong>${esc(label)}</strong>`,
        );
    }

    if (effectsToCreate.length) {
        const created = (await actor.createEmbeddedDocuments("ActiveEffect", effectsToCreate as never)) as ActiveEffect.Implementation[];
        for (const e of created) if (e.id) createdEffectIds.push(e.id);
    }

    if (!summaryLines.length) {
        summaryLines.push("Hit applied (no numeric damage).");
    }

    const undo: UndoRecord = {
        actorChanges: Object.keys(update).length ? [actorUndo] : [],
        createdEffects: createdEffectIds.length ? [{ actorUuid: actor.uuid!, effectIds: createdEffectIds }] : [],
        deletedEffects: deletedEffectSnapshots.length ? [{ actorUuid: actor.uuid!, effects: deletedEffectSnapshots }] : [],
    };

    const html = `
        <div class="pl-card pl-apply-card">
            <header class="pl-card-header">
                <span class="pl-card-title">${esc(actor.name)}</span>
                <span class="pl-badge">${esc(hit.sourceName)}</span>
            </header>
            <div class="pl-card-body pl-apply-body">
                <div class="pl-apply-lines">${summaryLines.map((l) => `<div>${l}</div>`).join("")}</div>
                <button type="button" class="pl-btn pl-btn-undo" data-action="undo" title="Undo">
                    <i class="fa-solid fa-rotate-left"></i>
                </button>
            </div>
        </div>
    `;

    await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ actor: actor as never }),
        content: html,
        flags: {
            [SYSTEM_ID]: {
                undo,
                ...(hit.requesterId ? { requesterId: hit.requesterId } : {}),
            },
        },
    } as never);
}
