import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const sum = (list, iteratee = item => item) => list.reduce((total, item) => total + iteratee(item), 0);
globalThis._ = {sum, last: list => list.at(-1)};

function load(path, modules = {}) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => ({default: modules[name] ?? class {}}), module, module.exports);
	return module.exports.default;
}

const stats = load('../../src/utils/stats.ts');
const cpuBudget = load('../../src/utils/cpu-budget.ts', {'utils/stats': stats});

// A bot with CPU limit 20, running the process every 50 ticks like the kernel does.
const setup = ({count = 5, available = 10, myRooms = 2, operations = [{cpu: 1.5, age: 5000}], ownRooms} = {}) => {
	const logs = [];
	const RemoteMiningProcess = load('../../src/process/strategy/mining.ts', {
		hivemind: {log: () => ({info: (...args) => logs.push(args.join(' '))})},
		'utils/container': {get: () => ({
			getRoomsToMine: max => ({rooms: Array.from({length: Math.min(max, available)}, (_, i) => `W${i}N1`), maxRooms: available}),
		})},
		'utils/stats': stats,
		'utils/cpu-budget': cpuBudget,
	});
	globalThis.Memory = {strategy: {remoteHarvesting: {currentCount: count, lastCheck: 0, rooms: []}}};
	globalThis.Game = {
		time: 0,
		cpu: {limit: 20, bucket: 10_000},
		// Without `ownRooms` there is no developed room, so nothing is reserved.
		myRooms: ownRooms ?? Array.from({length: myRooms}, () => ({controller: {level: 1}})),
		rooms: {},
		notify() {},
		operationsByType: {room: Object.fromEntries((ownRooms ?? []).map(room => [`room:${room.name}`, {getStat: () => room.cpu}])), mining: Object.fromEntries(operations.map(({cpu, age}, i) => [`mine:${i}`, {getStat: () => cpu, getAge: () => age}]))},
	};
	const process = Object.assign(Object.create(RemoteMiningProcess.prototype), {manageOperations() {}});
	const memory = Memory.strategy.remoteHarvesting;

	// Records one tick. `current` is the bucket the process sees, if it differs from the recorded one.
	const tick = (bucket, cpu, current = bucket) => {
		Game.time++;
		Game.cpu.bucket = current;
		stats.recordStat('cpu_total', cpu);
		stats.recordStat('bucket', bucket);
		if (Game.time % 50 === 0) process.run();
	};

	// Returns every change of the count as [tick, new count].
	const run = (ticks, bucket, cpu, current) => {
		const changes = [];
		for (let i = 0; i < ticks; i++) {
			const before = memory.currentCount;
			tick(bucket, cpu, current);
			if (memory.currentCount !== before) changes.push([Game.time, memory.currentCount]);
		}

		return changes;
	};

	return {memory, logs, tick, run};
};

test('grows soon after the bucket is full again', () => {
	const {memory, run} = setup({count: 10});
	run(5000, 7000, 14);
	const low = memory.currentCount;
	assert.ok(low < 10);
	const changes = run(1000, 10_000, 14);
	assert.equal(changes[0]?.[1], low + 1);
});

test('does not grow when one more room does not fit', () => {
	const {memory, run} = setup({count: 10});
	run(5000, 7000, 17.6);
	const low = memory.currentCount;
	assert.deepEqual(run(10_000, 10_000, 17.6), []);
	assert.equal(memory.currentCount, low);
});

test('counts the last added room until it shows in the average', () => {
	for (const [cpu, delay] of [[15, 1000], [16, 2000]]) {
		const {run} = setup();
		const [[first], [second]] = run(5000, 10_000, cpu);
		assert.equal(second - first, delay);
	}
});

test('uses established operations for the cost of a room, or else the most expensive one', () => {
	const grows = operations => setup({operations}).run(2000, 10_000, 15).length > 0;
	assert.equal(grows([{cpu: 2, age: 1000}, {cpu: 9, age: 999}]), true);
	assert.equal(grows([{cpu: 1, age: 999}, {cpu: 4, age: 10}]), false);
	assert.equal(grows([]), true);
});

test('cuts once per 1000 ticks while the bucket is low and not recovering', () => {
	const {logs, run} = setup({count: 10});
	const changes = run(4000, 7500, 14, 7000);
	assert.deepEqual(changes.map(([, count]) => count), [9, 8, 7, 6].slice(0, changes.length));
	assert.ok(changes.length >= 3);
	assert.equal(changes[1][0] - changes[0][0], 1000);
	assert.equal(logs.length, changes.length);
});

test('does not cut while the bucket is recovering', () => {
	assert.deepEqual(setup().run(5000, 7500, 14, 9000), []);
});

test('the first cut removes a room in use', () => {
	const {run} = setup({count: 13});
	assert.equal(run(2000, 7500, 14)[0][1], 9);
});

test('changes nothing with a bucket average between 8000 and 9500', () => {
	const {logs, run} = setup();
	assert.deepEqual(run(5000, 9000, 14), []);
	assert.deepEqual(logs, []);
});

test('stays between 0 and the available rooms', () => {
	const low = setup({count: 2});
	low.run(5000, 5000, 14);
	assert.equal(low.memory.currentCount, 0);

	const high = setup({count: 2, available: 3});
	high.run(10_000, 10_000, 5);
	assert.equal(high.memory.currentCount, 3);
	assert.equal(high.memory.available, 3);
});

test('cuts with an empty bucket', () => {
	assert.equal(setup().run(2000, 0, 20)[0][1], 4);
});

test('changes nothing without averages', () => {
	const {memory, run} = setup();
	assert.deepEqual(run(900, 0, 20), []);
	assert.equal(memory.lastCheck, 0);
});

test('mines as much as possible with a single room', () => {
	const {memory, run} = setup({myRooms: 1});
	run(5000, 5000, 19);
	assert.equal(memory.currentCount, 20);
});

test('does not swing between cutting and growing', () => {
	const {memory, logs, tick} = setup({count: 10});
	const mined = [];
	let bucket = 10_000;
	let recovered = false;
	let cuts = 0;
	for (let time = 0; time < 40_000; time++) {
		const cpu = 9 + (1.5 * (mined[time - 1000] ?? 10));
		const before = memory.currentCount;
		tick(bucket, cpu);
		mined.push(memory.currentCount);
		if (recovered) {
			assert.ok(bucket > 8000, `bucket ${bucket} at ${time}`);
			assert.ok(memory.currentCount >= before, `cut at ${time}`);
		}

		if (memory.currentCount < before) cuts++;
		if (cuts > 0 && bucket === 10_000) recovered = true;
		bucket = Math.max(0, Math.min(10_000, bucket + 20 - cpu - 1.5));
	}

	assert.ok(recovered);
	assert.ok([5, 6].includes(memory.currentCount), `${memory.currentCount} rooms after ${cuts} cuts: ${logs.join('; ')}`);
});

const ownRoom = (name, cpu, storage = {}) => ({name, cpu, storage, controller: {level: 4}, sources: [1, 2]});

test('makes way for a running expansion', () => {
	const expanding = cpu => {
		const {run} = setup({ownRooms: [ownRoom('W1N1', 3), ownRoom('W2N2', 1)]});
		// Both rooms are developed, so only the target's 3 CPU are reserved.
		Memory.strategy.expand = {currentTarget: {roomName: 'W9N9'}};
		return run(7000, 10_000, cpu);
	};

	const changes = expanding(17);
	assert.deepEqual(changes.map(([, count]) => count), [4, 3, 2]);
	assert.equal(changes[1][0] - changes[0][0], 2000);
	assert.deepEqual(expanding(14), []);
});

test('keeps the bucket up while a new room grows', () => {
	for (const [rise, minimum] of [[10_000, 9000], [3000, 5000]]) {
		const ownRooms = [ownRoom('W1N1', 3), ownRoom('W3N3', 3)];
		const {memory, tick} = setup({count: 6, available: 7, operations: [{cpu: 1, age: 5000}], ownRooms});
		const newRoom = ownRoom('W2N2', 0, null);
		const mined = [];
		let bucket = 10_000;
		let lowest = bucket;
		let lastChange = 0;
		for (let time = 0; time < 60_000; time++) {
			if (time === 7000) Memory.strategy.expand = {currentTarget: {roomName: 'W2N2'}};
			if (time === 10_000) {
				ownRooms.push(newRoom);
				Game.operationsByType.room['room:W2N2'] = {getStat: () => newRoom.cpu};
				Game.rooms.W2N2 = {isMine: () => true};
			}

			newRoom.cpu = Math.max(0, Math.min(3, 3 * (time - 10_000) / rise));
			const expansionCreeps = time >= 10_000 && time < 25_000 ? 1.2 : 0;
			const cpu = 11.5 + (mined[time - 1000] ?? 6) + newRoom.cpu + expansionCreeps;
			const before = memory.currentCount;
			tick(bucket, cpu);
			mined.push(memory.currentCount);
			if (memory.currentCount !== before) lastChange = time;
			bucket = Math.max(0, Math.min(10_000, bucket + 20 - cpu - 1.5));
			lowest = Math.min(lowest, bucket);
		}

		assert.ok(lowest > minimum, `bucket down to ${lowest} when rising over ${rise}`);
		assert.ok(lastChange < 50_000, `count changed at ${lastChange}`);
	}
});
