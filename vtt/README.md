# The Painted Lands — Foundry VTT v14 System

Foundry VTT v14 game system (`painted-lands`) for **The Painted Lands** 2d6 TTRPG, built from the rulebook in `../rulebook/`.

## Setup & Dev Loop

Run commands from `vtt/`:

```bash
npm install
npm run build        # compile TS/CSS/templates + LevelDB compendium packs (world must be closed for packs)
npm run build:code   # rebuild code + static assets only (world can stay open)
npm run link         # symlink vtt/dist -> Foundry Data/systems/painted-lands
npm run typecheck    # tsc --noEmit
npm run smoke        # headless DataModel, move-parser (all 300 moves), template, and rules checks
npm run live         # headless Chrome CDP tests against a running Painted Lands world
```

## What's Included

- **Single `character` Actor** (used for both PCs and enemies):
  - Health (`value`/`max`), Poise (`value` + automatic `preCombat` snapshot), derived AC (None 6 / Light 7 / Heavy 8 + gear + Active Effects), Accuracy & Armor Tokens (enforced cap of 3 total), Mounted toggle, Position label, 6 Vagabond Skills, 6 Weapon Skills, 2 Magic Skills, Personality Traits, and 6-hour Rest button.
- **Compendiums** (generated from `../rulebook/`):
  - `Weapon Moves` — all 300 moves (50 per weapon skill, sorted 1..50 per folder) with structured parsing for attacks, damage, accuracy mods, natural-roll Critical Strikes, token grants, poise damage, Bleed, Stun/d6 rolls, maneuvers, and AoE.
  - `Spells` — Earthcalling rituals and Spiritwresting combat spells (with spirit charging and 1/rest tracking).
  - `Sample Equipment` — starter weapons, shield, Light/Heavy armor, mount, and arrows.
- **Rolls & Chat Cards**:
  - **Vagabond Skill Tests**: Advantage (`3d6kl2`) / Neutral (`2d6`) / Disadvantage (`3d6kh2`), optional `-1` die modifier, per-die roll-under evaluation (Failure / Partial / Full Success), escalating **Poise Reroll (−5 / −10 / −15…)**, and square Undo button.
  - **Weapon Move Cards**: Advantage (`3d6kh2`) / Neutral (`2d6`) / Disadvantage (`3d6kl2`), Poise requirement warnings, automatic Poise cost/gain and token grants, collapsible dice breakdowns, natural-roll Critical Strikes, post-roll **+1 Acc** button (with Shortblades' unique ability to push into crit range), defender **+1 Arm** button (+1 AC vs. that attack), **Apply** (Shift-click to bypass AC check), and square Undo button.
- **Combat & Blind Round Planning**:
  - Poise-sorted `Combat` tracker (`Roll Initiative` syncs initiative to current Poise), pre-combat Poise snapshot/restore on combat start/end, automatic end-of-round `+5 * round` Poise ramp, start-of-turn Bleed ticks, and end-of-combat token & effect cleanup.
  - **Blind Round Planning** window (button in Combat Tracker header & sheet header): combatants secretly lock in their Move/Action (publicly broadcasting Ready + Poise), and the GM clicks **Reveal Round** to sort all actions by Poise descending and post the round table to chat.
- **Top-Right Effects Panel**: shows active buffs/conditions with hover tooltips and right-click removal.
