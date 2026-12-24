import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import {getRoomManagerInterval} from '../../src/utils/room-manager-interval.ts';

globalThis.FIND_MY_SPAWNS = 112;

const source = readFileSync(new URL('../../src/process/strategy/expand.ts', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
const module = {exports: {}};
new Function('require', 'module', 'exports', outputText)(() => ({default: class {}}), module, module.exports);
const {default: ExpandProcess} = module.exports;

// Construction sites are not returned by FIND_MY_SPAWNS.
const createRoom = (my, spawns) => ({
	controller: {my, level: 1, pos: {}},
	isMine: () => my,
	find: type => (type === FIND_MY_SPAWNS ? spawns : [{structureType: 'spawn'}]),
});

test('sends 4 builders only while a claimed room has no spawn', () => {
	const units = {builder: 2};
	const squad = {setTarget() {}, setUnitCount: (type, count) => {
		units[type] = count;
	}};
	const process = Object.assign(Object.create(ExpandProcess.prototype), {
		memory: {currentTarget: {roomName: 'W1N1'}},
		squadManager: {getOrCreateSquad: () => squad},
		manageExpansionSupport() {},
		checkAccessPath() {},
		checkClaimPath() {},
		hasExpansionFailed: () => false,
	});

	for (const [my, spawns, builders] of [[false, [], 2], [true, [], 4], [true, [{}], 2]]) {
		globalThis.Game = {time: 1000, rooms: {W1N1: createRoom(my, spawns)}};
		process.manageCurrentExpansion();
		assert.equal(units.builder, builders);
	}
});

test('runs the room manager more often in an owned room without spawn', () => {
	assert.equal(getRoomManagerInterval(createRoom(true, []), false), 20);
	assert.equal(getRoomManagerInterval(createRoom(true, [{}]), false), 100);
	assert.equal(getRoomManagerInterval(createRoom(false, []), false), 100);
	assert.equal(getRoomManagerInterval(createRoom(true, []), true), 0);
});
