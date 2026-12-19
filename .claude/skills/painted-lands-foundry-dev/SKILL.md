---
name: painted-lands-foundry-dev
description: Develop, update, and test The Painted Lands game system for Foundry VTT v14 (vtt/). Use for any work on the system — data models, move parsing, status effects, combat phases and blind planning, two-step attack/damage chat cards, character/item sheets, compendiums, and testing (tsc, headless smoke tests, live Chrome CDP tests).
---

# The Painted Lands on Foundry VTT v14

The Painted Lands is a 2d6 TTRPG built around Health, Poise, and blind simultaneous round planning. `vtt/` implements the system (`painted-lands`) for Foundry VTT v14 in TypeScript + Vite. It is tested and played on both macOS and Windows.

## Where things are

| What | Where |
|---|---|
| Repo | `.` (remote `Harry73/PaintedLands`, branch `master`) |
| Foundry system | `vtt/` (run `npm` commands here). `src/` TypeScript, `static/` templates/CSS/`system.json`, `scripts/` tooling |
| Rules source of truth | `rulebook/` (`system_basics.html`, `skills.html`, `character_creation.html`, `*_moveset.json`, `*_spellbook.html`) |
| Old Roll20 reference | `api_scripts/painted_lands.js`, `character_sheet/PaintedLands.html` |
| Foundry install (readable source) | `/Applications/Foundry Virtual Tabletop.app/Contents/Resources/app` (`client/`, `common/`) |
| Foundry data | `~/Library/Application Support/FoundryVTT/Data` (macOS) or `%LOCALAPPDATA%/FoundryVTT/Data` (Windows) |
| Design references | `../pf2e` (PF2e UI/flow), `../barbs/vtt` (shared Foundry v14 patterns) |

`vtt/dist` is linked into Foundry's `Data/systems/painted-lands` by `npm run link` (symlink on macOS, directory junction on Windows), so builds are live in Foundry immediately.

## Dev loop

```bash
cd vtt
npx tsc --noEmit          # typecheck src/ and scripts/ — check exit code!
npm run build:code        # Vite bundle + templates + CSS + system.json (safe while world is open)
npm run build             # build:code + compendium packs (skips unchanged packs via .sha256 stamps)
npm run packs -- --force  # force-recompile all LevelDB packs (world must be CLOSED)
npm run smoke             # headless DataModel / parser / template / rules tests (~1s)
npm run live              # headless Chrome CDP end-to-end tests against a running world
```

Reloading in Foundry after a build:
- JS / Handlebars templates → **F5**
- CSS → **Ctrl/Cmd+Shift+R**
- `system.json` or newly rebuilt packs → **restart the world**

Note on `npm run build` & LevelDB locks: Foundry holds an exclusive LevelDB `LOCK` on `dist/packs/*` while a world is open. `scripts/build-packs.ts` hashes each pack's generated docs into `build/packs/<pack>.sha256` and skips unchanged packs without touching LevelDB. After one build with the world closed to create the stamps, `npm run build` works with a world running unless rulebook/compendium data actually changed. Note that `MoveModel` parses rulebook `effects` dynamically in `prepareDerivedData()`, so parser/automation updates do **not** require rebuilding packs.

## Architecture in one screen

- **Entry & config** (`src/painted-lands.ts`, `src/config.ts`): registers `PaintedLandsActor`, `PaintedLandsCombat`, DataModels, sheets, `CONFIG.Token.barConfig` (red Health bar 1, blue Poise bar 2), `CONFIG.Actor.trackableAttributes`, `EffectsPanel`, socket relay, single-slot equip hook, and Poise-threshold expiry hook.
- **Single Actor type (`character`)** (`src/data/actor.ts`, `src/documents/actor.ts`): shared by PCs and enemies. Tracks `health`, `poise` (`0..100` clamped, `max = 100` derived for token bar 2, `preCombat` snapshot), `tokens` (`accuracy` + `armor`, shared cap `MAX_TOKENS = 3`), 6 Vagabond / 6 Weapon / 2 Magic skills, and Bio (`traits` + `physicalTraits`, each `mutable` or `permanent`). AC, Hit DR, and combat-start Poise/Token modifiers derive solely from equipped items (armor comes from the `armor` slot, defaulting to No Armor / AC 6) plus Active Effect bonuses.
- **Items** (`src/data/item.ts`, `src/rules/moves.ts`): `move` (dynamically parsed by `src/rules/move-parser.ts`), `equipment` (single-slot enforcement on `mainhand`, `offhand`, `armor`, `mount`, `ammunition`), and `spell` (`earthcalling` / `spiritwresting`). Shared `getGroupedActorMoves` and `checkMovePoiseEligibility` keep Character Sheet ordering (drag-and-drop `item.sort`, tiebreak rulebook `order`) and Poise gating in sync with Blind Planning.
- **3-Phase Combat & Blind Planning** (`src/documents/combat.ts`, `src/apps/blind-planning.ts`):
  1. **Planning** (`turn: null`, `phase: "planning"`): nobody's turn yet. Players/GM pick and lock in actions either right from the Character Sheet Actions tab (swaps `Use` → `Plan` with top banner + inline notes + green `Lock In` / `Unready`) or via per-combatant `Plan` / `Ready` buttons in the Combat Tracker (focused `480px` popup). Secret actions live in GM-only `user` setting `secretPlans`; public `readyList` holds only `{ combatantId, name, poise }[]`.
  2. **Turn Order** (`turn: 0..last`, `phase: "turns"`): entered when GM clicks **Reveal & Start** (posts Poise-sorted action table, saves `revealedPlans` for sheet `Planned` chips, syncs Poise, starts turn 0) or Next Turn. Start of turn expires `expiresOnTurnStart` effects and ticks Bleed. When the last combatant ends their turn (including non-GM players via `finishRound` socket relay), the round transitions to Between Rounds.
  3. **Between Rounds** (`turn: null`, `phase: "between"`): applies `+5 * round` Poise ramp (clamped `0..100`, guarded by `lastRampRound`), ticks end-of-round DoTs (Serrated Cleave), and expires `expiresAtEndOfRound` effects — without re-rolling initiatives yet so the GM can adjust Poise before clicking **Open Round N+1 Planning**.
- **Two-step Attack → Damage & Vagabond Rolls** (`src/rolls/move.ts`, `src/rolls/skill.ts`, `src/rolls/spell.ts`, `src/chat/card.ts`):
  - **Vagabond tests**: 2d6 roll-under per die (Adv `3d6kl2`, Disadv `3d6kh2`, optional `−1` die mod), escalating Poise rerolls (`5 → 10 → 15…`) blocked if `poise < cost` without locking the card, parent card locked once rerolled, Undo restores Poise and unlocks parent.
  - **Weapon Moves**: Step 1 posts the **Attack Card** (attack roll only, live target `HIT` / `CRIT HIT` / `MISS` verdicts without printing target AC, post-roll `+1 Acc` / `+1 Arm` serialized per message via GM socket, and a **Damage** button). Step 2 clicks **Damage** to roll damage + crits + on-hit d6 and posts a **Damage Card** with **Apply**, **`½`**, and **`2×`** buttons.
  - **Apply & Undo** (`src/effects/apply.ts`, `src/chat/undo.ts`): `applyHitToActor` automatically applies Adamantium Armor (negates crit), Guard (halves hit), Heavy Armor DR (2, shown in hover tooltip, bypassed by DoTs), Stillness (`expiresOnDamage`), and inflicted statuses/reminders, posting a compact single-row card with inline square Undo. Undo reverses exact clamped deltas (`actorChanges`), deletes `createdEffects`, and restores `deletedEffects`.
- **Status Effects & Top-Right Panel** (`src/data/effect.ts`, `src/apps/effects-panel.ts`):
  - **Automated effects** render full-color (green buff / red condition border) sorted at top.
  - **Reminder-only effects** (`reminderOnly: true`, covering time-bound Tier 2/3 table-adjudicated rules) render grayscale with dashed gray border and tooltip noting *"Reminder only (apply manually)"*, while still auto-expiring at their round/turn/Poise window.
- **Socket relay** (`src/socket.ts`): "table of friends" trust model — relays `hit`, `recovery`, `undo`, `deleteEffect`, `planSubmit`, `planClear`, `spendCardAccuracyToken`, `spendCardArmorToken`, and `finishRound` to `game.users.activeGM`.

## Settled rules & UI conventions

- **Poise bounds**: strictly `0..100` (`MIN_POISE` / `MAX_POISE`). Always compute `next = clampPoise(...)` and store `actualDelta = next - prev` in `UndoRecord` so Undo across clamps restores the exact prior Poise.
- **Advantage / Disadvantage**: single level max — Attack: `3d6kh2` / `3d6kl2`; Vagabond: `3d6kl2` / `3d6kh2`.
- **Tokens**: shared cap of 3 (`accuracy + armor <= 3`), cleared on combat end. Shield gives `+1` Armor Token at combat start (not `+1 AC`).
- **Armor**: comes solely from the equipped item in the `armor` slot (`Light`: AC 7, `−10` start Poise; `Heavy`: AC 8, `−15` start Poise, `DR 2`). No Base Armor selector.
- **Hidden AC**: check AC internally for verdicts, never print the target's AC value on chat cards. Apply Damage cards omit `Health A → B` and put DR math in `data-tooltip`.
- **Position / Mounted**: handled manually by players (no Position/Mounted controls on sheet header).
- **Shortblades crit-tier upgrades**: apply only incremental Poise differences when tokens cross tiers (e.g. Knife Juggling). Conditional `"…following:"` crit blocks stay in `notes` instead of firing unconditionally.

## Foundry v14 traps (each one bit this repo)

- **Flags expand dotted keys.** Never use UUIDs as object keys in flags — use `[uuid, ...]` tuples or arrays of objects (`armorTokenSpends`, `targets`, `actorChanges`). `smoke.ts` has a positive control for this.
- **`Combat` `turn: null` quirks.** Foundry core's `#triggerTurnEvents` checks `previous.turn < current.turn`; in JS `null < 0` is `false`, so leaving Planning (`turn: null`) for `turn: 0` skips `_onStartTurn`. `PaintedLandsCombat#_manageTurnEvents` invokes `_onStartTurn` explicitly on that transition, and `_onStartTurn` ignores `this.turn === null || context?.skipped` so Bleed doesn't tick during Planning.
- **`BaseCombat.#canUpdate` player permissions.** Non-GM players may only update `["_id", "round", "turn", "combatants"]` (never `flags` or enemy actors). Ending the last turn of a round therefore relays `finishRound` to the active GM via `socket.ts`.
- **Never delete embedded documents twice.** Always use `deleteExisting(parent, type, ids)` (`src/documents/delete-existing.ts`) in cleanup/expiry/undo paths.
- **Foundry strips `hidden` attributes in chat HTML.** Toggle `.pl-collapsed` instead of `[hidden]` on chat cards.
- **Foundry default `button` sets `justify-content: center`.** Multi-line left-aligned buttons (like `.pl-basic-btn`) need explicit `justify-content: flex-start`.
- **CSS variables scoped to `.painted-lands` don't apply in `#combat` or `DialogV2`.** Pass `classes: [SYSTEM_ID]` on dialogs and provide hex fallbacks on shared button/badge classes (`.pl-btn-use`, `.pl-badge-gain`, `.pl-badge-cost`).
- **EffectsPanel positioning.** `#ui-right-column-1` needs `position: relative` and `#painted-lands-effects-panel` needs `position: absolute; top: 1rem; right: 0;` to sit flush against the right sidebar.
- **HTML5 drag-and-drop cursor flicker on Chromium/Windows.** Foundry's `DragDrop` does not call `preventDefault()` on `dragenter` or set `dropEffect = "move"`. Bind `dragenter` once on the sheet's persistent outer element (`#dragListenersBound`) alongside `_onDragOver`.
- **ActorSheetV2 `submitOnChange: true`.** Any `<input name="...">` inside the sheet form triggers `actor.update`. For local UI inputs (like Planning notes), omit `name` and use a `data-*` attribute + `change` `stopPropagation()`.
- **Chat card HTML is a string.** Always escape dynamic text with `esc()` (`src/chat/html.ts`) at render time.
- **Use-before-define.** `smoke.ts` runs `scripts/use-before-define.ts` over `src/` because `tsc` won't catch a `const` read inside a callback before initialization.

## Testing

1. **Typecheck**: `npx tsc --noEmit` (must exit 0).
2. **Headless smoke** (`npm run smoke`): loads Foundry's real `common/server.mjs` + system modules via Vite SSR. Checks use-before-define, all 11 Handlebars templates, DataModels, Poise clamping, token math, dice/crit/move-eligibility rules, all 300 rulebook moves (including all 11 next-attack effects, 15 automated statuses, reminders, and conditional-crit blocks), flag dot-safety positive control, and HTML escaping.
3. **Live CDP tests** (`npm run live`): drives headless Chrome against a running Foundry world (`curl -s localhost:30000/api/status`, optional `FOUNDRY_USER=gm3`). Fixtures clean up **only** documents they create — never delete unrelated world combats or actors. Run with `FOUNDRY_USER=<gm>` if another GM tab is open, and hard-refresh open GM tabs so old combat hooks don't race the test.
