import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as avoidedTargets from '../../src/utils/avoided-targets.ts';

class Resource {}

Object.assign(globalThis, {
	Resource,
	RESOURCE_ENERGY: 'energy',
	FIND_DROPPED_RESOURCES: 'dropped',
	FIND_TOMBSTONES: 'tombstones',
	FIND_RUINS: 'ruins',
	FIND_STRUCTURES: 'structures',
	STRUCTURE_CONTAINER: 'container',
	Game: {time: 1000},
	_: {
		filter: (list, predicate) => Object.values(list ?? {}).filter(predicate),
		find: (list, predicate) => Object.values(list ?? {}).find(predicate),
		sortBy: (object, iteratee) => Object.values(object).sort((a, b) => iteratee(a) - iteratee(b)),
		sum: (list, iteratee) => Object.values(list ?? {}).reduce((total, item) => total + iteratee(item), 0),
	},
});

function load(path, stubs = {}) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	const fallback = name => ({default: class {
		getType() {
			return name;
		}

		getHighestPriority() {
			return 0;
		}

		getTasks() {
			return [];
		}
	}});
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? fallback(name), module, module.exports);
	return module.exports.default;
}

const utilities = load('../../src/utilities.ts');
const Dispatcher = load('../../src/dispatcher/dispatcher.ts', {
	utilities: {default: utilities},
	'utils/avoided-targets': avoidedTargets,
});

test('avoid times double up to 500 ticks and start over after a long break', () => {
	const creep = {heapMemory: {}};
	const times = [];
	for (let i = 0; i < 6; i++) {
		times.push(avoidedTargets.avoidRescueTarget(creep, 'a'));
		assert.ok(avoidedTargets.isAvoided(creep, 'a'));
		Game.time += times[i];
		assert.ok(!avoidedTargets.isAvoided(creep, 'a'));
	}

	assert.deepEqual(times, [50, 100, 200, 400, 500, 500]);
	Game.time += 500;
	assert.equal(avoidedTargets.avoidRescueTarget(creep, 'a'), 50);

	// A blocked pickup does not raise the time.
	avoidedTargets.avoidTarget(creep, 'b', 25);
	assert.equal(avoidedTargets.avoidRescueTarget(creep, 'b'), 50);

	// Old entries are removed.
	Game.time += 1000;
	avoidedTargets.avoidTarget(creep, 'c', 25);
	assert.deepEqual(Object.keys(creep.heapMemory.avoidedTargets), ['c']);
});

for (const kind of ['source', 'destination']) {
	test(`${kind} dispatcher takes the next best target while the best one is avoided`, () => {
		const SpecificDispatcher = load(`../../src/dispatcher/resource-${kind}/dispatcher.ts`, {
			'dispatcher/dispatcher': {default: Dispatcher},
			'utils/avoided-targets': avoidedTargets,
		});
		const dispatcher = new SpecificDispatcher({});
		dispatcher.providers = {};
		const provider = (type, tasks) => ({
			getType: () => type,
			getHighestPriority: () => Math.max(...tasks.map(task => task.priority)),
			getTasks: () => tasks,
			isValid: () => true,
		});
		dispatcher.addProvider(provider('high', [{priority: 5, weight: 1, name: 'bay'}, {priority: 4, weight: 1, target: 'best'}]));
		dispatcher.addProvider(provider('low', [{priority: 3, weight: 1, target: 'next'}]));
		const creep = {heapMemory: {}};
		const choose = () => {
			const task = dispatcher.getTask({creep});
			return task.target ?? task.name;
		};

		assert.equal(choose(), 'bay');
		avoidedTargets.avoidRescueTarget(creep, 'bay');
		assert.equal(choose(), 'best');
		avoidedTargets.avoidRescueTarget(creep, 'best');
		assert.equal(choose(), 'next');
		Game.time += 50;
		assert.equal(choose(), 'bay');
	});
}

test('builder takes the next best target, and does not give up while all are avoided', () => {
	const BuilderRole = load('../../src/role/builder.ts', {
		utilities: {default: utilities},
		'utils/avoided-targets': avoidedTargets,
		'room-defense': {ENEMY_STRENGTH_NONE: 0, ENEMY_STRENGTH_NORMAL: 2},
		'utils/upgrade-budget': {getAllowedWork: () => 2, WORK_SURPLUS: 2},
	});
	const role = new BuilderRole();
	const option = (id, priority) => ({priority, weight: 1, type: 'build', object: {id}});
	const targets = [option('best', 4), option('next', 3)];
	role.getAvailableBuilderTargets = () => targets;
	Game.getObjectById = () => null;
	const creep = {
		memory: {repairing: true},
		heapMemory: {},
		room: {memory: {}},
		store: {energy: 50, getUsedCapacity: () => 50},
	};
	const choose = () => {
		role.calculateBuilderTarget(creep);
		return creep.memory.order?.target;
	};

	assert.equal(choose(), 'best');
	avoidedTargets.avoidRescueTarget(creep, 'best');
	assert.equal(choose(), 'next');
	avoidedTargets.avoidRescueTarget(creep, 'next');
	assert.equal(choose(), undefined);

	// A waiting builder collects targets once, and only every few ticks.
	const collect = role.getAvailableBuilderTargets;
	let collected = 0;
	role.getAvailableBuilderTargets = () => {
		collected++;
		return collect();
	};

	delete creep.heapMemory.waitForWorkUntil;
	for (let i = 0; i < 6; i++) {
		role.run(creep);
		Game.time++;
	}

	assert.equal(collected, 2);
	assert.equal(creep.room.memory.noBuilderNeeded, undefined);
	assert.deepEqual(creep.memory, {repairing: true});

	Game.time += 50;
	assert.equal(choose(), 'best');
});

test('relay hauler takes the next best pickup while the best one is avoided', () => {
	const RelayHaulerRole = load('../../src/role/hauler.relay.ts', {
		'utils/avoided-targets': avoidedTargets,
		'utils/cache': {default: {inHeap: () => false}},
		'utils/container': {default: {get: () => ({})}},
	});
	const role = new RelayHaulerRole();
	const resource = id => Object.assign(new Resource(), {id, resourceType: 'energy', amount: 100, pos: {roomName: 'W1N1'}});
	const full = {getFreeCapacity: () => 0, getCapacity: () => 2000, getUsedCapacity: () => 2000};
	const found = {
		dropped: [resource('best'), resource('next')],
		tombstones: [],
		ruins: [],
		structures: [{id: 'container', structureType: 'container', store: full}],
	};
	Game.getObjectById = id => found.dropped.find(item => item.id === id);
	const creep = {
		memory: {},
		heapMemory: {},
		pos: {roomName: 'W1N1', findInRange: (type, range, {filter}) =>found[type].filter(filter)},
		room: {enemyCreeps: {}},
	};
	const choose = () => {
		delete creep.heapMemory.pickupTarget;
		return role.getNearbyResourceTarget(creep)?.id;
	};

	assert.equal(choose(), 'best');
	avoidedTargets.avoidRescueTarget(creep, 'best');
	assert.equal(choose(), 'next');
	Game.time += 50;
	assert.equal(choose(), 'best');

	// The full container next to a used up pile.
	const usedUp = () => {
		creep.heapMemory.pickupTarget = 'gone';
		return role.getNearbyResourceTarget(creep)?.id;
	};

	assert.equal(usedUp(), 'container');
	avoidedTargets.avoidRescueTarget(creep, 'container');
	assert.equal(usedUp(), undefined);
});
