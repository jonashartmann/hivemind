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
const {sampleUpgradeSurplus, getWantedUpgradeParts} = stubs['utils/upgrade-budget'];
const UpgraderSpawnRole = load('spawn-role/upgrader').default;
const BuilderRole = load('role/builder').default;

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

test('the surplus counts stored energy and upgrade progress', () => {
	const room = makeRoom({stored: 0});
	delete room.memory.upgradeBudget;
	let stored = 50_000;
	room.getEffectiveAvailableEnergy = () => stored;
	const run = ticks => {
		for (let i = 0; i < ticks; i++) {
			Game.time++;
			stored += 10;
			room.controller.progress += 10;
			sampleUpgradeSurplus(room);
		}
	};

	run(10_000);
	const settled = room.memory.upgradeBudget.surplus;
	assert.ok(Math.abs(settled - 20) < 0.1);

	// Level up.
	room.controller.level = 5;
	room.controller.progress = 0;
	Game.time += 50;
	sampleUpgradeSurplus(room);
	assert.equal(room.memory.upgradeBudget.surplus, settled);
	assert.equal(room.memory.upgradeBudget.progress, 0);

	// Long gap.
	Game.time += 1001;
	stored += 100_000;
	sampleUpgradeSurplus(room);
	assert.equal(room.memory.upgradeBudget.surplus, 0);

	// Trades are clamped.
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

test('RCL 8, RCL 3 and funnelled-to rooms keep their rules', () => {
	assert.deepEqual(recycledBuilders({level: 8, stored: 24_000}), ['a', 'b', 'c']);
	assert.deepEqual(recycledBuilders({level: 8, stored: 26_000}), []);
	assert.deepEqual(recycledBuilders({level: 3, stored: 24_000}), ['a', 'b', 'c']);
	assert.equal(role.getUpgraderAmount(makeRoom({level: 8, stored: 250_000})), 1);
	assert.equal(role.getUpgraderAmount(makeRoom({level: 3, stored: 60_000})), 2);

	funnelTarget = 'W1N1';
	const room = {level: 6, stored: 90_000};
	const funnelled = () => Object.assign(makeRoom(room), {terminal: {}});
	assert.equal(role.getUpgraderAmount(funnelled()), 2);
	assert.deepEqual(role.getSpawnOptions(funnelled()), [{priority: 3, weight: 1}]);
	funnelTarget = null;
});
