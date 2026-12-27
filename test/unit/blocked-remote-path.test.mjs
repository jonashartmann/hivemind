import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

Object.assign(globalThis, {
	LOOK_STRUCTURES: 'structure',
	LOOK_CONSTRUCTION_SITES: 'constructionSite',
	STRUCTURE_PORTAL: 'portal',
	STRUCTURE_RAMPART: 'rampart',
	STRUCTURE_INVADER_CORE: 'invaderCore',
	OBSTACLE_OBJECT_TYPES: ['constructedWall', 'storage', 'spawn', 'invaderCore'],
	CONSTRUCTION_COST: {constructedWall: 1, storage: 30_000, spawn: 15_000, rampart: 1},
	_: {
		each: (object, callback) => {
			for (const [key, value] of Object.entries(object ?? {})) callback(value, key);
		},
		flatten: list => list.flat(),
		groupBy: (list, iteratee) => Object.groupBy(list, iteratee),
		values: object => Object.values(object),
	},
});

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

const key = (x, y) => x * 50 + y;
const source = 'W1N2@0x0';

// Home is W1N1, the remote is W1N2. The path crosses the tiles (10, 10) and (11, 11) there.
function setup() {
	const logs = [];
	const segments = {};
	const obstacles = new Set([key(10, 10)]);
	const tiles = {};
	const stubs = {
		hivemind: {default: {
			segmentMemory: {
				isReady: () => true,
				has: id => id in segments,
				set: (id, value) => {
					segments[id] = value;
				},
				get: id => segments[id],
			},
			relations: {isNpc: () => false, isAlly: () => false},
			log: () => ({info: (...args) => logs.push(args.join(' '))}),
		}},
		'utils/cache': {default: {inHeap: (id, ttl, callback) => callback(), inObject: (object, id, ttl, callback) => callback()}},
		'utils/container': {default: {get() {}}},
		'utils/serialization': {
			serializeCoords: key,
			encodePosition: position => `${position.roomName}@${position.x}x${position.y}`,
		},
		'utils/account': {getUsername: () => 'me'},
		'utils/cost-matrix': {getCostMatrix: () => ({get: (x, y) => (obstacles.has(key(x, y)) ? 255 : 0)})},
		'room-defense': {ENEMY_STRENGTH_NORMAL: 2},
		'empire/remote-path-manager': {default: class {
			expirePath() {}
		}},
	};
	const intelModule = {};
	stubs['room-intel'] = intelModule;
	stubs['utils/provocation'] = load('../../src/utils/provocation.ts', stubs);
	Object.assign(intelModule, load('../../src/room-intel.ts', stubs));
	stubs['operation/operation'] = load('../../src/operation/operation.ts', stubs);
	stubs['spawn-role/spawn-role'] = load('../../src/spawn-role/spawn-role.ts', stubs);
	const {default: RemoteMiningOperation} = load('../../src/operation/remote-mining.ts', stubs);
	const {default: RemoteMiningSpawnRole} = load('../../src/spawn-role/remote-mining.ts', stubs);

	const position = (x, y, roomName = 'W1N2') => ({x, y, roomName, lookFor: type => tiles[key(x, y)]?.[type] ?? []});
	const room = {name: 'W1N2', isMine: () => false, controller: {}, enemyCreeps: {}};
	const path = [position(1, 1), position(10, 10), position(11, 11), position(25, 25, 'W1N1')];

	globalThis.Memory = {operations: {}, rooms: {}, strongerPlayers: {strong: 1}};
	globalThis.Game = {time: 1000, rooms: {W1N1: {isMine: () => true}, W1N2: room}};

	const operation = new (class extends RemoteMiningOperation {
		getPaths() {
			return {[source]: {accessible: true, travelTime: 3, path}};
		}

		isUnderAttack() {
			return false;
		}
	})('mine:W1N2');
	Game.operationsByType = {mining: {'mine:W1N2': operation}};

	const structure = (x, y, structureType, extra = {}) => ({structureType, hits: 1000, pos: {x, y}, ...extra});
	const place = (x, y, ...structures) => {
		obstacles.add(key(x, y));
		tiles[key(x, y)] = {structure: structures.map(([type, extra]) => structure(x, y, type, extra))};
	};

	// Scans the room, then loses visibility of it.
	const scanAndLeave = () => {
		const structures = Object.values(tiles).flatMap(tile => tile.structure ?? []);
		intelModule.getRoomIntel('W1N2').gatherBlockerIntel(room, {all: structures});
		intelModule.getRoomIntel('W1N2').memory.lastScan = Game.time;
		delete Game.rooms.W1N2;
	};

	const isAvailable = () => new RemoteMiningSpawnRole().isAvailableRemote({roomName: 'W1N2', x: 0, y: 0});

	return {operation, logs, tiles, room, place, scanAndLeave, isAvailable, intel: () => intelModule.getRoomIntel('W1N2')};
}

const state = operation => ({
	blocked: operation.isPathBlocked(source),
	dismantle: operation.getDismantlePositions(source).map(({x, y}) => [x, y]),
	needsDismantler: operation.needsDismantler(source),
});

const free = {blocked: false, dismantle: [], needsDismantler: false};
const stuck = {blocked: true, dismantle: [], needsDismantler: false};
const clearable = {blocked: true, dismantle: [[10, 10]], needsDismantler: true};

test('an obstacle without a structure in a visible room is free', () => {
	const {operation, logs} = setup();
	assert.deepEqual(state(operation), free);
	assert.equal(logs.length, 0);
});

test('our own blocking construction site is removed', () => {
	const {operation, tiles, logs} = setup();
	let removed = false;
	tiles[key(10, 10)] = {constructionSite: [{
		structureType: 'spawn',
		isWalkable: () => false,
		remove() {
			removed = true;
		},
	}]};
	assert.deepEqual(state(operation), free);
	assert.equal(removed, true);
	assert.match(logs[0], /construction site/);
});

test('a protected structure blocks without a dismantler', () => {
	const {operation, place, isAvailable} = setup();
	assert.equal(isAvailable(), true);
	place(10, 10, ['storage', {owner: {username: 'strong'}}]);
	assert.deepEqual(state(operation), stuck);
	assert.equal(isAvailable(), false);
});

for (const [title, structure] of [
	['a wall without hits', ['constructedWall', {hits: undefined}]],
	['a portal', ['portal', {hits: undefined}]],
]) {
	test(`${title} blocks without a dismantler`, () => {
		const {operation, place, scanAndLeave} = setup();
		place(10, 10, structure);
		assert.deepEqual(state(operation), stuck);
		scanAndLeave();
		assert.deepEqual(state(operation), stuck);
	});
}

test('a clearable wall gets a dismantler, visible or not', () => {
	const {operation, place, scanAndLeave} = setup();
	place(10, 10, ['constructedWall']);
	assert.deepEqual(state(operation), clearable);
	scanAndLeave();
	assert.deepEqual(state(operation), clearable);
});

test('one protected tile keeps the dismantler away from a clearable one', () => {
	const {operation, place, scanAndLeave} = setup();
	place(10, 10, ['constructedWall']);
	place(11, 11, ['storage', {owner: {username: 'strong'}}]);
	assert.deepEqual(state(operation), stuck);
	scanAndLeave();
	assert.deepEqual(state(operation), stuck);
});

test('an obstacle without an intel record in an unseen room is stuck', () => {
	const {operation, logs} = setup();
	delete Game.rooms.W1N2;
	assert.deepEqual(state(operation), stuck);
	assert.match(logs[0], /not clearable: unknown/);
});

test('invader cores are neither blocking nor dismantled', () => {
	const {operation, place, scanAndLeave} = setup();
	place(10, 10, ['rampart', {my: false}], ['invaderCore']);
	assert.deepEqual(state(operation), free);
	scanAndLeave();
	assert.deepEqual(state(operation), free);
});

test('the result is logged when it changes', () => {
	const {operation, place, tiles, logs} = setup();
	place(10, 10, ['constructedWall']);
	operation.isPathBlocked(source);
	tiles[key(10, 10)].structure[0].hits = 500;
	operation.isPathBlocked(source);
	assert.equal(logs.length, 1);
	assert.match(logs[0], /W1N2@0x0 is blocked at W1N2@10x10, constructedWall, 1000 hits, clearable/);

	delete tiles[key(10, 10)];
	operation.isPathBlocked(source);
	operation.isPathBlocked(source);
	assert.equal(logs.length, 2);
	assert.match(logs[1], /free again/);
});

test('intel stores hits and whether a tile can be cleared', () => {
	const {place, scanAndLeave, intel} = setup();
	place(10, 10, ['constructedWall']);
	place(11, 11, ['storage'], ['rampart', {my: false, hits: 5000}]);
	place(12, 12, ['storage', {owner: {username: 'strong'}}]);
	scanAndLeave();
	assert.deepEqual(intel().getBlocker(10, 10), {type: 'constructedWall', hits: 1000, reason: undefined});
	assert.deepEqual(intel().getBlocker(11, 11), {type: 'storage', hits: 6000, reason: undefined});
	assert.deepEqual(intel().getBlocker(12, 12), {type: 'storage', hits: 1000, reason: 'protected'});
});
