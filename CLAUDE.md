# Hivemind fork: code map

Screeps bot in TypeScript (fork of Mirroar/hivemind), run on shard3 with a 20 CPU cap.
Read this instead of searching for where things live.

## Commands

- `npm run validate`: typecheck, lint on changed lines, unit tests, build, and the scenarios that the
  change needs (`-- --all` for every one). Prints one line per step and the scenario JSON; full output
  goes to `validate.log`.
- `npm run typecheck`, `npm run lint:changed`, `npm run build` (writes `dist/main.js`).
- Lint is xo; only changed lines must pass. Style: tabs, single quotes, `_` lodash global.

## How the bot runs

- `src/main.ts`: `BotKernel.loop()` each tick. `hivemind.runProcess(id, Class, {interval, priority, ...})`
  schedules processes; `interval` is ticks between runs, throttled further when the bucket is low.
- `src/hivemind.ts`: process runner, logging (`hivemind.log(channel, room).debug/info/error`),
  `hivemind.settings.get('name')`, CPU throttling.
- Settings: defaults in `src/settings.default.ts` (typed in `settings-manager.ts`), our overrides in
  `src/settings.local.ts`. Prefer a setting over a code change when tuning.
- Stats: `src/utils/export-stats.ts` writes `Memory.stats` every tick.

## Where things are

| Area | Files |
|---|---|
| Room economy, building, structures | `room/room-manager.ts`, `prototype/room.structures.ts`, `prototype/room.resources.ts` |
| Room layout planner | `room/planner/*` (`variation-generator.ts` picks the core, `variation-builder.ts` places structures) |
| Owned-room processes | `process/rooms/owned/*` (defense, labs, links, factory, spawns), `process/rooms/owned.ts` |
| Defence | `room-defense.ts`, `process/rooms/owned/defense.ts`, `creep/combat-manager.ts`, `role/brawler.ts`, `role/guardian.ts` |
| Hostile detection and intel | `prototype/room.intel.ts`, `room-intel.ts`, `process/rooms/intel.ts`, `player-intel*.ts` |
| Expansion and scouting | `process/strategy/expand.ts`, `process/strategy/scout.ts`, `role/scout.ts`, `role/claimer.ts` |
| Remote mining | `operation/remote-mining.ts`, `spawn-role/remote-mining.ts`, `role/harvester.remote.ts`, `role/hauler.relay.ts` |
| Spawning | `spawn-manager.ts`, `spawn-role/*` (one file per role: decides when and what body to spawn) |
| Creep behaviour | `role/*` (one file per role), `creep-manager.ts`, `creep/body-builder.ts` |
| Movement and pathing | `prototype/creep.movement.ts`, `creep/traffic-manager.ts`, `utils/nav-mesh.ts`, `utils/cost-matrix.ts` |
| Squads | `manager.squad.ts`, `squad.ts`, `spawn-role/squad.ts` (used for expansion support only) |
| Trade, terminals, factory | `process/trade.ts`, `trade-route.ts`, `factory-manager.ts`, `process/resources.ts` |
| Power, deposits | `process/strategy/power.ts`, `process/strategy/deposits.ts`, `process/power-creeps/*` |
| Allies and enemies | `relations.ts` + `src/relations.local.ts` (ours) |
| Caching and memory | `utils/cache.ts` (`cache.inHeap`, `cache.inObject`), `utils/segmented-memory.ts`, `utils/serialization.ts` |
| Game API types | `src/index.d.ts` (engine 4.3.x; the live server runs 4.4.x) |

## Tests

- Unit tests: `node --test 'test/unit/*.test.mjs'` (Node 24 runs the `.ts` imports directly; files that
  use bare imports load the source through `typescript` with stubs).
- Scenario: `test/scenario/run.js` runs `dist/main.js` on a local engine (4.3.4) for 1,500 ticks and
  fails on errors, bucket < 1000, no creeps, RCL < 2 or missing stats. Baseline about RCL 2,
  16 creeps. avgCpu is report only: it depends on how busy the machine is.
- `test/scenario/movement.js`: basic creep movement (around walls, past a blocking creep, to another room,
  unreachable target). About a minute. It and `run.js` run on every code change; attack and raid scenarios
  only when their area changes (`scripts/select-scenarios.mjs`). CI and releases run all of them.
- `test/scenario/stuck.js`: two creeps whose target is walled in behind a standing creep have to do something
  else within 100 ticks (the rescue in `utils/creep-progress.ts`).
