import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as avoidedTargets from '../../src/utils/avoided-targets.ts';

class RoomPosition {
	constructor(x, y, roomName) {
		Object.assign(this, {x, y, roomName});
	}

	getRangeTo(pos) {
		if (pos.roomName !== this.roomName) return Number.POSITIVE_INFINITY;
		return Math.max(Math.abs(pos.x - this.x), Math.abs(pos.y - this.y));
	}

	isEqualTo(pos) {
		return this.getRangeTo(pos) === 0;
	}

	findInRange(list) {
		return list.filter(item => this.getRangeTo(item.pos) <= 1);
	}
}

const lines = [];
const rescues = [];
Object.assign(globalThis, {PowerCreep: class {}, FIND_CREEPS: [], FIND_STRUCTURES: [], MOVE: 'move'});

function load() {
	const source = readFileSync(new URL('../../src/utils/creep-progress.ts', import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	const hivemind = {log: (channel, room) => ({
		info: (...args) => lines.push([channel, room, ...args].join(' ')),
		debug: (...args) => rescues.push([channel, room, ...args].join(' ')),
	})};
	new Function('require', 'module', 'exports', outputText)(name => (name === 'utils/avoided-targets' ? avoidedTargets : {default: hivemind}), module, module.exports);
	return module.exports;
}

const {trackProgress, getStuckCreeps} = load();
const pos = (x, y = 10, roomName = 'W1N1') => new RoomPosition(x, y, roomName);

function makeCreep(memory = {}, changes = {}) {
	const creep = {
		id: 'me',
		name: 'tester',
		pos: pos(10),
		used: 0,
		memory: {role: 'builder', ...memory},
		heapMemory: {},
		store: {getUsedCapacity: () => creep.used},
		getCachedPath: () => null,
		clearCachedPath() {
			creep.cleared = true;
		},
		stopNavMeshMove() {
			creep.navStopped = true;
		},
		getActiveBodyparts: () => 1,
		...changes,
	};
	return creep;
}

// Runs the tracker for a number of ticks; game objects lose their per-tick properties.
function run(creep, ticks, tick = () => {}) {
	for (let i = 0; i < ticks; i++) {
		delete creep._movementGoal;
		delete creep._hasMoveIntent;
		delete creep._stepAside;
		tick(creep, i);
		trackProgress(creep);
		Game.time++;
	}

	return creep.heapMemory.progress;
}

globalThis.Game = {time: 1, getObjectById: () => null, creeps: {}};

const goTo = (x, range = 0) => creep => {
	creep._movementGoal = {pos: pos(x), range};
};

test('a creep with a job that does not move is stuck', () => {
	for (const used of [0, 50]) {
		assert.equal(run(makeCreep({order: {type: 'build'}}, {used}), 50).stuck, 50);
	}

	assert.equal(run(makeCreep(), 50, goTo(20)).stuck, 50);
	const follower = makeCreep({}, {getCachedPath: () => [pos(11), pos(20)]});
	assert.equal(run(follower, 50, creep => {
		creep._hasMoveIntent = true;
	}).stuck, 50);
});

test('a long stuck creep that steps aside keeps its count until progress', () => {
	const creep = makeCreep();
	run(creep, 50, goTo(20));
	creep.pos = pos(11);
	assert.equal(run(creep, 1, goTo(20)).stuck, 50);
	assert.equal(run(creep, 100, goTo(20)).stuck, 150);

	creep.used = 10;
	assert.equal(run(creep, 5, goTo(20)).stuck, 0);

	run(creep, 60, goTo(20));
	creep.pos = pos(20);
	assert.equal(run(creep, 5).stuck, 0);
});

test('creeps are only looked at every 5th tick', () => {
	const creep = makeCreep({order: {type: 'build'}});
	assert.equal(run(creep, 5).stuck, 5);
	assert.equal(run(creep, 1).stuck, 10);
});

test('walking to a far target does not add stuck ticks', () => {
	const creep = makeCreep({order: {type: 'build'}});
	run(creep, 50);
	for (let x = 11; x < 110; x++) {
		creep.pos = pos(x);
		assert.equal(run(creep, 1, goTo(110)).stuck, 50);
	}

	creep.pos = pos(110);
	assert.equal(run(creep, 5).stuck, 0);
});

test('the creep manager tracks creeps whose role ran, and no throttled ones', () => {
	const source = readFileSync(new URL('../../src/creep-manager.ts', import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	let throttled = true;
	const stubs = {
		hivemind: {default: {}},
		'utils/throttle': {getThrottleOffset: () => 1, throttle: () => throttled},
		'utils/cpu': {timeCall(id, callback) {
			callback();
			return 0;
		}},
		'utils/creep-progress': {trackProgress},
		'utils/creep-cpu': {recordCreepCpu() {}},
	};
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {}, module, module.exports);
	globalThis._ = {each: (list, callback) => list.forEach(item => callback(item))};
	Game.cpu = {getUsed: () => 0, tickLimit: 500};

	const manager = new module.exports.default();
	manager.registerCreepRole('builder', {preRun: () => false});
	const creep = makeCreep({order: {type: 'build'}});
	manager.runCreepLogic(creep);
	assert.equal(creep.heapMemory.progress, undefined);

	throttled = false;
	manager.runCreepLogic(creep);
	assert.equal(creep.heapMemory.progress.stuck, 5);
});

test('working, moving, untracked and waiting creeps are not stuck', () => {
	const builder = makeCreep({order: {type: 'build'}}, {used: 500});
	assert.equal(run(builder, 100, creep => {
		creep.used -= 5;
	}).stuck, 0);

	assert.equal(run(makeCreep(), 100, (creep, i) => {
		creep.pos = pos(10 + (i % 2));
		goTo(40)(creep);
	}).stuck, 0);

	assert.equal(run(makeCreep({role: 'harvester', order: {type: 'build'}}), 100), undefined);

	const hauler = makeCreep({role: 'hauler.relay'});
	hauler.heapMemory.order = {type: 'transport'};
	assert.equal(run(hauler, 100).stuck, 0);
	hauler.memory.delivering = true;
	assert.equal(run(hauler, 50).stuck, 50);
});

test('a creep without a job is idle, not stuck', () => {
	for (const tick of [undefined, goTo(13, 3)]) {
		const state = run(makeCreep(), 50, tick);
		assert.deepEqual([state.stuck, state.idle], [0, 50]);
	}
});

test('stuck creeps are logged at 150 and 650 ticks', () => {
	lines.length = 0;
	globalThis.FIND_CREEPS.push(
		{id: 'other', name: 'blocker', pos: pos(11), memory: {role: 'upgrader'}},
		{id: 'far', name: 'bystander', pos: pos(15), memory: {role: 'upgrader'}},
	);
	globalThis.FIND_STRUCTURES.push(
		{structureType: 'extension', pos: pos(9), isWalkable: () => false},
		{structureType: 'road', pos: pos(10, 11), isWalkable: () => true},
	);
	const creep = makeCreep({order: {type: 'build', target: 'site1'}}, {used: 20});
	creep.store.energy = 20;

	// The role gives a new order after every rescue.
	const work = creep => {
		creep.memory.order = {type: 'build', target: 'site1'};
	};

	run(creep, 145, work);
	assert.equal(lines.length, 0);
	run(creep, 500, work);
	assert.equal(lines.length, 1);
	Game.getObjectById = () => ({pos: pos(12, 12)});
	run(creep, 1, work);
	assert.equal(lines.length, 2);

	for (const [line, ticks] of [[lines[0], 150], [lines[1], 650]]) {
		for (const part of ['stuck W1N1', 'tester', 'builder', 'W1N1 10,10', `${ticks} ticks`, '"energy":20', 'order build site1', 'blocker (upgrader) W1N1 11,10', 'extension W1N1 9,10']) {
			assert.ok(line.includes(part), `${part} missing in: ${line}`);
		}

		assert.doesNotMatch(line, /error|exception|\bat .+:\d+|bystander|road/i);
	}

	assert.ok(lines[1].includes('W1N1 12,12'));

	lines.length = 0;
	run(makeCreep(), 150, goTo(20));
	assert.ok(lines[0].includes('goal W1N1 20,10 range 0'));
});

// Gives a creep its order again, unless the target is avoided.
const orderUnlessAvoided = target => creep => {
	if (!avoidedTargets.isAvoided(creep, target)) creep.memory.order = {type: 'build', target};
};

test('a creep with an order is rescued after 50 ticks', () => {
	for (const used of [0, 50]) {
		rescues.length = 0;
		const creep = makeCreep({order: {type: 'build', target: 'site'}, go: {}, source: 'kept'}, {used});
		Object.assign(creep.heapMemory, {_walk: {}, _stuckDetection: [], _pathFailure: {}});
		run(creep, 45);
		assert.ok(creep.memory.order);
		run(creep, 1);
		assert.equal(creep._stepAside, true);
		assert.deepEqual(creep.memory, {role: 'builder', source: 'kept'});
		assert.ok(creep.cleared && creep.navStopped);
		assert.ok(avoidedTargets.isAvoided(creep, 'site'));
		assert.deepEqual(Object.keys(creep.heapMemory).sort(), ['_pathFailure', 'avoidedTargets', 'progress']);
		assert.equal(rescues.length, 1);
		assert.equal(rescues[0], 'stuck W1N1 tester W1N1 10,10 rescued, avoiding site for 50 ticks');
	}

	const creep = makeCreep({order: {type: 'drop'}});
	run(creep, 46);
	assert.equal(creep.memory.order, undefined);
	assert.equal(creep._stepAside, true);
	assert.equal(creep.heapMemory.avoidedTargets, undefined);
});

test('without an order the kept target at the movement goal is avoided', () => {
	Game.getObjectById = id => ({pos: pos(id === 'elsewhere' ? 30 : 20)});
	const builder = makeCreep({buildTarget: 'site', repairTarget: 'elsewhere'});
	run(builder, 46, goTo(20));
	assert.equal(builder._stepAside, true);
	assert.ok(builder.cleared && builder.navStopped);
	assert.deepEqual(builder.memory, {role: 'builder'});
	assert.deepEqual(Object.keys(builder.heapMemory.avoidedTargets), ['site']);

	for (const [key, avoided] of [['pickupTarget', ['pile']], ['deliveryTarget', []]]) {
		const hauler = makeCreep({role: 'hauler.relay'});
		hauler.heapMemory[key] = 'pile';
		run(hauler, 46, goTo(20));
		assert.equal(hauler._stepAside, true);
		assert.equal(hauler.heapMemory[key], undefined);
		assert.deepEqual(Object.keys(hauler.heapMemory.avoidedTargets ?? {}), avoided);
	}

	Game.getObjectById = () => null;
});

test('a creep blocked again after stepping aside is logged at 150 ticks', () => {
	lines.length = 0;
	const creep = makeCreep();
	run(creep, 50, orderUnlessAvoided('a'));
	creep.pos = pos(11);
	run(creep, 1, orderUnlessAvoided('b'));
	run(creep, 99, orderUnlessAvoided('b'));
	assert.equal(lines.length, 0);
	run(creep, 5, orderUnlessAvoided('b'));
	assert.equal(lines.length, 1);

	lines.length = 0;
	const unreachable = makeCreep();
	assert.ok(run(unreachable, 150, orderUnlessAvoided('a')).stuck >= 150);
	assert.equal(lines.length, 1);
});

test('a creep that gets its target back has 50 ticks to reach it', () => {
	const creep = makeCreep();
	run(creep, 50, orderUnlessAvoided('a'));
	assert.equal(creep.memory.order, undefined);
	while (!creep.memory.order) run(creep, 1, orderUnlessAvoided('a'));
	// The avoid time ran out, and it got its order back this tick.
	run(creep, 40, orderUnlessAvoided('a'));
	assert.ok(creep.memory.order);
	run(creep, 10, orderUnlessAvoided('a'));
	assert.equal(creep.memory.order, undefined);
});

test('working, moving, tired and untracked creeps are not rescued', () => {
	const order = {type: 'build', target: 'site'};
	const cases = [
		[{}, {used: 500}, creep => {
			creep.used -= 5;
		}],
		[{}, {}, (creep, i) => {
			creep.pos = pos(10 + (Math.floor(i / 5) % 2));
		}],
		[{}, {fatigue: 10}],
		[{role: 'harvester'}, {}],
	];
	for (const [memory, changes, tick] of cases) {
		const creep = makeCreep({order, ...memory}, changes);
		const state = run(creep, 200, tick);
		assert.equal(state?.stuck ?? 0, 0);
		assert.equal(creep.memory.order, order);
		assert.equal(creep.heapMemory.avoidedTargets, undefined);
	}

	// Without MOVE parts, fatigue does not wear off.
	const broken = makeCreep({order}, {fatigue: 10, getActiveBodyparts: () => 0});
	assert.equal(run(broken, 45).stuck, 45);
});

test('stats count stuck and idle creeps by room', () => {
	const creep = (roomName, stuck, idle) => ({pos: pos(10, 10, roomName), heapMemory: {progress: {stuck, idle}}});
	Game.creeps = {
		a: creep('W1N1', 50, 0),
		b: creep('W1N1', 200, 0),
		c: creep('W1N1', 0, 50),
		d: creep('W2N1', 0, 80),
		e: creep('W3N1', 49, 0),
		f: {pos: pos(10, 10, 'W3N1'), heapMemory: {}},
	};

	assert.deepEqual(getStuckCreeps(), {
		W1N1: {stuck: 2, stuckTicksMax: 200, idle: 1},
		W2N1: {stuck: 0, stuckTicksMax: 0, idle: 1},
	});
});
