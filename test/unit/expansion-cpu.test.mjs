import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

globalThis.SOURCE_ENERGY_CAPACITY = 3000;
globalThis.ENERGY_REGEN_TIME = 300;

function load(path, modules) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => ({default: modules[name]}), module, module.exports);
	return module.exports.default;
}

const cpuBudget = load('../../src/utils/cpu-budget.ts', {});

// Loads the process with its own heap, for a bot with CPU limit 20.
const setup = ({rooms, mining = [], remoteRooms = [], target, average = 10, longAverage = average, gcl = 8, maxOwnedRooms = null, ready = true}) => {
	const logs = [];
	const evacuated = [];
	const info = {
		ownedRooms: rooms.length,
		rooms: {bestExpansion: {name: 'W9N9', score: 2}, worstRoom: {name: rooms.at(-1).name, score: 1}},
	};
	const modules = {
		'utils/cpu-budget': cpuBudget,
		'utils/container': {get: () => ({getMeasuredReturn: i => mining[i].value})},
		'process/process': class {},
		hivemind: {
			segmentMemory: {isReady: () => ready},
			log: () => ({info: (...args) => logs.push(args.join(' ')), notify() {}}),
		},
		intershard: {getTotalOwnedRooms: () => rooms.length, getLocalMemory: () => ({info})},
		'settings-manager': {get: key => ({maxOwnedRooms, minOwnedRooms: 1})[key]},
		'utils/stats': {getStat: (key, interval) => (interval === 1000 ? average : longAverage)},
	};
	const ExpandProcess = load('../../src/process/strategy/expand.ts', modules);

	const myRooms = rooms.map(({name, level = 4, storage = true, sources = 2}) => ({
		name,
		sources: Array.from({length: sources}),
		controller: {level},
		storage: storage ? {} : undefined,
		isMine: () => true,
		setEvacuating: () => evacuated.push(name),
	}));
	const operation = (cpu, room) => ({getStat: () => cpu, getRoom: () => room});
	globalThis.Memory = {strategy: {remoteHarvesting: {currentCount: remoteRooms.length, rooms: remoteRooms},expand: {currentTarget: target && {roomName: target}}}};
	globalThis.Game = {
		cpu: {limit: 20},
		gcl: {level: gcl},
		myRooms,
		rooms: Object.fromEntries(myRooms.map(room => [room.name, room])),
		operationsByType: {
			room: Object.fromEntries(rooms.map(({name, cpu}) => [`room:${name}`, operation(cpu)])),
			mining: Object.fromEntries(mining.map(({cpu}, i) => [`mine:${i}`, operation(cpu, i)])),
		},
	};

	const process = Object.assign(Object.create(ExpandProcess.prototype), {memory: {}});
	return {process, logs, evacuated};
};

const mayExpand = options => setup(options).process.mayExpand();

const developed = {name: 'W1N1', cpu: 4};

// A room with 2 sources using 3 CPU returns 6.67.
const home = {name: 'W1N1', cpu: 3};

test('counts a new room with the CPU of a developed one, without remote rooms', () => {
	const options = {rooms: [developed], mining: [{cpu: 2, value: 8}]};
	assert.equal(mayExpand({...options, average: 14}), true);
	assert.equal(mayExpand({...options, average: 14.1}), false);
});

test('counts a new room with the most expensive developed room', () => {
	const rooms = [developed, {name: 'W2N2', cpu: 7}];
	assert.equal(mayExpand({rooms, average: 11}), true);
	assert.equal(mayExpand({rooms, average: 11.1}), false);
});

test('releases remote rooms with a low return', () => {
	const mining = [{cpu: 1.5, value: 2}, {cpu: 1, value: 3}, {cpu: 1, value: 8}];
	assert.equal(mayExpand({rooms: [home], mining, average: 17}), true);
	assert.equal(mayExpand({rooms: [home], mining, average: 18}), false);
	assert.equal(mayExpand({rooms: [home], mining: mining.map(room => ({...room, value: 8})), average: 17}), false);
});

test('only releases remote rooms with a measured return below two thirds of a new room', () => {
	const options = value => ({rooms: [home], mining: [{cpu: 2, value}], average: 17});
	assert.equal(mayExpand(options(4.4)), true);
	assert.equal(mayExpand(options(4.5)), false);
	assert.equal(mayExpand(options(null)), false);
});

test('judges the return of a new room by the sources of the most expensive one', () => {
	const rooms = [{...home, sources: 1}];
	assert.equal(mayExpand({rooms, mining: [{cpu: 2, value: 3}], average: 17}), false);
});

test('allows a high average with few remote rooms, if the sum fits', () => {
	assert.equal(mayExpand({rooms: [{name: 'W1N1', cpu: 1}], average: 17}), true);
});

test('keeps CPU free for rooms that are not developed yet', () => {
	for (const young of [{storage: false}, {level: 3}]) {
		const rooms = [home, {name: 'W2N2', cpu: 1, ...young}];
		assert.equal(mayExpand({rooms, average: 13}), true);
		assert.equal(mayExpand({rooms, average: 13.1}), false);
	}
});

test('uses the higher CPU average', () => {
	const rooms = [{name: 'W1N1', cpu: 6}];
	assert.equal(mayExpand({rooms, average: 11, longAverage: 13}), false);
	assert.equal(mayExpand({rooms, average: 13, longAverage: 11}), false);
});

test('only applies the old limit without a developed room', () => {
	const rooms = [{name: 'W1N1', cpu: 12, storage: false}];
	assert.equal(mayExpand({rooms, average: 15}), true);
	assert.equal(mayExpand({rooms, average: 17}), false);
});

test('reserves CPU for young rooms and a running expansion', () => {
	const reserved = (rooms, target) => {
		setup({rooms, target});
		return cpuBudget.getReservedCpu();
	};

	const young = {name: 'W2N2', cpu: 1, storage: false};
	assert.equal(reserved([home], 'W9N9'), 3);
	assert.equal(reserved([home, young], 'W2N2'), 2);
	assert.equal(reserved([home, {name: 'W2N2', cpu: 3}], 'W2N2'), 0);
	assert.equal(reserved([young], 'W9N9'), 0);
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

const evacuate = options => {
	const {process, evacuated} = setup({rooms: [{name: 'W1N1', cpu: 6}, {name: 'W2N2', cpu: 5}], ...options});
	process.abandonWeakRooms();
	return evacuated;
};

test('only gives up a room for an expansion it can afford afterwards', () => {
	// Without W2N2, average - 5 + 6 has to fit into 18.
	assert.deepEqual(evacuate({average: 16}), ['W2N2']);
	assert.deepEqual(evacuate({average: 16, ready: false}), []);
	assert.deepEqual(evacuate({average: 18}), []);
	assert.deepEqual(evacuate({average: 18, maxOwnedRooms: 1}), ['W2N2']);
});

test('does not give up a room to save CPU while a remote room is in use', () => {
	assert.deepEqual(evacuate({average: 16, remoteRooms: ['W3N3']}), []);
	assert.deepEqual(evacuate({average: 16, remoteRooms: ['W3N3'], maxOwnedRooms: 1}), ['W2N2']);
});
