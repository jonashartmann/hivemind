import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// The source uses bare imports, so Node cannot import it directly.
const source = readFileSync(new URL('../../src/process/strategy/scout.ts', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}});

let sources = [];
const stubs = {
	'utils/container': {default: {}},
	'process/process': {default: class {}},
	hivemind: {default: {settings: {get: () => 3}}},
	intershard: {default: {}},
	'empire/remote-path-manager': {default: class {}},
	'room/room-status': {default: class {}},
	'utils/serialization': {},
	'room-intel': {getRoomIntel: () => ({getSourcePositions: () => sources})},
	'utils/room-name': {},
};
const module = {exports: {}};
new Function('require', 'module', 'exports', outputText)(name => stubs[name], module, module.exports);
const ScoutProcess = module.exports.default;

globalThis.SOURCE_ENERGY_CAPACITY = 3000;
globalThis.RoomPosition = class {
	constructor(x) {
		this.x = x;
	}
};

globalThis.Game = {map: {getRoomStatus: () => ({status: 'normal'})}};

// Each source's x is its path length, 0 means there is no path.
const scout = Object.create(ScoutProcess.prototype);
scout.roomStatus = {getDistanceToOrigin: () => 1};
scout.pathManager = {getPathFor: pos => pos.x ? Array.from({length: pos.x}) : null};

const cases = [
	['no source has a path', [0, 0], 0],
	['one of two sources has a path', [0, 60], 3000 / 60],
	['the shorter path counts', [100, 50], 3000 / 50],
	['very long paths are capped', [600], 3000 / 500],
];

for (const [name, lengths, score] of cases) {
	test(name, () => {
		sources = lengths.map(x => ({x, y: 0}));
		assert.equal(scout.calculateHarvestScore('W2N1'), score);
	});
}
