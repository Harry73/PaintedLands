import {
    ARMOR_TIERS,
    BASIC_ACTIONS,
    EQUIPMENT_SLOT_ORDER,
    EQUIPMENT_SLOTS,
    MAGIC_SKILL_KEYS,
    MAGIC_SKILLS,
    MAX_POISE,
    MAX_TOKENS,
    MIN_POISE,
    SYSTEM_ID,
    VAGABOND_SKILL_KEYS,
    VAGABOND_SKILLS,
    WEAPON_SKILL_KEYS,
    WEAPON_SKILLS,
    type EquipmentSlotKey,
    type MagicSkillKey,
    type VagabondSkillKey,
    type WeaponSkillKey,
} from "../config.ts";
import {
    clearCombatantPlan,
    getActorCombatPlanContext,
    submitCombatantPlan,
} from "../apps/blind-planning.ts";
import { renderNestedListHtml } from "../chat/html.ts";
import type { CharacterModel } from "../data/actor.ts";
import type { PaintedLandsEffectModel } from "../data/effect.ts";
import type { EquipmentModel, MoveModel, SpellModel } from "../data/item.ts";
import { deleteExisting } from "../documents/delete-existing.ts";
import type { PaintedLandsActor } from "../documents/actor.ts";
import { clampPoise } from "../rules/dice.ts";
import { checkMovePoiseEligibility, compareMoveItems, getGroupedActorMoves } from "../rules/moves.ts";

const { HandlebarsApplicationMixin } = foundry.applications.api;
const { ActorSheetV2 } = foundry.applications.sheets;

const TEMPLATES = `systems/${SYSTEM_ID}/templates/actor`;

type ActionHandler = (this: PaintedLandsCharacterSheet, event: PointerEvent, target: HTMLElement) => void | Promise<void>;

function summarizeMove(move: MoveModel): string {
    const a = move.automation;
    const parts: string[] = [];
    if (a.damageFormula) parts.push(`${a.damageFormula}${a.nonlethal ? " nonlethal" : ""}`);
    if (a.accuracyMod) parts.push(`${a.accuracyMod > 0 ? "+" : ""}${a.accuracyMod} hit`);
    if (a.critRules.length) {
        const minRoll = Math.min(...a.critRules.flatMap((c) => c.rolls));
        parts.push(`Crit ${minRoll}+`);
    }
    if (a.gainAccuracyTokens) parts.push(`+${a.gainAccuracyTokens} Acc`);
    if (a.gainArmorTokens) parts.push(`+${a.gainArmorTokens} Arm`);
    if (a.tokenChoice) parts.push(`+${a.tokenChoice} Token`);
    if (a.poiseDamage) parts.push(`−${a.poiseDamage} enemy Poise`);
    if (a.bleedFormula) parts.push(`Bleed ${a.bleedFormula}`);
    for (const n of a.nextAttackEffects) {
        parts.push(n.target === "self" ? `Next atk ${n.badge}` : `Target next atk ${n.badge}`);
    }
    for (const s of a.statusEffects) {
        if (!s.reminderOnly && s.badge) parts.push(s.target === "self" ? s.badge : `Target ${s.badge}`);
    }
    if (a.maneuver) parts.push(a.maneuver);
    return parts.join(" · ");
}

export class PaintedLandsCharacterSheet extends HandlebarsApplicationMixin(ActorSheetV2) {
    static override DEFAULT_OPTIONS = {
        classes: [SYSTEM_ID, "actor", "character"],
        position: { width: 820, height: 780 },
        window: { resizable: true },
        form: { submitOnChange: true },
        actions: {
            rollSkill: PaintedLandsCharacterSheet.#onRollSkill as ActionHandler,
            useMove: PaintedLandsCharacterSheet.#onUseMove as ActionHandler,
            useBasicAction: PaintedLandsCharacterSheet.#onUseBasicAction as ActionHandler,
            castSpell: PaintedLandsCharacterSheet.#onCastSpell as ActionHandler,
            chargeSpell: PaintedLandsCharacterSheet.#onChargeSpell as ActionHandler,
            planMove: PaintedLandsCharacterSheet.#onPlanMove as ActionHandler,
            planSpell: PaintedLandsCharacterSheet.#onPlanSpell as ActionHandler,
            clearPlanDraft: PaintedLandsCharacterSheet.#onClearPlanDraft as ActionHandler,
            lockInPlan: PaintedLandsCharacterSheet.#onLockInPlan as ActionHandler,
            unreadyPlan: PaintedLandsCharacterSheet.#onUnreadyPlan as ActionHandler,
            adjustToken: PaintedLandsCharacterSheet.#onAdjustToken as ActionHandler,
            nudgePoise: PaintedLandsCharacterSheet.#onNudgePoise as ActionHandler,
            takeRest: PaintedLandsCharacterSheet.#onTakeRest as ActionHandler,
            toggleEquipped: PaintedLandsCharacterSheet.#onToggleEquipped as ActionHandler,
            toggleMoveDetails: PaintedLandsCharacterSheet.#onToggleMoveDetails as ActionHandler,
            createItem: PaintedLandsCharacterSheet.#onCreateItem as ActionHandler,
            editItem: PaintedLandsCharacterSheet.#onEditItem as ActionHandler,
            deleteItem: PaintedLandsCharacterSheet.#onDeleteItem as ActionHandler,
            openCompendium: PaintedLandsCharacterSheet.#onOpenCompendium as ActionHandler,
            createEffect: PaintedLandsCharacterSheet.#onCreateEffect as ActionHandler,
            editEffect: PaintedLandsCharacterSheet.#onEditEffect as ActionHandler,
            deleteEffect: PaintedLandsCharacterSheet.#onDeleteEffect as ActionHandler,
            toggleEffect: PaintedLandsCharacterSheet.#onToggleEffect as ActionHandler,
            addTrait: PaintedLandsCharacterSheet.#onAddTrait as ActionHandler,
            removeTrait: PaintedLandsCharacterSheet.#onRemoveTrait as ActionHandler,
            addPhysicalTrait: PaintedLandsCharacterSheet.#onAddPhysicalTrait as ActionHandler,
            removePhysicalTrait: PaintedLandsCharacterSheet.#onRemovePhysicalTrait as ActionHandler,
        },
    };

    static override PARTS = {
        header: { template: `${TEMPLATES}/header.hbs` },
        tabs: { template: "templates/generic/tab-navigation.hbs" },
        actions: { template: `${TEMPLATES}/actions.hbs`, scrollable: [""] },
        skills: { template: `${TEMPLATES}/skills.hbs`, scrollable: [""] },
        moves: { template: `${TEMPLATES}/moves.hbs`, scrollable: [""] },
        equipment: { template: `${TEMPLATES}/equipment.hbs`, scrollable: [""] },
        effects: { template: `${TEMPLATES}/effects.hbs`, scrollable: [""] },
        bio: { template: `${TEMPLATES}/bio.hbs`, scrollable: [""] },
    };

    static override TABS = {
        primary: {
            tabs: [
                { id: "actions", label: "Actions" },
                { id: "skills", label: "Skills" },
                { id: "moves", label: "Moves & Spells" },
                { id: "equipment", label: "Equipment" },
                { id: "effects", label: "Effects" },
                { id: "bio", label: "Bio" },
            ],
            initial: "actions",
        },
    };

    get plActor(): PaintedLandsActor {
        return this.document as unknown as PaintedLandsActor;
    }

    #draggingItemId: string | null = null;
    #draggingMoveSkill: string | null = null;
    #dropTargetId: string | null = null;
    #dropBefore = true;
    #dragListenersBound = false;
    #planDraft: { key: string; preset: string; notes: string; dirty: boolean } | null = null;

    #draftKeyFor(combatId: string, round: number, combatantId: string): string {
        return `${combatId}:${round}:${combatantId}`;
    }

    #syncDraftForContext(planCtx: ReturnType<typeof getActorCombatPlanContext>): { preset: string; notes: string; dirty: boolean } {
        if (!planCtx || planCtx.phase !== "planning") {
            this.#planDraft = null;
            return { preset: "", notes: "", dirty: false };
        }
        const key = this.#draftKeyFor(planCtx.combat.id!, planCtx.round, planCtx.combatant.id!);
        if (!this.#planDraft || this.#planDraft.key !== key) {
            this.#planDraft = { key, preset: "", notes: "", dirty: false };
        }
        return this.#planDraft;
    }

    #clearDropIndicators(): void {
        if (!this.element) return;
        for (const el of this.element.querySelectorAll(".pl-drop-before, .pl-drop-after, .pl-dragging")) {
            el.classList.remove("pl-drop-before", "pl-drop-after", "pl-dragging");
        }
    }

    #resetDragState(): void {
        this.#clearDropIndicators();
        this.#draggingItemId = null;
        this.#draggingMoveSkill = null;
        this.#dropTargetId = null;
        this.#dropBefore = true;
    }

    protected override async _onRender(context: never, options: never): Promise<void> {
        await super._onRender(context, options);
        if (!this.#dragListenersBound) {
            this.#dragListenersBound = true;
            // Prevent Chromium/Windows from flashing the "no-drop" cursor as drag crosses child element boundaries.
            this.element.addEventListener("dragenter", (event: DragEvent) => {
                event.preventDefault();
                if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
            });
            this.element.addEventListener("dragend", () => this.#resetDragState());
        }

        // Keep sheet Planning notes input synced to local draft state without triggering form submitOnChange.
        const notesInput = this.element.querySelector<HTMLInputElement>("[data-plan-notes]");
        if (notesInput) {
            notesInput.addEventListener("change", (ev) => ev.stopPropagation());
            notesInput.addEventListener("input", () => {
                const planCtx = getActorCombatPlanContext(this.plActor as unknown as Actor.Implementation);
                if (!planCtx || planCtx.phase !== "planning") return;
                const draft = this.#syncDraftForContext(planCtx);
                draft.notes = notesInput.value;
                draft.dirty = true;
                const lockBtn = this.element.querySelector<HTMLButtonElement>('[data-action="lockInPlan"]');
                if (lockBtn) lockBtn.disabled = !draft.preset.trim() && !draft.notes.trim();
            });
            notesInput.addEventListener("keydown", (ev) => {
                if (ev.key === "Enter") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    void PaintedLandsCharacterSheet.#onLockInPlan.call(this);
                }
            });
        }
    }

    protected override async _onDragStart(event: DragEvent): Promise<void> {
        await super._onDragStart(event);
        const el = event.currentTarget as HTMLElement | null;
        const itemId = el?.dataset.itemId ?? null;
        const item = itemId ? this.plActor.items.get(itemId) : null;
        this.#draggingItemId = item?.id ?? null;
        this.#draggingMoveSkill =
            item?.type === "move" ? ((item.system as unknown as MoveModel).weaponSkill ?? null) : null;
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "copyMove";
        el?.classList.add("pl-dragging");
    }

    protected override _onDragOver(event: DragEvent): void {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        if (!this.#draggingItemId) return;

        const targetEl = event.target as HTMLElement | null;
        let row = targetEl?.closest<HTMLElement>(".pl-move-row[data-item-id], tr.draggable[data-item-id]") ?? null;

        // If the pointer is in the gap between rows inside a move list, snap to the nearest row so the line never flickers.
        if (!row) {
            const list = targetEl?.closest<HTMLElement>(".pl-move-list");
            if (list) {
                let best: { el: HTMLElement; dist: number } | null = null;
                for (const candidate of list.querySelectorAll<HTMLElement>(".pl-move-row[data-item-id]")) {
                    const rect = candidate.getBoundingClientRect();
                    const mid = rect.top + rect.height / 2;
                    const dist = Math.abs(event.clientY - mid);
                    if (!best || dist < best.dist) best = { el: candidate, dist };
                }
                row = best?.el ?? null;
            }
        }

        for (const el of this.element.querySelectorAll(".pl-drop-before, .pl-drop-after")) {
            el.classList.remove("pl-drop-before", "pl-drop-after");
        }
        if (!row) {
            this.#dropTargetId = null;
            return;
        }

        const candidateId = row.dataset.itemId ?? null;
        if (!candidateId || candidateId === this.#draggingItemId) {
            this.#dropTargetId = null;
            return;
        }
        const candidate = this.plActor.items.get(candidateId);
        if (!candidate || candidate.type !== "move") {
            this.#dropTargetId = null;
            return;
        }
        if (row.closest(".pl-move-group") && this.#draggingMoveSkill) {
            const candSkill = (candidate.system as unknown as MoveModel).weaponSkill;
            if (candSkill !== this.#draggingMoveSkill) {
                this.#dropTargetId = null;
                return;
            }
        }

        const rect = row.getBoundingClientRect();
        const before = event.clientY < rect.top + rect.height / 2;
        this.#dropTargetId = candidateId;
        this.#dropBefore = before;
        row.classList.add(before ? "pl-drop-before" : "pl-drop-after");
    }

    protected override async _prepareContext(options: never): Promise<never> {
        const context = (await super._prepareContext(options)) as unknown as Record<string, unknown>;
        const actor = this.plActor;
        const sys = actor.plSystem;

        const vagabondSkills = VAGABOND_SKILL_KEYS.map((key) => ({
            key,
            label: VAGABOND_SKILLS[key].label,
            description: VAGABOND_SKILLS[key].description,
            value: sys.skills.vagabond[key],
        }));

        const weaponSkills = WEAPON_SKILL_KEYS.map((key) => ({
            key,
            label: WEAPON_SKILLS[key].label,
            value: sys.skills.weapon[key],
        }));

        const magicSkills = MAGIC_SKILL_KEYS.map((key) => ({
            key,
            label: MAGIC_SKILLS[key].label,
            value: sys.skills.magic[key],
        }));

        const planCtx = getActorCombatPlanContext(actor as unknown as Actor.Implementation);
        const inPlanning = Boolean(planCtx && planCtx.phase === "planning");
        const inTurns = Boolean(planCtx && planCtx.phase === "turns");
        const draft = this.#syncDraftForContext(planCtx);
        const hasPendingSwap = Boolean(inPlanning && planCtx?.isReady && draft.dirty && (draft.preset || draft.notes));
        const showLockedSummary = Boolean(inPlanning && planCtx?.isReady && !hasPendingSwap);
        const activeSelectedPreset = inPlanning
            ? showLockedSummary
                ? planCtx!.lockedPreset
                : draft.preset
            : "";
        const revealedPreset = inTurns ? planCtx?.revealedPreset || planCtx?.revealedText || "" : "";

        // Moves sorted by user drag-and-drop `item.sort` (tiebreak rulebook `order`); equipped mainhand weapon's skill group comes first.
        const toMoveRow = (item: Item.Implementation) => {
            const ms = item.system as unknown as MoveModel;
            const poiseCheck = checkMovePoiseEligibility(ms, sys.poise.value);
            const name = item.name ?? "Move";
            const isLockedPlan = Boolean(showLockedSummary && planCtx?.lockedPreset === name);
            const isSelectedPlan = Boolean(inPlanning && !showLockedSummary && draft.preset === name);
            const isRevealedPlan = Boolean(inTurns && (revealedPreset === name || planCtx?.revealedText.startsWith(`${name} — `)));
            return {
                id: item.id!,
                name,
                img: item.img,
                weaponSkill: ms.weaponSkill as WeaponSkillKey,
                weaponLabel: WEAPON_SKILLS[ms.weaponSkill as WeaponSkillKey]?.label ?? ms.weaponSkill,
                order: ms.order,
                poiseRequirement: ms.poiseRequirement,
                poiseRequirementLabel: ms.poiseRequirementLabel,
                poiseCost: ms.poiseCost,
                poiseCostLabel: ms.poiseCostLabel,
                poisePositive: ms.poiseCost > 0,
                poiseNegative: ms.poiseCost < 0,
                metPoise: poiseCheck.eligible,
                poiseIneligibleReason: poiseCheck.reason,
                isLockedPlan,
                isSelectedPlan,
                isRevealedPlan,
                summary: summarizeMove(ms),
                additionalRequirements: ms.additionalRequirements.map((r) => r.trim()).filter(Boolean),
                effects: ms.effects,
                effectsHtml: renderNestedListHtml(ms.effects),
                description: ms.description,
            };
        };

        const ownedMoves = [...actor.items]
            .filter((i) => i.type === "move")
            .sort(compareMoveItems)
            .map(toMoveRow);

        const moveGroups = getGroupedActorMoves(actor as unknown as Actor.Implementation).map((g) => ({
            key: g.key,
            label: WEAPON_SKILLS[g.key].label,
            isEquipped: g.isEquipped,
            skillLevel: sys.skills.weapon[g.key],
            moves: g.moves.map(toMoveRow),
        }));

        const ownedSpells = [...actor.items]
            .filter((i) => i.type === "spell")
            .map((item) => {
                const ss = item.system as unknown as SpellModel;
                const planValue = `Cast ${item.name}`;
                return {
                    id: item.id!,
                    name: item.name,
                    img: item.img,
                    school: ss.school as MagicSkillKey,
                    schoolLabel: MAGIC_SKILLS[ss.school as MagicSkillKey]?.label ?? ss.school,
                    isSpiritwresting: ss.school === "spiritwresting",
                    charged: ss.charged,
                    capturedSpirit: ss.capturedSpirit,
                    usedThisRest: ss.usedThisRest,
                    castTime: ss.castTime,
                    spiritualRequirement: ss.spiritualRequirement,
                    options: ss.options,
                    description: ss.description,
                    isLockedPlan: Boolean(showLockedSummary && planCtx?.lockedPreset === planValue),
                    isSelectedPlan: Boolean(inPlanning && !showLockedSummary && draft.preset === planValue),
                    isRevealedPlan: Boolean(
                        inTurns && (revealedPreset === planValue || planCtx?.revealedText.startsWith(`${planValue} — `)),
                    ),
                };
            });

        const spiritwrests = ownedSpells.filter((s) => s.isSpiritwresting);

        const basicActions = BASIC_ACTIONS.map((ba) => ({
            ...ba,
            isLockedPlan: Boolean(showLockedSummary && planCtx?.lockedPreset === ba.name),
            isSelectedPlan: Boolean(inPlanning && !showLockedSummary && draft.preset === ba.name),
            isRevealedPlan: Boolean(
                inTurns && (revealedPreset === ba.name || planCtx?.revealedText.startsWith(`${ba.name} — `)),
            ),
        }));

        // Equipment grouped by slot in canonical order, showing empty slots too.
        const equipmentGroups = EQUIPMENT_SLOT_ORDER.map((slotKey) => {
            const items = [...actor.items]
                .filter((i) => i.type === "equipment" && (i.system as unknown as EquipmentModel).slot === slotKey)
                .map((item) => {
                    const eq = item.system as unknown as EquipmentModel;
                    const mods: string[] = [];
                    if (eq.weaponCategory) mods.push(WEAPON_SKILLS[eq.weaponCategory as WeaponSkillKey]?.label ?? eq.weaponCategory);
                    if (eq.isShield) mods.push("Shield");
                    if (eq.armorTier && eq.armorTier in ARMOR_TIERS) {
                        const t = ARMOR_TIERS[eq.armorTier as keyof typeof ARMOR_TIERS];
                        const details = [`AC ${t.ac}`];
                        if (t.damageReduction) details.push(`DR ${t.damageReduction}`);
                        if (t.combatStartPoiseMod) details.push(`${t.combatStartPoiseMod} Start Poise`);
                        mods.push(`${t.label} (${details.join(" · ")})`);
                    }
                    if (eq.acMod) mods.push(`${eq.acMod > 0 ? "+" : ""}${eq.acMod} AC`);
                    if (eq.damageReduction) mods.push(`DR ${eq.damageReduction}`);
                    if (eq.combatStartPoiseMod) mods.push(`${eq.combatStartPoiseMod > 0 ? "+" : ""}${eq.combatStartPoiseMod} Start Poise`);
                    if (eq.combatStartAccuracyTokens) mods.push(`+${eq.combatStartAccuracyTokens} Start Acc`);
                    if (eq.combatStartArmorTokens) mods.push(`+${eq.combatStartArmorTokens} Start Arm`);
                    if (eq.attackMod) mods.push(`${eq.attackMod > 0 ? "+" : ""}${eq.attackMod} Hit`);
                    if (eq.damageMod) mods.push(`${eq.damageMod > 0 ? "+" : ""}${eq.damageMod} Dmg`);
                    if (eq.damageDiceMod) mods.push(`${eq.damageDiceMod > 0 ? "+" : ""}${eq.damageDiceMod}D`);
                    return {
                        id: item.id!,
                        name: item.name,
                        img: item.img,
                        equipped: eq.equipped,
                        quantity: eq.quantity,
                        mods: mods.join(" · "),
                    };
                });
            return {
                slot: slotKey,
                label: EQUIPMENT_SLOTS[slotKey].label,
                equippable: EQUIPMENT_SLOTS[slotKey].maxEquipped > 0,
                items,
            };
        });

        // Effects: split direct actor effects vs equipment-transferred effects.
        const actorEffects: unknown[] = [];
        const equipmentEffects: unknown[] = [];
        for (const eff of actor.allApplicableEffects()) {
            const parent = eff.parent as Item.Implementation | null;
            const es = eff.system as unknown as PaintedLandsEffectModel;
            const row = {
                id: eff.id!,
                uuid: eff.uuid,
                name: eff.name,
                img: eff.img,
                disabled: eff.disabled,
                category: es.category || "other",
                bleedFormula: es.bleedFormula,
                endsWithCombat: es.endsWithCombat,
                summary: es.summary,
                sourceName: parent && (parent as unknown) !== actor ? parent.name : "",
                fromEquipment: parent?.documentName === "Item" && parent.type === "equipment",
            };
            if (row.fromEquipment) equipmentEffects.push(row);
            else actorEffects.push(row);
        }

        const { TextEditor } = foundry.applications.ux;
        const enrichedPhysical = await TextEditor.enrichHTML(sys.details.physicalFeatures ?? "");
        const enrichedBio = await TextEditor.enrichHTML(sys.details.biography ?? "");

        return {
            ...context,
            actor,
            system: sys,
            hasPreCombat: sys.poise.preCombat !== null && sys.poise.preCombat !== undefined,
            minPoise: MIN_POISE,
            maxPoise: MAX_POISE,
            editable: this.isEditable,
            maxTokens: MAX_TOKENS,
            canAddToken: sys.totalTokens < MAX_TOKENS,
            hasCombat: Boolean(game.combat),
            inPlanning,
            planRound: planCtx?.round ?? 1,
            planIsReady: Boolean(planCtx?.isReady),
            planShowLocked: showLockedSummary,
            planLockedText: planCtx?.lockedText || (planCtx?.isReady ? "Action locked in" : ""),
            planDraftPreset: activeSelectedPreset,
            planDraftNotes: draft.notes,
            planCanLockIn: Boolean(draft.preset.trim() || draft.notes.trim()),
            planRevealedText: inTurns ? planCtx?.revealedText ?? "" : "",
            effectiveArmorLabel: ARMOR_TIERS[sys.effectiveArmorTier]?.label ?? "No Armor",
            vagabondSkills,
            weaponSkills,
            magicSkills,
            moveGroups,
            ownedMoves,
            ownedSpells,
            spiritwrests,
            basicActions,
            equipmentGroups,
            actorEffects,
            equipmentEffects,
            traits: sys.details.traits,
            physicalTraits: sys.details.physicalTraits,
            enrichedPhysical,
            enrichedBio,
        } as never;
    }

    protected override async _preparePartContext(partId: string, context: never, options: never): Promise<never> {
        const partContext = (await super._preparePartContext(partId, context, options)) as unknown as Record<string, unknown>;
        const tabs = partContext.tabs as Record<string, unknown> | undefined;
        if (tabs && partId in tabs) partContext.tab = tabs[partId];
        return partContext as never;
    }

    protected override async _onDropItem(event: DragEvent, item: Item.Implementation): Promise<Item.Implementation | null> {
        const actor = this.plActor;
        if ((item.parent as unknown) === actor) return super._onDropItem(event, item);

        if (item.type === "move") {
            const skill = (item.system as unknown as MoveModel).weaponSkill;
            const dup = actor.items.some(
                (i) => i.type === "move" && i.name === item.name && (i.system as unknown as MoveModel).weaponSkill === skill,
            );
            if (dup) {
                ui.notifications?.info(`${actor.name} already has the move "${item.name}".`);
                return null;
            }
        }
        if (item.type === "spell") {
            const school = (item.system as unknown as SpellModel).school;
            const dup = actor.items.some(
                (i) => i.type === "spell" && i.name === item.name && (i.system as unknown as SpellModel).school === school,
            );
            if (dup) {
                ui.notifications?.info(`${actor.name} already knows the spell "${item.name}".`);
                return null;
            }
        }
        return super._onDropItem(event, item);
    }

    /** Sort sibling move rows using the exact horizontal drop-indicator position (before/after). */
    protected override _onSortItem(event: DragEvent, item: Item.Implementation): Promise<Item.Implementation[]> | void {
        const directTarget = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-item-id]");
        const targetId = this.#dropTargetId ?? directTarget?.dataset.itemId ?? null;
        const sortBefore = this.#dropTargetId ? this.#dropBefore : undefined;
        const targetEl =
            (targetId ? this.element.querySelector<HTMLElement>(`.tab.active [data-item-id="${targetId}"]`) : null) ??
            directTarget;
        this.#resetDragState();

        if (!targetId || !targetEl || targetId === item.id) return;
        const source = this.plActor.items.get(item.id!);
        const target = this.plActor.items.get(targetId);
        if (!source || !target || target.type !== source.type) return;
        if (source.type === "move" && targetEl.closest(".pl-move-group")) {
            const srcSkill = (source.system as unknown as MoveModel).weaponSkill;
            const tgtSkill = (target.system as unknown as MoveModel).weaponSkill;
            if (srcSkill !== tgtSkill) return;
        }

        const siblings: Item.Implementation[] = [];
        const container = targetEl.parentElement;
        if (!container) return;
        for (const child of container.children) {
            const sid = (child as HTMLElement).dataset?.itemId;
            if (sid && sid !== source.id) {
                const sib = this.plActor.items.get(sid);
                if (sib) siblings.push(sib as Item.Implementation);
            }
        }

        const sortUpdates = foundry.utils.performIntegerSort(source as never, {
            target: target as never,
            siblings: siblings as never,
            ...(sortBefore !== undefined ? { sortBefore } : {}),
        });
        const updateData = sortUpdates.map((u) => ({
            ...(u.update as Record<string, unknown>),
            _id: (u.target as unknown as { _id: string })._id,
        }));
        return this.plActor.updateEmbeddedDocuments("Item", updateData as never) as unknown as Promise<Item.Implementation[]>;
    }

    /* -------------------------------------------- */
    /*  Actions                                     */
    /* -------------------------------------------- */

    static async #onRollSkill(this: PaintedLandsCharacterSheet, event: PointerEvent, target: HTMLElement): Promise<void> {
        const key = target.dataset.skill as VagabondSkillKey | undefined;
        if (!key) return;
        await this.plActor.rollVagabondSkill(key, { skipDialog: event.shiftKey });
    }

    static async #onUseMove(this: PaintedLandsCharacterSheet, event: PointerEvent, target: HTMLElement): Promise<void> {
        const id = target.closest<HTMLElement>("[data-item-id]")?.dataset.itemId ?? target.dataset.itemId;
        const item = id ? this.plActor.items.get(id) : null;
        if (!item) return;
        await this.plActor.useMove(item as Item.Implementation, { skipDialog: event.shiftKey });
    }

    static async #onUseBasicAction(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const actionId = target.dataset.actionId;
        if (!actionId) return;
        const planCtx = getActorCombatPlanContext(this.plActor as unknown as Actor.Implementation);
        if (planCtx && planCtx.phase === "planning") {
            const action = BASIC_ACTIONS.find((a) => a.id === actionId);
            if (!action) return;
            const draft = this.#syncDraftForContext(planCtx);
            const alreadySelected = (!planCtx.isReady || draft.dirty) && draft.preset === action.name;
            draft.preset = alreadySelected ? "" : action.name;
            draft.dirty = true;
            void this.render({ parts: ["actions"] } as never);
            return;
        }
        await this.plActor.useBasicAction(actionId);
    }

    static #onPlanMove(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): void {
        const planCtx = getActorCombatPlanContext(this.plActor as unknown as Actor.Implementation);
        if (!planCtx || planCtx.phase !== "planning") return;
        const id = target.closest<HTMLElement>("[data-item-id]")?.dataset.itemId ?? target.dataset.itemId;
        const item = id ? this.plActor.items.get(id) : null;
        if (!item) return;
        const ms = item.system as unknown as MoveModel;
        const check = checkMovePoiseEligibility(ms, this.plActor.plSystem.poise.value);
        if (!check.eligible) {
            ui.notifications?.warn(`${item.name} is unavailable (${check.reason}).`);
            return;
        }
        const draft = this.#syncDraftForContext(planCtx);
        const name = item.name ?? "Move";
        const alreadySelected = (!planCtx.isReady || draft.dirty) && draft.preset === name;
        draft.preset = alreadySelected ? "" : name;
        draft.dirty = true;
        void this.render({ parts: ["actions"] } as never);
    }

    static #onPlanSpell(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): void {
        const planCtx = getActorCombatPlanContext(this.plActor as unknown as Actor.Implementation);
        if (!planCtx || planCtx.phase !== "planning") return;
        const id = target.closest<HTMLElement>("[data-item-id]")?.dataset.itemId ?? target.dataset.itemId;
        const item = id ? this.plActor.items.get(id) : null;
        if (!item) return;
        const draft = this.#syncDraftForContext(planCtx);
        const name = `Cast ${item.name}`;
        const alreadySelected = (!planCtx.isReady || draft.dirty) && draft.preset === name;
        draft.preset = alreadySelected ? "" : name;
        draft.dirty = true;
        void this.render({ parts: ["actions"] } as never);
    }

    static #onClearPlanDraft(this: PaintedLandsCharacterSheet): void {
        const planCtx = getActorCombatPlanContext(this.plActor as unknown as Actor.Implementation);
        if (!planCtx || planCtx.phase !== "planning") return;
        const draft = this.#syncDraftForContext(planCtx);
        draft.preset = "";
        draft.dirty = true;
        void this.render({ parts: ["actions"] } as never);
    }

    static async #onLockInPlan(this: PaintedLandsCharacterSheet): Promise<void> {
        const planCtx = getActorCombatPlanContext(this.plActor as unknown as Actor.Implementation);
        if (!planCtx || planCtx.phase !== "planning") return;
        const draft = this.#syncDraftForContext(planCtx);
        const notesInput = this.element?.querySelector<HTMLInputElement>("[data-plan-notes]");
        const notes = notesInput ? notesInput.value : draft.notes;
        const ok = await submitCombatantPlan(planCtx.combat, planCtx.combatant, draft.preset, notes);
        if (ok) {
            draft.notes = notes;
            draft.dirty = false;
            void this.render({ parts: ["actions"] } as never);
        }
    }

    static async #onUnreadyPlan(this: PaintedLandsCharacterSheet): Promise<void> {
        const planCtx = getActorCombatPlanContext(this.plActor as unknown as Actor.Implementation);
        if (!planCtx || planCtx.phase !== "planning") return;
        const draft = this.#syncDraftForContext(planCtx);
        // Preserve previous locked selection in the draft so the player can tweak or switch easily.
        if (planCtx.lockedPreset) {
            draft.preset = planCtx.lockedPreset;
            draft.notes = planCtx.lockedText.startsWith(`${planCtx.lockedPreset} — `)
                ? planCtx.lockedText.slice(planCtx.lockedPreset.length + 3)
                : "";
        } else if (planCtx.lockedText) {
            draft.preset = "";
            draft.notes = planCtx.lockedText;
        }
        draft.dirty = true;
        await clearCombatantPlan(planCtx.combat, planCtx.combatant);
        void this.render({ parts: ["actions"] } as never);
    }

    static async #onCastSpell(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const id = target.closest<HTMLElement>("[data-item-id]")?.dataset.itemId ?? target.dataset.itemId;
        const item = id ? this.plActor.items.get(id) : null;
        if (!item) return;
        await this.plActor.castSpell(item as Item.Implementation);
    }

    static async #onChargeSpell(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const id = target.closest<HTMLElement>("[data-item-id]")?.dataset.itemId ?? target.dataset.itemId;
        const item = id ? this.plActor.items.get(id) : null;
        if (!item) return;
        await this.plActor.chargeSpell(item as Item.Implementation);
    }

    static async #onAdjustToken(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const kind = target.dataset.tokenKind;
        const delta = Number.parseInt(target.dataset.delta ?? "0", 10) || 0;
        if (kind === "accuracy") await this.plActor.adjustTokens(delta, 0);
        else if (kind === "armor") await this.plActor.adjustTokens(0, delta);
    }

    static async #onNudgePoise(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const delta = Number.parseInt(target.dataset.delta ?? "0", 10) || 0;
        const cur = this.plActor.plSystem.poise.value;
        await this.plActor.update({ "system.poise.value": clampPoise(cur + delta) } as never);
    }

    static async #onTakeRest(this: PaintedLandsCharacterSheet): Promise<void> {
        await this.plActor.takeRest();
    }

    static async #onToggleEquipped(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const id = target.closest<HTMLElement>("[data-item-id]")?.dataset.itemId;
        const item = id ? this.plActor.items.get(id) : null;
        if (!item) return;
        await this.plActor.toggleEquipment(item as Item.Implementation);
    }

    static #onToggleMoveDetails(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): void {
        const row = target.closest<HTMLElement>(".pl-move-row");
        const details = row?.querySelector<HTMLElement>(".pl-move-expand");
        if (details) details.hidden = !details.hidden;
    }

    static async #onCreateItem(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const type = target.dataset.type ?? "equipment";
        const slot = target.dataset.slot as EquipmentSlotKey | undefined;
        const name = type === "move" ? "New Move" : type === "spell" ? "New Spell" : "New Equipment";
        const system: Record<string, unknown> = slot ? { slot } : {};
        const created = (await this.plActor.createEmbeddedDocuments("Item", [{ name, type, system }] as never)) as Item.Implementation[];
        void created[0]?.sheet?.render(true);
    }

    static #onEditItem(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): void {
        const id = target.closest<HTMLElement>("[data-item-id]")?.dataset.itemId;
        const item = id ? this.plActor.items.get(id) : null;
        void item?.sheet?.render(true);
    }

    static async #onDeleteItem(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const id = target.closest<HTMLElement>("[data-item-id]")?.dataset.itemId;
        if (!id) return;
        await this.plActor.deleteEmbeddedDocuments("Item", [id] as never);
    }

    static #onOpenCompendium(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): void {
        const packName = target.dataset.pack;
        if (!packName) return;
        const pack = game.packs?.get(`${SYSTEM_ID}.${packName}`);
        void pack?.render(true);
    }

    static async #onCreateEffect(this: PaintedLandsCharacterSheet): Promise<void> {
        const created = (await this.plActor.createEmbeddedDocuments("ActiveEffect", [
            {
                name: "New Effect",
                img: "icons/svg/aura.svg",
                system: { category: "buff", endsWithCombat: false, bleedFormula: "", summary: "" },
            },
        ] as never)) as ActiveEffect.Implementation[];
        void created[0]?.sheet?.render(true);
    }

    static #onEditEffect(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): void {
        const uuid = target.closest<HTMLElement>("[data-effect-uuid]")?.dataset.effectUuid;
        const effect = uuid ? (fromUuidSync(uuid) as ActiveEffect.Implementation | null) : null;
        void effect?.sheet?.render(true);
    }

    static async #onDeleteEffect(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const id = target.closest<HTMLElement>("[data-effect-id]")?.dataset.effectId;
        if (!id) return;
        await deleteExisting(this.plActor, "ActiveEffect", [id]);
    }

    static async #onToggleEffect(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const uuid = target.closest<HTMLElement>("[data-effect-uuid]")?.dataset.effectUuid;
        const effect = uuid ? (fromUuidSync(uuid) as ActiveEffect.Implementation | null) : null;
        if (!effect) return;
        await effect.update({ disabled: !effect.disabled } as never);
    }

    static async #onAddTrait(this: PaintedLandsCharacterSheet): Promise<void> {
        const traits = [...this.plActor.plSystem.details.traits, { text: "", landRelated: false, permanence: "mutable" }];
        await this.plActor.update({ "system.details.traits": traits } as never);
    }

    static async #onRemoveTrait(this: PaintedLandsCharacterSheet, _event: PointerEvent, target: HTMLElement): Promise<void> {
        const index = Number.parseInt(target.dataset.index ?? "-1", 10);
        if (index < 0) return;
        const traits = this.plActor.plSystem.details.traits.filter((_, i) => i !== index);
        await this.plActor.update({ "system.details.traits": traits } as never);
    }

    static async #onAddPhysicalTrait(this: PaintedLandsCharacterSheet): Promise<void> {
        const physicalTraits = [
            ...this.plActor.plSystem.details.physicalTraits,
            { text: "", permanence: "mutable" },
        ];
        await this.plActor.update({ "system.details.physicalTraits": physicalTraits } as never);
    }

    static async #onRemovePhysicalTrait(
        this: PaintedLandsCharacterSheet,
        _event: PointerEvent,
        target: HTMLElement,
    ): Promise<void> {
        const index = Number.parseInt(target.dataset.index ?? "-1", 10);
        if (index < 0) return;
        const physicalTraits = this.plActor.plSystem.details.physicalTraits.filter((_, i) => i !== index);
        await this.plActor.update({ "system.details.physicalTraits": physicalTraits } as never);
    }
}
