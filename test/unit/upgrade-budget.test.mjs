import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const constants = ['WORK', 'CARRY', 'MOVE', 'TOUGH', 'ATTACK', 'RANGED_ATTACK', 'HEAL', 'RESOURCE_ENERGY', 'FIND_MY_CONSTRUCTION_SITES'];
const values = list => Object.values(list ?? {});
Object.assign(globalThis, Object.fromEntries(constants.map(name => [name, name.toLowerCase()])), {
	MAX_CREEP_SIZE: 50,
	CONTROLLER_MAX_UPGRADE_PER_TICK: 15,
	CONTROLLER_DOWNGRADE: {3: 20_000, 4: 40_000, 5: 80_000, 6: 120_000, 7: 150_000, 8: 200_000},
	BODYPART_COST: {work: 100, carry: 50, move: 50},
	Game: {time: 1000, cpu: {bucket: 10_000}, operationsByType: {mining: {}}},
	Memory: {},
	_: {
		filter: (list, predicate) => values(list).filter(predicate ?? Boolean),
		keys: object => Object.keys(object ?? {}),
		size: list => values(list).length,
		sum: (list, iteratee) => values(list).reduce((total, item, i) => total + (iteratee ? iteratee(item, i) : item), 0),
	},
});

let funnelTarget = null;
const stubs = {
	hivemind: {default: {log: () => ({info() {}}), settings: {get: () => 100_000}}},
	'excess-energy-balancer': {default: {maySpendEnergyOnGpl: () => true}},
	'utils/container': {default: {get: () => ({isFunnelingElsewhere: room => Boolean(room.terminal && funnelTarget && room.name !== funnelTarget), isFunnelingTo: name => name === funnelTarget})}},
	'room-defense': {ENEMY_STRENGTH_NONE: 0, ENEMY_STRENGTH_NORMAL: 2},
	'role/role': {default: class {}},
	'role/transporter': {default: class {}},
	'utils/cache': {default: {inObject: (object, key, maxAge, callback) => callback()}},
	'spawn-role/spawn-role': {default: class {
		cacheEmptySpawnOptionsFor(room, ttl, callback) {
			return callback();
		}

		getEnergyLimit(option, defaultLimit) {
			return defaultLimit;
		}
	}},
};

function load(path) {
	const source = readFileSync(new URL(`../../src/${path}.ts`, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {}, module, module.exports);
	return module.exports;
}

stubs['utils/upgrade-budget'] = load('utils/upgrade-budget');
stubs['creep/body-builder'] = load('creep/body-builder');
const {sampleUpgradeSurplus, getWantedUpgradeParts, mayUpgrade, getAllowedWork, WORK_SURPLUS} = stubs['utils/upgrade-budget'];
const UpgraderSpawnRole = load('spawn-role/upgrader').default;
const BuilderRole = load('role/builder').default;
const UpgraderRole = load('role/upgrader').default;

const RESERVES = {4: 20_000, 5: 20_000, 6: 35_000, 7: 75_000};

const creep = (workParts, extra) => ({getActiveBodyparts: () => workParts, body: [], memory: {}, heapMemory: {}, ...extra});

function makeRoom({level = 4, stored = RESERVES[level], surplus = 20, upgraders = [], enemies = 0, cooldown = false, remote = false, weakCore = false, ticksToDowngrade = CONTROLLER_DOWNGRADE[level]} = {}) {
	Game.operationsByType.mining = {'mine:W2N1': {isUnderAttack: () => remote}};

	return {
		name: 'W1N1',
		memory: {controllerContainer: 'container', upgradeBudget: {surplus}},
		controller: {level, ticksToDowngrade, progress: 0, progressTotal: 100_000},
		storage: {},
		creepsByRole: {upgrader: {...upgraders}},
		defense: {getEnemyStrength: () => enemies, hasSafeModeCooldown: () => cooldown, needsCoreRamparts: () => weakCore},
		energyCapacityAvailable: 5000,
		energyAvailable: 5000,
		isEvacuating: () => false,
		isStripmine: () => false,
		find: () => [],
		getEffectiveAvailableEnergy: () => stored,
		getRemoteHarvestSourcePositions: () => [{roomName: 'W2N1'}],
	};
}

const role = new UpgraderSpawnRole();
const spawnOptions = setup => role.getSpawnOptions(makeRoom(setup));

const spend = (build = 0, repair = 0, upgrade = 0) => {
	Memory.stats = {rooms: {W1N1: {energySpent: {build, repair, upgrade, spawn: 0}}}};
};

// A room with an income of 20 per tick, all of which is spent.
function spendingRoom(level, shares) {
	const room = makeRoom({level, stored: 0});
	delete room.memory.upgradeBudget;
	const spent = [0, 0, 0];
	spend();
	const run = ticks => {
		for (let i = 0; i < ticks; i++) {
			Game.time++;
			for (const [j, share] of shares.entries()) spent[j] += share;
			spend(...spent);
			sampleUpgradeSurplus(room);
		}
	};

	return {room, run};
}

test('the surplus counts energy spent on building, repairing and upgrading', () => {
	for (const level of [4, 5, 6, 7]) {
		for (const shares of [[20, 0, 0], [0, 20, 0], [0, 0, 20], [10, 4, 6]]) {
			const {room, run} = spendingRoom(level, shares);
			run(10_000);
			const settled = room.memory.upgradeBudget.surplus;
			assert.ok(Math.abs(settled - 20) < 0.1, `RCL ${level}, ${shares}: ${settled}`);

			// Level up.
			room.controller.level++;
			room.controller.progress = 0;
			if (room.controller.level < 8) {
				run(200);
				assert.ok(Math.abs(room.memory.upgradeBudget.surplus - 20) < 0.1);
			}
		}
	}
});

test('samples that cannot be compared keep the surplus', () => {
	const {room, run} = spendingRoom(4, [20, 0, 0]);
	const next = () => {
		Game.time += 50;
		sampleUpgradeSurplus(room);
		return room.memory.upgradeBudget.surplus;
	};

	// Old format.
	room.memory.upgradeBudget = {time: Game.time, level: 4, energy: 0, progress: 500, surplus: 7};
	assert.equal(next(), 7);
	assert.equal(room.memory.upgradeBudget.spent, 0);

	// Counter went down.
	room.memory.upgradeBudget.spent = 1000;
	assert.equal(next(), 7);

	// No stats, then the first ones.
	delete Memory.stats;
	assert.equal(next(), 7);
	spend(100);
	assert.equal(next(), 7);

	run(100);
	assert.ok(room.memory.upgradeBudget.surplus > 7);
});

test('long gaps reset the surplus and trades are clamped', () => {
	const {room, run} = spendingRoom(4, [20, 0, 0]);
	let stored = 0;
	room.getEffectiveAvailableEnergy = () => stored;
	run(1000);

	Game.time += 1001;
	stored += 100_000;
	sampleUpgradeSurplus(room);
	assert.equal(room.memory.upgradeBudget.surplus, 0);

	Game.time += 1000;
	stored += 1_000_000;
	sampleUpgradeSurplus(room);
	assert.ok(room.memory.upgradeBudget.surplus <= 200);
});

test('wanted parts follow surplus and stored energy at RCL 4-7', () => {
	for (const level of [4, 5, 6, 7]) {
		const wanted = setup => getWantedUpgradeParts(makeRoom({level, ...setup}));
		const halfway = (RESERVES[level] + 5000) / 2;

		assert.equal(wanted({}), 20);
		assert.equal(wanted({stored: halfway}), 10);
		assert.ok(wanted({surplus: 5}) < 20);
		assert.equal(wanted({surplus: 0}), 0);
		assert.equal(wanted({surplus: -10, stored: halfway}), 0);
		assert.equal(wanted({stored: 5000}), 0);

		for (const threat of [{enemies: 1}, {cooldown: true}, {remote: true}]) {
			assert.ok(wanted(threat) > 0 && wanted(threat) < 20);
		}

		assert.equal(role.getUpgraderAmount(makeRoom({level, surplus: 0, ticksToDowngrade: 100})), 1);
		assert.equal(role.getUpgraderAmount(makeRoom({level, weakCore: true})), 0);
		assert.deepEqual(spawnOptions({level, surplus: 0, ticksToDowngrade: 100}), [{priority: 5, weight: 1}]);
	}
});

test('upgraders are spawned for the missing parts', () => {
	assert.deepEqual(spawnOptions({upgraders: [creep(18)]}), []);

	const options = spawnOptions({upgraders: [creep(10)]});
	assert.deepEqual(options, [{priority: 2, weight: 1, maxWorkParts: 10}]);
	const body = role.getCreepBody(makeRoom(), options[0]);
	assert.equal(body.filter(part => part === WORK).length, 10);

	assert.equal(spawnOptions({})[0].priority, 3);
	assert.equal(spawnOptions({stored: 19_000})[0].priority, 2);

	Game.cpu.bucket = 4000;
	assert.deepEqual(spawnOptions({upgraders: [creep(5)]}), []);
	Game.cpu.bucket = 10_000;
});

function recycledBuilders(setup) {
	const room = makeRoom(setup);
	const role = new BuilderRole();
	const recycled = [];
	role.performRecycle = builder => {
		builder.heapMemory.suicideSpawn = 'spawn';
		recycled.push(builder.id);
	};

	room.creepsByRole.builder = {};
	for (const id of ['a', 'b', 'c']) {
		room.creepsByRole.builder[id] = creep(4, {id, room, memory: {upgrading: true}, whenInRange() {}});
	}

	for (const builder of values(room.creepsByRole.builder)) role.performUpgrade(builder);

	return recycled;
}

test('surplus builders are recycled one at a time', () => {
	// 6 parts wanted.
	assert.deepEqual(recycledBuilders({surplus: 6}), ['a']);
});

test('RCL 8 and RCL 3 rooms keep their rules', () => {
	assert.deepEqual(recycledBuilders({level: 8, stored: 24_000}), ['a', 'b', 'c']);
	assert.deepEqual(recycledBuilders({level: 8, stored: 26_000}), []);
	assert.deepEqual(recycledBuilders({level: 3, stored: 24_000}), ['a', 'b', 'c']);
	assert.equal(role.getUpgraderAmount(makeRoom({level: 8, stored: 250_000})), 1);
	assert.equal(role.getUpgraderAmount(makeRoom({level: 3, stored: 60_000})), 2);
});

// Counts the ticks out of 100 in which upgraders may upgrade.
function upgradingTicks(setup, adjust) {
	const room = makeRoom(setup);
	adjust?.(room);
	let ticks = 0;
	for (Game.time = 1000; Game.time < 1100; Game.time++) {
		if (mayUpgrade(room)) ticks++;
	}

	return ticks;
}

test('upgraders pause part of the time below the reserve', () => {
	for (const level of [4, 5, 6, 7]) {
		// Half the surplus is wanted halfway to the reserve.
		const stored = (RESERVES[level] + 5000) / 2;
		const upgraders = [creep(20)];
		const below = {level, stored, surplus: 10, upgraders};

		assert.equal(upgradingTicks({level, surplus: 0, upgraders}), 100);
		assert.equal(upgradingTicks({level, stored: RESERVES[level] + 1000, surplus: 0, upgraders}), 100);
		assert.equal(upgradingTicks(below), 25);
		assert.equal(upgradingTicks({...below, upgraders: [creep(5), creep(5), creep(5), creep(5)]}), 25);
		assert.equal(upgradingTicks({...below, surplus: 0}), 0);
		assert.equal(upgradingTicks({...below, surplus: 40}), 100);
		assert.equal(upgradingTicks({...below, surplus: 0, ticksToDowngrade: (CONTROLLER_DOWNGRADE[level] / 2) - 1}), 100);
		assert.equal(upgradingTicks({...below, surplus: 0}, room => {
			room.controller.progress = room.controller.progressTotal + 1;
		}), 100);
	}
});

test('rooms without an upgrade budget never pause', () => {
	const setup = {stored: 1000, surplus: 0, upgraders: [creep(20)]};
	assert.equal(upgradingTicks({...setup, level: 3}), 100);
	assert.equal(upgradingTicks({...setup, level: 8}), 100);
});

test('funnelled-to rooms use the same budget as other rooms', () => {
	const withTerminal = room => {
		room.terminal = {};
	};

	for (const level of [6, 7]) {
		for (const stored of [5000, (RESERVES[level] + 5000) / 2, RESERVES[level], 150_000]) {
			const setup = {level, stored, surplus: 10, upgraders: [creep(8)]};
			const terminalRoom = () => Object.assign(makeRoom(setup), {terminal: {}});
			const behaviour = target => {
				funnelTarget = target;
				Game.time = 1000;
				const result = [
					role.getUpgraderAmount(terminalRoom()),
					role.getSpawnOptions(terminalRoom()),
					upgradingTicks(setup, withTerminal),
				];
				funnelTarget = null;

				return result;
			};

			assert.deepEqual(behaviour('W1N1'), behaviour(null), `RCL ${level}, ${stored}`);
		}
	}
});

// A funnelled-to room without a sender, with an income of 20 per tick and
// builders that use 30 per tick whenever surplus work is allowed.
function simulate(level, shipment) {
	funnelTarget = 'W1N1';
	Game.time = 1000;
	// Builders start on surplus work halfway to the reserve.
	let stored = (RESERVES[level] + 5000) / 2;
	const room = Object.assign(makeRoom({level}), {terminal: {}, getEffectiveAvailableEnergy: () => stored});
	delete room.memory.upgradeBudget;
	let upgraders = [];
	const result = {upgraded: 0, lowest: stored, longestPause: 0};
	const parts = () => _.sum(upgraders, upgrader => upgrader.getActiveBodyparts());
	let built = 0;
	let pause = 0;

	for (let tick = 0; tick < 20_000; tick++, Game.time++) {
		spend(built, 0, result.upgraded);
		sampleUpgradeSurplus(room);
		stored += 20;
		if (tick % 500 === 0) stored += shipment;

		upgraders = upgraders.filter(upgrader => upgrader.dies > tick);
		room.creepsByRole.upgrader = upgraders;
		const missing = Math.ceil(getWantedUpgradeParts(room) - parts());
		if (tick % 100 === 0 && missing >= 2) upgraders.push(creep(missing, {dies: tick + 1500}));

		if (getAllowedWork(room) === WORK_SURPLUS) {
			const energy = Math.min(30, stored);
			stored -= energy;
			built += energy;
		}

		const energy = mayUpgrade(room) ? Math.min(stored, parts()) : 0;
		stored -= energy;
		result.upgraded += energy;

		pause = energy > 0 || tick < 3000 ? 0 : pause + 1;
		result.longestPause = Math.max(result.longestPause, pause);
		result.lowest = Math.min(result.lowest, stored);
	}

	funnelTarget = null;

	return result;
}

test('a funnelled-to room keeps upgrading while builders have work, and uses what arrives', () => {
	for (const level of [6, 7]) {
		const alone = simulate(level, 0);
		assert.ok(alone.longestPause < 2000, `RCL ${level}: paused for ${alone.longestPause}`);
		assert.ok(alone.lowest >= 10_000, `RCL ${level}: lowest ${alone.lowest}`);

		const supplied = simulate(level, 5000);
		assert.ok(supplied.upgraded > alone.upgraded, `RCL ${level}: ${supplied.upgraded} <= ${alone.upgraded}`);	}
});

test('a paused upgrader moves into range but does not upgrade', () => {
	const run = setup => {
		const room = makeRoom({surplus: 0, upgraders: [creep(20)], ...setup});
		room.memory.signed = 'A swarm is a sentient beast';
		const calls = [];
		new UpgraderRole().performUpgrade(creep(20, {
			room,
			pos: {getRangeTo: () => 3},
			whenInRange(range, target, callback) {
				calls.push(`range ${range}`);
				callback();
			},
			upgradeController: () => calls.push('upgrade'),
		}), false);

		return calls;
	};

	assert.deepEqual(run({stored: 10_000}), ['range 3']);
	assert.deepEqual(run({}), ['range 3', 'upgrade']);
});

test('upgraders that do not die leave the reserve mostly intact', () => {
	let stored = 30_000;
	let lowest = stored;
	Game.time = 1000;
	const room = makeRoom({upgraders: [creep(22)]});
	room.getEffectiveAvailableEnergy = () => stored;
	room.memory.upgradeBudget = {time: Game.time, energy: stored, spent: 0, surplus: 27};
	let spent = 0;

	for (let i = 0; i < 6000; i++) {
		Game.time++;
		spend(0, 0, spent);
		sampleUpgradeSurplus(room);
		stored += 10;
		if (mayUpgrade(room)) {
			const energy = Math.min(22, stored);
			stored -= energy;
			spent += energy;
		}

		lowest = Math.min(lowest, stored);
	}

	assert.ok(lowest >= 15_000, `lowest ${lowest}`);
	assert.ok(stored >= 18_000 && stored <= 21_000, `ended at ${stored}`);
});
