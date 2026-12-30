import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import {getEnergySourceWeight} from '../../src/utils/energy-source-weight.ts';
import * as avoidedTargets from '../../src/utils/avoided-targets.ts';

class Source {}
class Mineral {}

Object.assign(globalThis, {
	Source,
	Mineral,
	WORK: 'work',
	FIND_CONSTRUCTION_SITES: 'sites',
	STRUCTURE_LINK: 'link',
	STRUCTURE_CONTAINER: 'container',
	FIND_DROPPED_RESOURCES: 'dropped',
	FIND_MY_CREEPS: 'myCreeps',
	LOOK_RESOURCES: 'resource',
	LOOK_TERRAIN: 'terrain',
	LOOK_STRUCTURES: 'structure',
	RESOURCE_ENERGY: 'energy',
	RESOURCE_POWER: 'power',
	HARVEST_POWER: 2,
	HARVEST_MINERAL_POWER: 1,
	BUILD_POWER: 5,
	PathFinder: {search: () => ({incomplete: false})},
	Game: {time: 1000},
	_: {
		any: (list, predicate) => list.some(predicate),
		filter: (list, predicate) => Object.values(list ?? {}).filter(predicate),
		find: (list, predicate) => list.find(predicate),
		sample: list => list[0],
		size: list => Object.keys(list ?? {}).length,
		sortBy: (object, iteratee) => Object.values(object).sort((a, b) => iteratee(a) - iteratee(b)),
		values: object => Object.values(object ?? {}),
	},
});

const cached = new Map();
const cache = {
	inHeap(key, ttl, callback) {
		if (!(cached.get(key)?.until > Game.time)) cached.set(key, {until: Game.time + ttl, value: callback()});
		return cached.get(key).value;
	},
	inObject: (object, key, ttl, callback) => callback(),
};

function load(path, stubs = {}) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {
		getType() {
			return name;
		}

		getHighestPriority() {
			return 0;
		}

		getTasks() {
			return [];
		}
	}}, module, module.exports);
	return module.exports.default;
}

const TaskProvider = load('../../src/dispatcher/task-provider.ts');
const Dispatcher = load('../../src/dispatcher/dispatcher.ts', {
	utilities: {default: load('../../src/utilities.ts')},
	'utils/avoided-targets': avoidedTargets,
});
const DropSource = load('../../src/dispatcher/resource-source/drop.ts', {
	'dispatcher/task-provider': {default: TaskProvider},
	'room-defense': {ENEMY_STRENGTH_NONE: 0},
	'utils/spawn-energy-reserve': {needsSpawnEnergyReserve: () => false},
	'utils/energy-source-weight': {getEnergySourceWeight},
});
const ResourceSourceDispatcher = load('../../src/dispatcher/resource-source/dispatcher.ts', {
	'dispatcher/dispatcher': {default: Dispatcher},
	'dispatcher/resource-source/drop': {default: DropSource},
	'utils/avoided-targets': avoidedTargets,
});

const position = (x, y) => ({
	x,
	y,
	getRangeTo(other) {
		return Math.max(Math.abs(x - other.x), Math.abs(y - other.y));
	},
});

for (const role of ['builder', 'transporter']) {
	const big = {id: 'big', amount: 1400, resourceType: 'energy', pos: position(35, 10)};
	const small = {id: 'small', amount: 1100, resourceType: 'energy', pos: position(36, 10)};
	Game.getObjectById = id => [big, small].find(resource => resource.id === id);
	const room = {
		find: (type, {filter}) => [big, small].filter(filter),
		getCreepsWithOrder: () => [],
		getStorageLocation: () => null,
		getCurrentResourceAmount: () => 0,
		isMine: () => false,
		energyAvailable: 300,
		energyCapacityAvailable: 300,
	};
	const createCreep = pos => ({
		pos,
		room,
		fatigue: 0,
		memory: {role},
		heapMemory: {},
		store: {getCapacity: () => 100, getFreeCapacity: () => 100, getUsedCapacity: () => 0},
	});

	test(`empty ${role} takes the pile next to it`, () => {
		const creep = createCreep(position(37, 10));
		assert.equal(new ResourceSourceDispatcher(room).getTask({creep}).target, 'small');
	});

	test(`${role} drops a blocked pickup and ignores it for a while`, () => {
		Game.time = 1000;
		const dispatcher = new ResourceSourceDispatcher(room);
		const creep = createCreep(position(40, 10));
		const task = dispatcher.getTask({creep});
		assert.equal(task.target, 'big');

		let ticks = 0;
		while (dispatcher.validateTask(task, {creep})) {
			Game.time++;
			assert.ok(++ticks < 10);
		}

		assert.equal(dispatcher.getTask({creep}).target, 'small');
		Game.time += 100;
		assert.equal(dispatcher.getTask({creep}).target, 'big');
	});
}

const HarvesterRole = load('../../src/role/harvester.ts', {
	'role/role': {default: class {}},
	'utils/serialization': {deserializePosition: () => ({}), encodePosition: () => 'bay'},
});

function runBayHarvester(bayFull) {
	const calls = [];
	const builder = {memory: {role: 'builder'}, store: {getFreeCapacity: () => 100}};
	const bay = {name: 'bay', pos: {x: 1, y: 1}, energyCapacity: 300, needsRefill: () => !bayFull, refillFrom: () => !bayFull && calls.push('bay')};
	const creep = {
		memory: {harvestPos: 1},
		pos: {x: 1, y: 1, lookFor: () => [], findInRange: () => [builder]},
		room: {bays: [bay], controller: {level: 2}, creepsByRole: {}, myStructuresByType: {}},
		store: {energy: 50, getCapacity: () => 50, getFreeCapacity: () => 0, getUsedCapacity: () => 50},
		getActiveBodyparts: () => 5,
		transfer: target => calls.push(target === builder ? 'builder' : 'other'),
	};
	const source = Object.assign(new Source(), {getNearbyContainer: () => null, getNearbyLink: () => null, pos: {findInRange: () => []}});

	const role = new HarvesterRole();
	if (!role.depositInBay(creep)) role.depositResources(creep, source);
	return calls;
}

test('harvester on a full bay hands energy to an adjacent builder', () => {
	assert.deepEqual(runBayHarvester(true), ['builder']);
	assert.deepEqual(runBayHarvester(false), ['bay']);
});

load('../../src/manager.source.ts', {'utils/cache': {default: cache}});

test('harvest spots are recounted soon after a spawn is built', () => {
	Game.time = 1000;
	let spawn = false;
	const source = Object.assign(new Source(), {
		id: 'source',
		pos: {x: 10, y: 10},
		room: {
			lookForAtArea: () => [9, 10, 11].map(x => ({x, y: 9, terrain: 'plain'})),
			lookForAt: (type, x) => (spawn && x === 9 ? [{isWalkable: () => false}] : []),
		},
	});
	assert.equal(source.getNumHarvestSpots(), 3);
	spawn = true;
	Game.time += 100;
	assert.equal(source.getNumHarvestSpots(), 2);
});
