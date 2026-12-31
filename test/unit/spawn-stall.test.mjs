import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import {updateSpawnWait} from '../../src/utils/spawn-stall.ts';

const values = collection => Object.values(collection ?? {});

Object.assign(globalThis, {
	MOVE: 'move',
	WORK: 'work',
	CARRY: 'carry',
	TOUGH: 'tough',
	ATTACK: 'attack',
	RANGED_ATTACK: 'ranged_attack',
	HEAL: 'heal',
	CLAIM: 'claim',
	OK: 0,
	MAX_CREEP_SIZE: 50,
	CARRY_CAPACITY: 50,
	CONTAINER_CAPACITY: 2000,
	SPAWN_ENERGY_CAPACITY: 300,
	EXTENSION_ENERGY_CAPACITY: {2: 50, 3: 50, 4: 50, 6: 50},
	CONTROLLER_MAX_UPGRADE_PER_TICK: 15,
	CONTROLLER_RESERVE_MAX: 5000,
	STRUCTURE_SPAWN: 'spawn',
	BODYPART_COST: {work: 100, carry: 50, move: 50, ranged_attack: 150},
	Room: {Terrain: class {}},
	TOP: 1,
	TOP_RIGHT: 2,
	RIGHT: 3,
	BOTTOM_RIGHT: 4,
	BOTTOM: 5,
	BOTTOM_LEFT: 6,
	LEFT: 7,
	TOP_LEFT: 8,
	_: {
		each: (list, callback) => Object.entries(list ?? {}).forEach(([key, value]) => callback(value, key)),
		filter: (list, predicate) => Object.entries(list ?? {}).filter(([key, value]) => predicate(value, key)).map(([, value]) => value),
		some: (list, predicate) => values(list).some(predicate),
		sum: (list, iteratee = value => value) => values(list).reduce((sum, value) => sum + iteratee(value), 0),
		reduce: (list, callback, start) => values(list).reduce(callback, start),
		keys: object => Object.keys(object),
		size: list => Object.keys(list ?? {}).length,
		sample: list => list[0],
		min: (list, iteratee) => [...list].sort((a, b) => iteratee(a) - iteratee(b))[0],
	},
});

// Energy limits of all bodies built since the list was last cleared.
const limits = [];
const log = [];

function load(path, stubs = {}) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', 'global', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports, globalThis);
	return module.exports;
}

const bodyBuilder = load('../../src/creep/body-builder.ts');
const {setEnergyLimit} = bodyBuilder.default.prototype;
bodyBuilder.default.prototype.setEnergyLimit = function (limit) {
	limits.push(limit);
	return setEnergyLimit.call(this, limit);
};

const spawnRole = load('../../src/spawn-role/spawn-role.ts');
const stubs = {
	'creep/body-builder': bodyBuilder,
	'spawn-role/spawn-role': spawnRole,
	'room-defense': {ENEMY_STRENGTH_NONE: 0, ENEMY_STRENGTH_NORMAL: 2},
	'utils/hauler-energy': load('../../src/utils/hauler-energy.ts'),
	'utils/spawn-stall': {updateSpawnWait},
	'utils/export-stats': {addSpawnEnergy() {}},
	'utils/cache': {default: {inObject: (object, key, ttl, callback) => callback()}},
	utilities: {default: load('../../src/utilities.ts').default},
	hivemind: {default: {log: () => ({info: (...message) => log.push(message.join(' ')), error: assert.fail})}},
};
const SpawnManager = load('../../src/spawn-manager.ts', stubs).default;
const roles = Object.fromEntries(['builder', 'harvester', 'harvester.minerals', 'mule', 'remote-mining', 'transporter', 'upgrader']
	.map(name => [name, load(`../../src/spawn-role/${name}.ts`, stubs).default]));

// A defender has a fixed body which no room in these tests can pay for.
class DefenderRole extends spawnRole.default {
	getCreepBody() {
		return Array.from({length: 20}, () => 'ranged_attack');
	}
}

const defender = {role: 'room-defense', priority: 6, weight: 1};
const harvester = {role: 'harvester', priority: 5, weight: 1, source: 'source', size: 5, force: false};
const transporter = {role: 'transporter', priority: 4, weight: 0, size: 12, force: false};
const builder = {role: 'builder', priority: 4, weight: 0.5};
const upgrader = {role: 'upgrader', priority: 3, weight: 1};

const capacities = {2: 550, 3: 800, 4: 1300, 6: 2300};
const rooms = Object.keys(capacities).flatMap(level => [false, true].map(storage => ({level: Number(level), storage})));
const cost = body => body.reduce((sum, part) => sum + BODYPART_COST[part], 0);

function setup({level = 3, storage = false, options, stored = 5000, enemies = 0}) {
	const spawned = [];
	const room = {
		name: 'W1N1',
		memory: {},
		controller: {level},
		storage: storage ? {} : undefined,
		energyAvailable: 300,
		energyCapacityAvailable: capacities[level],
		myStructuresByType: {},
		defense: {getEnemyStrength: () => enemies},
		visual: {text() {}},
		getEffectiveAvailableEnergy: () => stored,
		getEnergyStructures: () => [],
	};
	const spawn = {
		pos: {x: 10, y: 10},
		heapMemory: {},
		getSpawnDirections: () => [],
		spawnCreep(body, name, {dryRun, memory} = {}) {
			if (!dryRun) spawned.push({tick: Game.time, role: memory.role, cost: cost(body)});
			return OK;
		},
	};
	Object.assign(globalThis, {
		Game: {time: 0, creeps: {}, getObjectById: () => ({pos: {getRangeTo: () => 10}})},
		Memory: {},
	});

	const manager = new SpawnManager();
	for (const [name, Role] of Object.entries({...roles, 'room-defense': DefenderRole})) {
		const role = new Role();
		role.getSpawnOptions = () => options.filter(option => option.role === name);
		manager.registerSpawnRole(name, role);
	}

	// Runs ticks until something spawns or `end` is reached.
	const run = (end, energy = () => 300) => {
		for (; Game.time <= end && spawned.length === 0; Game.time++) {
			room.energyAvailable = energy(Game.time);
			manager.manageSpawns(room, [spawn]);
		}

		return spawned[0];
	};

	return {room, manager, run};
}

test('a wait is stalled after 100 ticks without a new high or 250 ticks in total', () => {
	const wait = {since: 0, peakEnergy: 0, peakTime: 0};
	assert.equal(updateSpawnWait(wait, 300, 0), false);
	assert.equal(updateSpawnWait(wait, 300, 99), false);
	assert.equal(updateSpawnWait(wait, 301, 100), false);
	assert.equal(updateSpawnWait(wait, 200, 199), false);
	assert.equal(updateSpawnWait(wait, 301, 200), true);
	assert.equal(updateSpawnWait(wait, 302, 249), false);
	assert.equal(updateSpawnWait(wait, 303, 250), true);
});

test('energy stored and not rising: a small transporter after 100 ticks', () => {
	for (const room of rooms) {
		const {run} = setup({...room, options: [harvester, transporter, builder]});
		assert.equal(run(99), undefined);
		const creep = run(100);
		assert.equal(creep.role, 'transporter');
		assert.ok(creep.cost <= 300);
	}

	assert.match(log.at(-1), /wanted=harvester wantedCost=\d+ chosen=transporter chosenCost=\d+ ticksWaited=100/);
});

test('no energy stored and not rising: a small harvester after 100 ticks', () => {
	for (const room of rooms) {
		const {run} = setup({...room, stored: 0, options: [harvester, transporter, builder]});
		assert.equal(run(99), undefined);
		const creep = run(100);
		assert.equal(creep.role, 'harvester');
		assert.ok(creep.cost <= 300);
	}
});

test('rising energy: nothing smaller before tick 250, full size as soon as affordable', () => {
	const rising = time => 300 + Math.floor(time / 90);
	for (const room of rooms) {
		const waiting = setup({...room, options: [harvester, transporter]});
		assert.equal(waiting.run(249, rising), undefined);
		assert.equal(waiting.run(250, rising).role, 'transporter');

		const filled = setup({...room, options: [harvester, transporter]});
		const capacity = capacities[room.level];
		const creep = filled.run(249, time => (time < 200 ? rising(time) : capacity));
		assert.equal(creep.tick, 200);
		assert.equal(creep.role, 'harvester');
		assert.equal(creep.cost, cost(filled.manager.roles.harvester.getCreepBody(filled.room, harvester)));
		assert.ok(creep.cost > 300);
	}
});

test('without transporter and harvester options the best option is spawned smaller', () => {
	const creep = setup({options: [upgrader, builder]}).run(100);
	assert.equal(creep.role, 'builder');
	assert.ok(creep.cost <= 300);
	assert.equal(builder.maxEnergy, undefined);
});

test('a waiting defender lets others go first only without enemies', () => {
	assert.equal(setup({options: [defender, builder]}).run(100).role, 'builder');
	assert.equal(setup({options: [defender, builder], enemies: 2}).run(300), undefined);
	for (const option of [transporter, harvester]) {
		assert.equal(setup({options: [defender, builder, option], enemies: 2}).run(100).role, option.role);
	}
});

test('the spawn wait is readable without starting one', () => {
	const {room, manager, run} = setup({options: [harvester]});
	const spawns = [{isOperational: () => true}];
	room.myStructuresByType.spawn = spawns;

	assert.equal(manager.getSpawnWaitTicks(room), 0);
	assert.equal(manager.spawnWaits.size, 0);

	run(40);
	assert.equal(manager.getSpawnWaitTicks(room), Game.time);

	// A leftover wait does not count without a working spawn.
	spawns[0].isOperational = () => false;
	assert.equal(manager.getSpawnWaitTicks(room), 0);
	room.myStructuresByType.spawn = undefined;
	assert.equal(manager.getSpawnWaitTicks(room), 0);
	room.myStructuresByType.spawn = [{isOperational: () => true}];

	assert.ok(run(100));
	assert.equal(manager.getSpawnWaitTicks(room), 0);
});

test('bodies keep their size without maxEnergy', () => {
	const {room} = setup({options: []});
	room.energyAvailable = 350;
	const limit = (role, option) => {
		limits.length = 0;
		new roles[role]().getCreepBody(room, option);
		return limits.at(-1);
	};

	const cases = [
		['harvester', harvester, 800],
		['harvester', {...harvester, force: true}, 350],
		['transporter', transporter, 720],
		['transporter', {...transporter, force: true}, 350],
		['builder', builder, 720],
		['upgrader', upgrader, 720],
		['mule', {}, 720 * 0.7],
		['harvester.minerals', undefined, 720],
		['remote-mining', {unitType: 'harvester', size: 5}, 720],
		['remote-mining', {unitType: 'hauler', size: 10}, 720],
		['remote-mining', {unitType: 'hauler', size: 10, isShort: true}, 400],
		['remote-mining', {unitType: 'builder', size: 2}, 720],
	];
	for (const [role, option, expected] of cases) {
		assert.equal(limit(role, option), expected, role);
		assert.equal(limit(role, {...option, maxEnergy: 300}), 300, role);
	}
});
