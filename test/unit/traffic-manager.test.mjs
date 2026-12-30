import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import {handleMapArea} from '../../src/utils/map.ts';

let creeps = [];
const at = (x, y) => creeps.filter(creep => creep.pos.x === x && creep.pos.y === y);

class RoomPosition {
	constructor(x, y, roomName = 'W1N1') {
		Object.assign(this, {x, y, roomName});
	}

	getRangeTo(other) {
		const pos = other.pos ?? other;
		return Math.max(Math.abs(pos.x - this.x), Math.abs(pos.y - this.y));
	}

	isEqualTo(pos) {
		return this.getRangeTo(pos) === 0;
	}

	lookFor(type) {
		return type === 'creep' ? at(this.x, this.y) : [];
	}

	findInRange() {
		return creeps.filter(creep => creep.my && this.getRangeTo(creep.pos) <= 1);
	}

	getDirectionTo(pos) {
		return [pos.x, pos.y].join(',');
	}
}

Object.assign(globalThis, {
	RoomPosition,
	Creep: class {},
	FIND_MY_CREEPS: 'myCreeps',
	LOOK_CREEPS: 'creep',
	LOOK_POWER_CREEPS: 'powerCreep',
	TERRAIN_MASK_WALL: 1,
	Game: {creeps: {}, powerCreeps: {}},
	_: {
		each: (list, callback) => Object.values(list).forEach(item => callback(item)),
		filter: (list, predicate) => Object.values(list).filter(predicate),
		values: object => Object.values(object),
	},
});

let walls = new Set();
const matrix = {get: (x, y) => (walls.has(`${x},${y}`) ? 255 : 0)};
const source = readFileSync(new URL('../../src/creep/traffic-manager.ts', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
const module = {exports: {}};
new Function('require', 'module', 'exports', outputText)(name => ({
	'utils/cost-matrix': {getCostMatrix: () => matrix, getDangerMatrix: () => ({get: () => 0})},
	'utils/map': {handleMapArea},
})[name], module, module.exports);
const TrafficManager = module.exports.default;

function makeCreep(x, y, changes = {}) {
	const creep = {
		my: true,
		pos: new RoomPosition(x, y),
		memory: {},
		room: {name: 'W1N1', getTerrain: () => ({get: () => 0}), visual: {line() {}}},
		moves: [],
		move(direction) {
			creep.moves.push(direction);
		},
		cancelOrder() {
			creep.moves = [];
		},
		...changes,
	};
	return creep;
}

// Surrounds a creep at x, 10 with walls, except for the given tiles.
function run(marked, others, open) {
	creeps = [marked, ...others];
	walls = new Set();
	for (let x = marked.pos.x - 2; x <= marked.pos.x + 2; x++) {
		for (let y = 8; y <= 12; y++) walls.add(`${x},${y}`);
	}

	for (const tile of [`${marked.pos.x},10`, ...others.map(creep => `${creep.pos.x},${creep.pos.y}`), ...open]) walls.delete(tile);
	Game.creeps = creeps;
	marked._stepAside = true;
	// The move its role chose for this tick.
	marked._hasMoveIntent = true;
	marked.moves = ['old'];
	new TrafficManager().manageTraffic();
}

test('a marked creep moves to a free tile, never onto an exit tile', () => {
	const creep = makeCreep(10, 10);
	run(creep, [], ['11,10']);
	assert.deepEqual(creep.moves, ['11,10']);

	const nearExit = makeCreep(1, 10);
	run(nearExit, [], ['0,9', '0,10', '0,11', '2,10']);
	assert.deepEqual(nearExit.moves, ['2,10']);
});

test('with no free tile a neighbour of ours is pushed', () => {
	const creep = makeCreep(10, 10);
	const neighbour = makeCreep(11, 10);
	run(creep, [neighbour], ['12,10']);
	assert.deepEqual(neighbour.moves, ['12,10']);
	assert.deepEqual(creep.moves, ['11,10']);
});

test('what a marked creep asked of its old way does not move it back', () => {
	const creep = makeCreep(10, 10);
	Object.setPrototypeOf(creep, Creep.prototype);
	const blocker = makeCreep(9, 10, {_blockingCreepMovement: creep});
	run(creep, [blocker], ['11,10']);
	assert.deepEqual(creep.moves, ['11,10']);
	assert.deepEqual(blocker.moves, []);
});

test('a neighbour a marked creep had asked to move can still be pushed', () => {
	const creep = makeCreep(10, 10);
	Object.setPrototypeOf(creep, Creep.prototype);
	const neighbour = makeCreep(11, 10, {_blockingCreepMovement: creep});
	run(creep, [neighbour], ['12,10']);
	assert.deepEqual(neighbour.moves, ['12,10']);
	assert.deepEqual(creep.moves, ['11,10']);
});

test('two marked creeps in a row do not undo each other', () => {
	const creep = makeCreep(10, 10);
	const neighbour = makeCreep(11, 10, {_stepAside: true, _hasMoveIntent: true});
	run(creep, [neighbour], ['12,10']);
	assert.deepEqual(neighbour.moves, ['12,10']);
	assert.deepEqual(creep.moves, ['11,10']);
});

test('a creep walled in by others has no move intent', () => {
	for (const others of [[], [makeCreep(11, 10, {my: false})], [makeCreep(11, 10)]]) {
		const creep = makeCreep(10, 10);
		run(creep, others, []);
		assert.deepEqual(creep.moves, []);
		assert.ok(!creep._hasMoveIntent);
	}
});
