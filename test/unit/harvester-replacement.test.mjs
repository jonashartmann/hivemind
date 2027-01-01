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
	OK: 0,
	MAX_CREEP_SIZE: 50,
	CREEP_SPAWN_TIME: 3,
	ENERGY_REGEN_TIME: 300,
	PWR_REGEN_SOURCE: 13,
	SPAWN_ENERGY_CAPACITY: 300,
	STRUCTURE_SPAWN: 'spawn',
	BODYPART_COST: {work: 100, carry: 50, move: 50},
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
		filter: (list, predicate) => values(list).filter(value => predicate(value)),
		some: (list, predicate) => values(list).some(predicate),
		map: (list, iteratee) => values(list).map(iteratee),
		min: (list, iteratee = value => value) => values(list).sort((a, b) => iteratee(a) - iteratee(b))[0],
		sum: (list, iteratee = value => value) => values(list).reduce((sum, value) => sum + iteratee(value), 0),
		reduce: (list, callback, start) => values(list).reduce(callback, start),
		keys: object => Object.keys(object),
		size: list => Object.keys(list ?? {}).length,
		sample: list => list[0],
	},
});

function load(path, stubs = {}) {
	const source = readFileSync(new URL(`../../src/${path}.ts`, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', 'global', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports, globalThis);
	return module.exports;
}

let danger = 0;
let cpuUsed = 0;
const stubs = {
	'creep/body-builder': load('creep/body-builder'),
	'spawn-role/spawn-role': load('spawn-role/spawn-role'),
	'utils/cost-matrix': {getDangerMatrix: () => ({get: () => danger})},
	'utils/map': {handleMapArea: (x, y, callback) => callback(x, y)},
	'utils/stats': {default: {getStat: key => (key === 'bucket' ? 10_000 : cpuUsed)}},
	'utils/spawn-stall': {updateSpawnWait},
	'utils/export-stats': {addSpawnEnergy() {}},
	'utils/cache': {default: {inObject: (object, key, ttl, callback) => callback()}},
	'room-defense': {ENEMY_STRENGTH_NONE: 0},
	utilities: {default: load('utilities').default},
	hivemind: {default: {log: () => ({info() {}, error: assert.fail})}},
};
stubs['utils/cpu-budget'] = load('utils/cpu-budget', stubs);
const HarvesterSpawnRole = load('spawn-role/harvester', stubs).default;
const SpawnManager = load('spawn-manager', stubs).default;
const HarvesterRole = load('role/harvester', stubs).default;

const capacities = {3: 800, 4: 1300, 6: 2300};
const cost = body => body.reduce((sum, part) => sum + BODYPART_COST[part], 0);
const harvesterCreep = (workParts, extra) => ({
	id: `creep${workParts}`,
	ticksToLive: 1000,
	body: Array.from({length: workParts + 2}),
	getActiveBodyparts: () => workParts,
	...extra,
});

// Sources are 5 and 10 tiles away from the spawn.
function makeRoom({level = 4, capacity = capacities[level], harvesters = [[harvesterCreep(2)]], spots = 1} = {}) {
	danger = 0;
	cpuUsed = 0;
	const room = {
		name: 'W1N1',
		controller: {level},
		storage: {},
		energyAvailable: capacity,
		energyCapacityAvailable: capacity,
		creepsByRole: {harvester: harvesters.flat()},
		myStructuresByType: {},
		isFullOnEnergy: () => false,
		getStoredEnergy: () => 10_000,
	};
	room.sources = harvesters.map((list, i) => ({
		id: `source${i}`,
		room,
		energyCapacity: 3000,
		pos: {x: 5 * (i + 1), y: 10},
		harvesters: list,
		getNumHarvestSpots: () => spots,
	}));
	Object.assign(globalThis, {
		Game: {
			time: 0,
			cpu: {limit: 20},
			operationsByType: {},
			creeps: {},
			spawns: {spawn: {room, pos: {getRangeTo: pos => pos.x}}},
			getObjectById: id => room.sources.find(source => source.id === id),
		},
		Memory: {},
	});
	for (const source of room.sources) source.pos.getRangeTo = () => 10;

	return room;
}

const getOptions = room => new HarvesterSpawnRole().getSpawnOptions(room);

test('one replacement for a small harvester, also with a single harvest spot', () => {
	for (const level of [4, 6]) {
		const room = makeRoom({level});
		const options = getOptions(room);
		assert.equal(options.length, 1);
		assert.equal(options[0].priority, 4);
		assert.equal(new HarvesterSpawnRole().getCreepBody(room, options[0]).filter(part => part === WORK).length, 5);
	}
});

test('no replacement when the harvester is big enough or can not be replaced', () => {
	for (const level of [4, 6]) {
		for (const options of [
			{harvesters: [[harvesterCreep(3)]]},
			{harvesters: [[harvesterCreep(5)]]},
			{harvesters: [[harvesterCreep(2), harvesterCreep(5, {spawning: true, ticksToLive: undefined})]]},
			// 550 energy pays for 3 work parts.
			{capacity: 450},
		]) {
			assert.deepEqual(getOptions(makeRoom({level, ...options})), []);
		}

		const room = makeRoom({level});
		danger = 1;
		assert.deepEqual(getOptions(room), []);
	}
});

test('oversized harvesters do not raise the size at which one is replaced', () => {
	const room = makeRoom({level: 6, harvesters: [[harvesterCreep(5)]]});
	cpuUsed = 20;
	assert.equal(new HarvesterSpawnRole().getMaxWorkParts(room.sources[0]), 10);
	assert.deepEqual(getOptions(room), []);
});

test('a healthy harvester of normal size is not replaced when CPU becomes short', () => {
	for (const level of [4, 5, 6, 7, 8]) {
		const room = makeRoom({level, capacity: 1300, harvesters: [[harvesterCreep(5)]]});
		cpuUsed = 20;
		assert.deepEqual(getOptions(room), []);
	}
});

test('a source without a harvester ranks above a replacement', () => {
	for (const level of [4, 6]) {
		// The empty source is farther from the spawn.
		const room = makeRoom({level, harvesters: [[harvesterCreep(2)], []]});
		const best = stubs.utilities.default.getBestOption(getOptions(room));
		assert.equal(best.source, 'source1');
	}
});

test('a replacement goes before builders', () => {
	// Builders have priority 4 and weight 0.5.
	const [option] = getOptions(makeRoom());
	assert.ok(option.weight > 0.5);
});

test('RCL 3 keeps adding harvesters up to the harvest spots', () => {
	assert.deepEqual(getOptions(makeRoom({level: 3})), []);

	const options = getOptions(makeRoom({level: 3, spots: 2}));
	assert.deepEqual(options.map(({priority, weight, size, force, replacedWorkParts}) => ({priority, weight, size, force, replacedWorkParts})), [
		{priority: 4, weight: 1 - (2 / 5 / 2) - 0.45, size: 5, force: false, replacedWorkParts: undefined},
	]);
});

test('a stalled room does not spawn a small replacement', () => {
	for (const level of [4, 6]) {
		const room = makeRoom({level});
		Object.assign(room, {
			energyAvailable: 300,
			memory: {},
			defense: {getEnemyStrength: () => 0},
			visual: {text() {}},
			getEffectiveAvailableEnergy: () => 10_000,
			getEnergyStructures: () => [],
		});

		const spawned = [];
		const spawn = {
			pos: {x: 10, y: 10, getRangeTo: () => 10},
			heapMemory: {},
			getSpawnDirections: () => [],
			spawnCreep(body, name, {dryRun, memory} = {}) {
				if (!dryRun) spawned.push({role: memory.role, cost: cost(body)});
				return OK;
			},
		};
		const manager = new SpawnManager();
		manager.registerSpawnRole('harvester', new HarvesterSpawnRole());
		const builder = new stubs['spawn-role/spawn-role'].default();
		builder.getSpawnOptions = () => [{priority: 3, weight: 1}];
		builder.getCreepBody = () => [WORK, CARRY, MOVE];
		manager.registerSpawnRole('builder', builder);

		for (; Game.time <= 300 && spawned.length === 0; Game.time++) manager.manageSpawns(room, [spawn]);

		assert.deepEqual(spawned, [{role: 'builder', cost: 200}]);
	}
});

test('the small harvester recycles once the bigger one is spawned and near the source', () => {
	const role = new HarvesterRole();
	const room = makeRoom({harvesters: [[]]});
	const source = room.sources[0];
	const pos = range => ({getRangeTo: () => range});
	const small = harvesterCreep(2, {room, memory: {fixedSource: source.id}, pos: pos(1)});
	const check = (workParts, extra) => {
		source.harvesters = [small, harvesterCreep(workParts, {id: 'other', ticksToLive: 1400, room, memory: small.memory, pos: pos(3), ...extra})];
		return source.harvesters.map(creep => role.isReplaced(creep));
	};

	assert.deepEqual(check(5), [true, false]);
	assert.deepEqual(check(4), [true, false]);
	assert.deepEqual(check(5, {spawning: true}), [false, false]);
	assert.deepEqual(check(5, {pos: pos(4)}), [false, false]);
	assert.deepEqual(check(2), [false, false]);
	assert.deepEqual(check(3), [false, false]);
	// A newly spawned small successor stays next to the big one that is dying.
	assert.deepEqual(check(5, {ticksToLive: 50}), [false, false]);

	room.controller.level = 3;
	assert.deepEqual(check(5), [false, false]);
});
