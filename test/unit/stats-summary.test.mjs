import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {}, module, module.exports);
	return module.exports;
}

Object.assign(globalThis, {PowerCreep: class {}});

// A fresh heap, as after a global reset.
function setup() {
	const lines = [];
	const hivemind = {default: {log: () => ({info: (...args) => lines.push(args.join(' '))})}};
	const progress = load('../../src/utils/creep-progress.ts', {hivemind});
	const {default: logStatsSummary} = load('../../src/utils/stats-summary.ts', {hivemind, 'utils/creep-progress': progress});
	return {lines, trackProgress: progress.trackProgress, logStatsSummary};
}

const totals = (cpu, energyHarvested, energyDelivered) => ({cpu, energyHarvested, energyDelivered});
const emptyStats = () => ({cpu: {bucket: 9000}, creeps: {}, creepCpu: {}, rooms: {}, remotes: {}, totals: totals(0, 0, 0)});

// Runs until the given tick, with counters that grow by the given amounts each tick.
function run({logStatsSummary}, until, [cpu, harvested, delivered], tick = () => {}) {
	while (Game.time < until) {
		Game.time++;
		const {totals} = Memory.stats;
		totals.cpu += cpu;
		totals.energyHarvested += harvested;
		totals.energyDelivered += delivered;
		tick();
		logStatsSummary();
	}
}

test('a summary covers the 1,000 ticks since the previous one', () => {
	const context = setup();
	const {lines, logStatsSummary} = context;
	globalThis.Game = {time: 500, creeps: {}};
	globalThis.Memory = {stats: {
		...emptyStats(),
		creeps: {builder: 2},
		creepCpu: {builder: 0.514, scout: 0},
		rooms: {W1N1: {cpu: 3.2}, W2N1: {}},
		remotes: {W1N2: {cpu: 0.5, energy: 4, age: 80}, W1N3: {cpu: 0, energy: -2, age: 1}},
		totals: totals(100, 200, 300),
	}};
	logStatsSummary();
	run(context, 1499, [10, 12, 8]);
	assert.equal(lines.length, 0);

	run(context, 1500, [10, 12, 8]);
	assert.deepEqual(lines, [
		'Last 1000 ticks: CPU 10, bucket 9000, harvested 12/tick, delivered 8/tick, energy per CPU 2',
		'CPU (creeps) per role: builder 0.51 (2)',
		'CPU per room: W1N1 3.2, W2N1 0',
		'Remotes: W1N2 CPU 0.5, energy 4, per CPU 8, age 80; W1N3 CPU 0, energy -2, per CPU 0, age 1',
	]);

	lines.length = 0;
	run(context, 2499, [5, 30, 0]);
	assert.equal(lines.length, 0);
	run(context, 2500, [5, 30, 0]);
	assert.equal(lines[0], 'Last 1000 ticks: CPU 5, bucket 9000, harvested 30/tick, delivered 0/tick, energy per CPU 6');
});

test('without creeps, remote rooms or CPU there are no invalid numbers', () => {
	const context = setup();
	globalThis.Game = {time: 0, creeps: {}};
	globalThis.Memory = {stats: emptyStats()};
	context.logStatsSummary();
	run(context, 1000, [0, 0, 0]);
	assert.equal(context.lines.length, 4);
	assert.doesNotMatch(context.lines.join('\n'), /NaN|Infinity|undefined|error|exception/i);
});

// A creep that has an order while hasWork() is true.
function makeCreep(memory, hasWork, isStill = true) {
	const creep = {
		pos: {roomName: 'W1N1', isEqualTo: () => isStill},
		fatigue: 0,
		heapMemory: {},
		// Progress now and then, so a standing creep with an order is not rescued.
		store: {getUsedCapacity: () => Math.floor(Game.time / 40)},
		getCachedPath: () => null,
		memory: {role: 'transporter', ...memory},
	};
	creep.work = () => {
		creep.memory.order = hasWork() ? {type: 'transport'} : undefined;
	};

	return creep;
}

function track(trackProgress) {
	for (const creep of Object.values(Game.creeps)) {
		creep.work();
		trackProgress(creep);
	}
}

const workLines = lines => lines.filter(line => line.startsWith('Time with work'));

test('the share of time with work is counted per role and home room', () => {
	const context = setup();
	const {lines, trackProgress, logStatsSummary} = context;
	globalThis.Game = {time: 0, creeps: {}};
	// Changes every 20 ticks, so the creep never waits 50 ticks in a row.
	const half = makeCreep({singleRoom: 'W1N1'}, () => Game.time % 40 < 20);
	const busy = makeCreep({sourceRoom: 'W2N1'}, () => true, false);
	Game.creeps = {half, busy};
	const tick = () => track(trackProgress);

	globalThis.Memory = {stats: emptyStats()};
	tick();
	logStatsSummary();
	run(context, 1000, [1, 0, 0], tick);
	assert.deepEqual(workLines(lines), [
		'Time with work, W1N1: transporter 50% of 1',
		'Time with work, W2N1: transporter 100% of 1',
	]);

	lines.length = 0;
	delete Game.creeps.half;
	run(context, 2000, [1, 0, 0], tick);
	assert.deepEqual(workLines(lines), ['Time with work, W2N1: transporter 100% of 1']);
});

test('after a global reset the line says how many ticks the samples cover', () => {
	const context = setup();
	const {lines, trackProgress} = context;
	globalThis.Game = {time: 600, creeps: {creep: makeCreep({}, () => true, false)}};
	globalThis.Memory = {stats: emptyStats(), statsSummary: {time: 0, ...totals(0, 0, 0)}};
	run(context, 1000, [1, 0, 0], () => track(trackProgress));
	assert.deepEqual(workLines(lines), ['Time with work, W1N1 (last 399 ticks): transporter 100% of 1']);
});
