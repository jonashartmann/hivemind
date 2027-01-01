import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const values = object => Object.values(object);
globalThis._ = {
	sortBy: (list, iteratee) => [...list].sort((a, b) => iteratee(a) - iteratee(b)),
	filter: (object, predicate) => values(object).filter(predicate),
	find: (object, predicate) => values(object).find(predicate),
	each: (object, iteratee) => values(object).forEach(item => iteratee(item)),
};
globalThis.RESOURCE_ENERGY = 'energy';

function load(path, modules) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => modules[name] ?? {default: class {}}, module, module.exports);
	return module.exports.default;
}

const RemoteMinePrioritizer = load('../../src/empire/remote-mine-prioritizer.ts', {
	'settings-manager': {default: {get: () => null}},
	'room-intel': {getRoomIntel: () => ({isSourceKeeperRoom: () => false})},
	'utils/provocation': {isReservedByStrongerPlayer: () => false},
});

// The real process and prioritizer, with one home room with two spawns, and
// remote rooms with the given priorities and true returns.
const setup = (rooms, count) => {
	const operations = {};
	const logs = [];
	const started = {};
	const home = {name: 'W1N1', controller: {level: 4}, isMine: () => true};
	const spawn = {pos: {roomName: 'W1N1'}, isOperational: () => true};
	globalThis.Game = {
		time: 0,
		rooms: {W1N1: home},
		myRooms: [home],
		spawns: {Spawn1: spawn, Spawn2: spawn},
		powerCreeps: {},
		operationsByType: {mining: operations},
	};
	globalThis.Memory = {strategy: {remoteHarvesting: {currentCount: count, lastCheck: 0, rooms: []}}};

	class Operation {
		age = 0;
		setRoom(roomName) {
			this.roomName = roomName;
			operations[`mine:${roomName}`] = this;
			started[roomName] = (started[roomName] ?? 0) + 1;
		}

		getRoom() {
			return this.roomName;
		}

		getAge() {
			return this.age;
		}

		getStat(type) {
			if (type === 'cpu') return 1;
			// Young operations pay for creeps that have not delivered yet.
			return this.age < 3000 ? -10 : rooms[this.roomName].actual;
		}

		terminate() {
			delete operations[`mine:${this.roomName}`];
		}
	}

	const prioritizer = new RemoteMinePrioritizer({
		getAllKnownRooms: () => Object.keys(rooms),
		getHarvestPriority: roomName => rooms[roomName].priority,
		getOrigin: () => 'W1N1',
	}, {getAllSquads: () => ({})});
	const RemoteMiningProcess = load('../../src/process/strategy/mining.ts', {
		hivemind: {default: {log: () => ({info: (...args) => logs.push(args.join(' '))})}},
		'utils/container': {default: {get: () => prioritizer}},
		'operation/remote-mining': {default: Operation},
	});
	const process = Object.assign(Object.create(RemoteMiningProcess.prototype), {adjustRemoteMiningCount() {}});
	const memory = Memory.strategy.remoteHarvesting;

	// Runs the process every 50 ticks, like the kernel does.
	const run = ticks => {
		for (let i = 0; i < ticks; i += 50) {
			Game.time += 50;
			for (const operation of values(operations)) operation.age += 50;
			process.run();
		}
	};

	return {memory, operations, logs, started, run};
};

const two = () => ({A: {priority: 20, actual: 5}, B: {priority: 10, actual: 8}});

test('stores the return of a dropped room, and forgets it after 20,000 ticks', () => {
	const {memory, operations, run} = setup(two(), 2);
	run(4000);
	memory.currentCount = 1;
	run(50);
	assert.deepEqual(Object.keys(operations), ['mine:B']);
	const stored = {value: 5, time: Game.time};
	assert.deepEqual(memory.returns, {A: stored});

	// A young operation does not overwrite the stored value.
	memory.currentCount = 2;
	run(1000);
	assert.equal(Object.keys(operations).length, 2);
	memory.currentCount = 1;
	run(50);
	assert.deepEqual(Object.keys(operations), ['mine:B']);
	assert.deepEqual(memory.returns, {A: stored});

	run(stored.time + 20_000 - Game.time);
	assert.deepEqual(memory.returns, {A: stored});
	run(50);
	assert.equal(memory.returns.A, undefined);
});

test('logs start and stop once each', () => {
	const {memory, logs, run} = setup(two(), 1);
	run(500);
	assert.deepEqual(logs, ['Starting remote mining A - value 20.00 estimated']);
	memory.currentCount = 0;
	run(500);
	assert.deepEqual(logs.slice(1), ['Stopping remote mining A - value 20.00 estimated']);
});

test('does not swing between rooms', () => {
	const {memory, logs, started, run} = setup({
		A: {priority: 60, actual: 2},
		B: {priority: 50, actual: 12},
		C: {priority: 45, actual: -3},
		D: {priority: 40, actual: 9},
		E: {priority: 35, actual: 6},
		F: {priority: 30, actual: 15},
		G: {priority: 25, actual: 11},
	}, 5);
	run(10_000);
	const selected = [...memory.rooms].sort();
	const changes = logs.length;
	run(10_000);
	assert.equal(logs.length, changes, logs.join('; '));
	assert.deepEqual([...memory.rooms].sort(), selected);
	run(20_000);
	assert.ok(Math.max(...values(started)) <= 4, JSON.stringify(started));
});
