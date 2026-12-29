import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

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
Object.assign(globalThis, {PowerCreep: class {}, FIND_CREEPS: [], FIND_STRUCTURES: []});

function load() {
	const source = readFileSync(new URL('../../src/utils/creep-progress.ts', import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	const hivemind = {log: (channel, room) => ({info: (...args) => lines.push([channel, room, ...args].join(' '))})};
	new Function('require', 'module', 'exports', outputText)(() => ({default: hivemind}), module, module.exports);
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
		...changes,
	};
	return creep;
}

// Runs the tracker for a number of ticks; game objects lose their per-tick properties.
function run(creep, ticks, tick = () => {}) {
	for (let i = 0; i < ticks; i++) {
		delete creep._movementGoal;
		delete creep._hasMoveIntent;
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

	run(creep, 145);
	assert.equal(lines.length, 0);
	run(creep, 500);
	assert.equal(lines.length, 1);
	Game.getObjectById = () => ({pos: pos(12, 12)});
	run(creep, 1);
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
