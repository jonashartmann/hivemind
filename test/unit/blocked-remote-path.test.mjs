import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

Object.assign(globalThis, {
	RESOURCE_ENERGY: 'energy',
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
		filter: (list, predicate) => Object.values(list ?? {}).filter(item => predicate(item)),
		find: (list, predicate) => list.find(item => predicate(item)),
		sum: (list, iteratee) => list.reduce((total, item) => total + iteratee(item), 0),
		reduce: (list, iteratee, initial) => list.reduce((total, item) => iteratee(total, item), initial),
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
function setup({cached = false} = {}) {
	const logs = [];
	const segments = {};
	const obstacles = new Set([key(10, 10)]);
	const tiles = {};
	const heap = new Map();
	const inHeap = (id, ttl, callback) => {
		if (!cached) return callback();
		if (!heap.has(id) || Game.time - heap.get(id).time >= ttl) heap.set(id, {time: Game.time, value: callback()});
		return heap.get(id).value;
	};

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
		'utils/cache': {default: {inHeap, inObject: (object, id, ttl, callback) => callback()}},
		'utils/container': {default: {get() {}}},
		'utils/serialization': {
			serializeCoords: key,
			encodePosition: position => `${position.roomName}@${position.x}x${position.y}`,
			decodePosition(encoded) {
				const [roomName, x, y] = encoded.split(/[@x]/);
				return position(Number(x), Number(y), roomName);
			},
		},
		'utils/packrat': {
			packCoordList: list => list,
			unpackCoordList: list => list,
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
	const {default: DismantlerSpawnRole} = load('../../src/spawn-role/dismantler.ts', stubs);
	class RoleOperation {}
	const {default: DismantlerRole} = load('../../src/role/dismantler.ts', {
		...stubs,
		'operation/remote-mining': {default: RoleOperation},
		'role/role': {default: class {}},
	});

	const position = (x, y, roomName = 'W1N2') => ({x, y, roomName, lookFor: type => tiles[key(x, y)]?.[type] ?? []});
	const room = {name: 'W1N2', isMine: () => false, controller: {}, enemyCreeps: {}};
	const path = [position(1, 1), position(10, 10), position(11, 11), position(25, 25, 'W1N1')];

	globalThis.Memory = {operations: {}, rooms: {}, strongerPlayers: {strong: 1}};
	globalThis.Game = {time: 1000, rooms: {W1N1: {isMine: () => true}, W1N2: room}, creepsByRole: {}};

	const operation = new (class extends RemoteMiningOperation {
		getPaths() {
			return {[source]: {accessible: true, travelTime: 3, path}};
		}

		isUnderAttack() {
			return false;
		}
	})('mine:W1N2');
	Game.operationsByType = {mining: {'mine:W1N2': operation}};

	const structure = (x, y, structureType, extra = {}) => ({structureType, hits: 1000, pos: {x, y}, isWalkable: () => false, ...extra});
	const place = (x, y, ...structures) => {
		obstacles.add(key(x, y));
		tiles[key(x, y)] = {structure: structures.map(([type, extra]) => structure(x, y, type, extra))};
	};

	// Scans the room, then loses visibility of it.
	const scanAndLeave = () => {
		const structures = Object.values(tiles).flatMap(tile => tile.structure ?? []);
		const intel = intelModule.getRoomIntel('W1N2');
		intel.gatherBlockerIntel(room, {all: structures});
		intel.memory.costPositions = [structures.map(({pos}) => ({x: pos.x, y: pos.y})), [], []];
		intel.memory.lastScan = Game.time;
		delete Game.rooms.W1N2;
	};

	const spawnRole = new DismantlerSpawnRole();
	// Spawns a dismantler if the spawn role asks for one, and lets it die again.
	const spawnDismantler = () => {
		const options = [];
		spawnRole.addDismantlerForOperation({}, options, operation, source);
		if (options.length > 0) spawnRole.onSpawn({}, options[0], []);
		return options.length > 0;
	};

	// Runs the given change while a dismantler stands next to the tile.
	const visit = (x, y, change) => {
		Game.rooms.W1N2 = room;
		change();
		new DismantlerRole().performOperationDismantle({
			memory: {source, sourceRoom: 'W1N1'},
			heapMemory: {disabledNotifications: []},
			room,
			pos: {roomName: 'W1N2', getRangeTo: () => 5},
			moveToRange() {},
			operation: Object.assign(new RoleOperation(), {
				needsDismantler: () => true,
				getDismantlePositions: () => [position(x, y)],
			}),
		});
		delete Game.rooms.W1N2;
	};

	const isAvailable = () => new RemoteMiningSpawnRole().isAvailableRemote({roomName: 'W1N2', x: 0, y: 0});

	return {operation, logs, tiles, room, place, scanAndLeave, spawnRole, spawnDismantler, visit, isAvailable, intel: () => intelModule.getRoomIntel('W1N2')};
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

// Walls on the path, scanned and out of sight.
function setupWalls(positions = [[10, 10]], options = {}) {
	const world = setup(options);
	for (const [x, y] of positions) world.place(x, y, ['constructedWall']);
	world.scanAndLeave();
	return {
		...world,
		gaveUp: () => world.logs.filter(line => line.includes('Giving up')),
		record: () => world.operation.memory.status[source].dismantling,
		clear: () => world.visit(10, 10, () => delete world.tiles[key(10, 10)]),
		rebuild: () => world.visit(10, 10, () => world.place(10, 10, ['constructedWall'])),
	};
}

test('two dismantlers without progress end the attempts', () => {
	const {operation, spawnDismantler, intel, gaveUp} = setupWalls([[10, 10]], {cached: true});
	assert.equal(spawnDismantler(), true);
	assert.equal(spawnDismantler(), true);
	assert.equal(spawnDismantler(), false);
	assert.equal(intel().getBlocker(10, 10).reason, 'no progress');
	// The list of blocked tiles is still the old one.
	assert.equal(operation.needsDismantler(source), true);
	Game.time += 10;
	assert.equal(spawnDismantler(), false);
	assert.equal(gaveUp().length, 1);
	assert.match(gaveUp()[0], /W1N2@0x0 at W1N2@10x10 after 2 dismantlers. Hits before: 1000 now: 1000/);
	Game.time += 100;
	assert.deepEqual(state(operation), stuck);
});

test('hits down by a tenth start a new count', () => {
	const {tiles, spawnDismantler, visit, record} = setupWalls();
	spawnDismantler();
	spawnDismantler();
	// It dies before the next scan.
	visit(10, 10, () => {
		tiles[key(10, 10)].structure[0].hits = 900;
	});
	assert.equal(spawnDismantler(), true);
	assert.deepEqual(record(), {tiles: ['W1N2@10x10'], hits: 900, count: 1});
});

test('a tile that is cleared and rebuilt is no progress', () => {
	const {spawnDismantler, clear, rebuild, gaveUp} = setupWalls([[10, 10], [11, 11]]);
	assert.equal(spawnDismantler(), true);
	clear();
	assert.equal(spawnDismantler(), true);
	rebuild();
	clear();
	assert.equal(spawnDismantler(), true);
	rebuild();
	assert.equal(spawnDismantler(), false);
	assert.equal(gaveUp().length, 1);
});

test('a new blocked tile starts a new count', () => {
	const {room, place, scanAndLeave, spawnDismantler, record} = setupWalls();
	spawnDismantler();
	spawnDismantler();
	Game.rooms.W1N2 = room;
	place(11, 11, ['constructedWall']);
	scanAndLeave();
	assert.equal(spawnDismantler(), true);
	assert.equal(record().count, 1);
});

test('the mark survives a scan and ends after 20000 ticks', () => {
	const {operation, room, scanAndLeave, spawnDismantler, intel} = setupWalls();
	spawnDismantler();
	spawnDismantler();
	spawnDismantler();

	Game.time += 19_999;
	Game.rooms.W1N2 = room;
	assert.deepEqual(state(operation), stuck);
	scanAndLeave();
	assert.equal(intel().getBlocker(10, 10).reason, 'no progress');
	assert.equal(spawnDismantler(), false);

	Game.time += 1;
	assert.equal(spawnDismantler(), true);
	Game.rooms.W1N2 = room;
	scanAndLeave();
	assert.deepEqual(intel().memory.noProgress, {});
});

test('a tile cleared before the next scan is free', () => {
	const {operation, spawnDismantler, clear, intel, record, gaveUp} = setupWalls([[10, 10]], {cached: true});
	spawnDismantler();
	clear();
	assert.equal(spawnDismantler(), false);
	assert.equal(intel().getBlocker(10, 10), null);

	Game.time += 100;
	assert.deepEqual(state(operation), free);
	assert.equal(record(), undefined);
	assert.equal(gaveUp().length, 0);
});

test('dismantlers for flags and the room planner are not counted', () => {
	const {spawnRole, spawnDismantler, record} = setupWalls();
	spawnDismantler();
	spawnRole.onSpawn({}, {targetRoom: 'W1N2'});
	spawnRole.onSpawn({}, {targetRoom: 'W1N1'});
	assert.equal(record().count, 1);
});
