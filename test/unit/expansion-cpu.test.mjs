import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../../src/process/strategy/expand.ts', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});

// Loads the process with its own heap, for a bot with CPU limit 20.
const setup = ({rooms, mining = [], average = 10, longAverage = average, gcl = 8, maxOwnedRooms = null, ready = true}) => {
	const logs = [];
	const evacuated = [];
	const info = {
		ownedRooms: rooms.length,
		rooms: {bestExpansion: {name: 'W9N9', score: 2}, worstRoom: {name: rooms.at(-1).name, score: 1}},
	};
	const modules = {
		'process/process': class {},
		hivemind: {
			segmentMemory: {isReady: () => ready},
			log: () => ({info: (...args) => logs.push(args.join(' ')), notify() {}}),
		},
		intershard: {getTotalOwnedRooms: () => rooms.length, getLocalMemory: () => ({info})},
		'settings-manager': {get: key => ({maxOwnedRooms, minOwnedRooms: 1})[key]},
		'utils/stats': {getStat: (key, interval) => (interval === 1000 ? average : longAverage)},
	};
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => ({default: modules[name]}), module, module.exports);

	const myRooms = rooms.map(({name, level = 4, storage = true}) => ({
		name,
		controller: {level},
		storage: storage ? {} : undefined,
		isMine: () => true,
		setEvacuating: () => evacuated.push(name),
	}));
	const operation = (cpu, locations) => ({getStat: () => cpu, getMiningLocationsByRoom: () => locations});
	globalThis.Memory = {strategy: {}};
	globalThis.Game = {
		cpu: {limit: 20},
		gcl: {level: gcl},
		myRooms,
		rooms: Object.fromEntries(myRooms.map(room => [room.name, room])),
		operationsByType: {
			room: Object.fromEntries(rooms.map(({name, cpu}) => [`room:${name}`, operation(cpu)])),
			mining: Object.fromEntries(mining.map(({cpu, sources}, i) => [`mine:${i}`, operation(cpu, sources)])),
		},
	};

	const process = Object.assign(Object.create(module.exports.default.prototype), {memory: {}});
	return {process, logs, evacuated};
};

const mayExpand = options => setup(options).process.mayExpand();

const developed = {name: 'W1N1', cpu: 4};
const remote = {cpu: 2, sources: {W1N1: ['a', 'b']}};

test('counts a new room with the CPU of a developed one', () => {
	const options = {rooms: [developed], mining: [remote]};
	assert.equal(mayExpand({...options, average: 13}), true);
	assert.equal(mayExpand({...options, average: 15}), false);
});

test('counts a new room with the most expensive developed room', () => {
	const rooms = [developed, {name: 'W2N2', cpu: 7}];
	assert.equal(mayExpand({rooms, average: 13}), true);
	assert.equal(mayExpand({rooms, average: 13.1}), false);
});

test('keeps CPU free for rooms that are not developed yet', () => {
	for (const young of [{storage: false}, {level: 3}]) {
		const rooms = [{name: 'W1N1', cpu: 6}, {name: 'W2N2', cpu: 2, ...young}];
		assert.equal(mayExpand({rooms, average: 10}), true);
		assert.equal(mayExpand({rooms, average: 10.1}), false);
	}
});

test('splits a mining operation by number of sources per room', () => {
	const rooms = [{name: 'W1N1', cpu: 4}, {name: 'W2N2', cpu: 1}];
	const mining = [{cpu: 4, sources: {W1N1: ['a'], W2N2: ['b']}}];
	assert.equal(mayExpand({rooms, mining, average: 14}), true);
	assert.equal(mayExpand({rooms, mining, average: 14.1}), false);
});

test('uses the higher CPU average', () => {
	const rooms = [{name: 'W1N1', cpu: 6}];
	assert.equal(mayExpand({rooms, average: 13, longAverage: 15}), false);
	assert.equal(mayExpand({rooms, average: 15, longAverage: 13}), false);
});

test('only applies the old limit without a developed room', () => {
	const rooms = [{name: 'W1N1', cpu: 12, storage: false}];
	assert.equal(mayExpand({rooms, average: 15}), true);
	assert.equal(mayExpand({rooms, average: 17}), false);
});

test('does not expand before segment memory is loaded', () => {
	assert.equal(mayExpand({rooms: [developed], ready: false}), false);
});

test('neither sums up nor logs while there is no room left to claim', () => {
	for (const options of [{gcl: 1}, {maxOwnedRooms: 1}]) {
		const {process, logs} = setup({rooms: [developed], ...options});
		globalThis.Game.operationsByType = null;
		assert.ok(!process.mayExpand());
		assert.deepEqual(logs, []);
	}
});

test('logs when the result of the CPU check changes', () => {
	const {process, logs} = setup({rooms: [developed]});
	process.mayExpand();
	process.mayExpand();
	assert.equal(logs.length, 1);
	globalThis.Game.cpu.limit = 13;
	process.mayExpand();
	assert.equal(logs.length, 2);
});

test('only gives up a room for an expansion it can afford afterwards', () => {
	const rooms = [{name: 'W1N1', cpu: 6}, {name: 'W2N2', cpu: 3}];
	const evacuate = options => {
		const {process, evacuated} = setup({rooms, ...options});
		process.abandonWeakRooms();
		return evacuated;
	};

	// Without W2N2, average - 3 + 6 has to fit into 20.
	assert.deepEqual(evacuate({average: 16}), ['W2N2']);
	assert.deepEqual(evacuate({average: 16, ready: false}), []);
	assert.deepEqual(evacuate({average: 18}), []);
	assert.deepEqual(evacuate({average: 18, maxOwnedRooms: 1}), ['W2N2']);
});
