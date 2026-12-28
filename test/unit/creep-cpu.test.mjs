import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as creepCpu from '../../src/utils/creep-cpu.ts';

const {recordCreepCpu, getTopCreepCpu} = creepCpu;

const creep = (name, role) => ({name, memory: {role}, room: {name: 'W1N1'}, pos: {x: 10, y: 10}, heapMemory: {_tO: 1}});

globalThis._ = {
	each: (list, callback) => Object.values(list).forEach(value => callback(value)),
	keys: object => Object.keys(object),
};

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

test('the highest sum wins and values older than 100 ticks drop out', () => {
	globalThis.Game = {time: 1000, creeps: {a: creep('a', 'builder'), b: creep('b', 'scout')}, powerCreeps: {}};
	assert.equal(getTopCreepCpu(), undefined);

	recordCreepCpu('a', 5);
	Game.time = 1050;
	recordCreepCpu('b', 2);
	recordCreepCpu('b', 1);
	assert.deepEqual(getTopCreepCpu(), {name: 'a', role: 'builder', room: 'W1N1', cpu: 5});

	Game.time = 1099;
	assert.equal(getTopCreepCpu().cpu, 5);
	Game.time = 1100;
	assert.deepEqual(getTopCreepCpu(), {name: 'b', role: 'scout', room: 'W1N1', cpu: 3});

	// The slot of an expired step is reused from 0.
	recordCreepCpu('a', 1);
	Game.time = 1150;
	assert.deepEqual(getTopCreepCpu(), {name: 'a', role: 'builder', room: 'W1N1', cpu: 1});
});

test('dead creeps are removed', () => {
	globalThis.Game = {time: 2000, creeps: {dead: creep('dead', 'builder'), alive: creep('alive', 'scout')}, powerCreeps: {}};
	recordCreepCpu('dead', 9);
	recordCreepCpu('alive', 1);
	const {dead} = Game.creeps;
	delete Game.creeps.dead;
	assert.equal(getTopCreepCpu().name, 'alive');

	Game.creeps.dead = dead;
	assert.equal(getTopCreepCpu().name, 'alive');
});

test('throttled ticks count as 0', () => {
	let throttled = false;
	const CreepManager = load('../../src/creep-manager.ts', {
		'utils/creep-cpu': creepCpu,
		'utils/creep-progress': {trackProgress() {}},
		'utils/cpu': {timeCall(key, callback) {
			callback();
			return 2;
		}},
		'utils/throttle': {getThrottleOffset: () => 1, throttle: () => throttled},
	}).default;
	const worker = creep('worker', 'worker');
	globalThis.Game = {time: 3000, creeps: {worker}, powerCreeps: {}, operations: {}, cpu: {getUsed: () => 0, tickLimit: 500}};
	const manager = new CreepManager();
	manager.registerCreepRole('worker', {run() {}});

	manager.runCreepLogic(worker);
	throttled = true;
	Game.time++;
	manager.runCreepLogic(worker);
	assert.equal(getTopCreepCpu().cpu, 2);
});
