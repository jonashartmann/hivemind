import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// Builds real nav mesh data from small terrain maps and searches on it.
class RoomPosition {
	constructor(x, y, roomName) {
		Object.assign(this, {x, y, roomName});
	}
}

class CostMatrix {
	data = new Uint8Array(2500);
	get(x, y) {
		return this.data[x + (50 * y)];
	}

	set(x, y, value) {
		this.data[x + (50 * y)] = value;
	}

	clone() {
		const copy = new CostMatrix();
		copy.data.set(this.data);
		return copy;
	}
}

// Room name => function(x, y) returning true for walls.
let walls = {};
// Room name => tiles which are only walkable with `allowDanger`.
let keeperTiles = {};
const isExit = (x, y) => x === 0 || y === 0 || x === 49 || y === 49;
const isWall = (roomName, x, y) => walls[roomName](x, y);

// Breadth first search inside a single room.
let searches = [];
function search(origin, goal, {roomCallback, maxOps}) {
	searches.push({maxOps});
	const {pos, range = 0} = goal.pos ? goal : {pos: goal};
	const matrix = roomCallback(origin.roomName);
	const open = [[origin.x, origin.y, 0]];
	const seen = new Set([origin.x + (50 * origin.y)]);
	for (let i = 0; i < open.length; i++) {
		const [x, y, length] = open[i];
		if (Math.max(Math.abs(x - pos.x), Math.abs(y - pos.y)) <= range) return {incomplete: false, path: {length}};

		for (const [nx, ny] of [-1, 0, 1].flatMap(dx => [-1, 0, 1].map(dy => [x + dx, y + dy]))) {
			if (nx < 0 || ny < 0 || nx > 49 || ny > 49 || seen.has(nx + (50 * ny))) continue;
			if (isWall(origin.roomName, nx, ny) || matrix.get(nx, ny) === 255) continue;

			seen.add(nx + (50 * ny));
			open.push([nx, ny, length + 1]);
		}
	}

	return {incomplete: true, path: {length: 0}};
}

const list = object => Object.values(object ?? {});
Object.assign(globalThis, {
	RoomPosition,
	PathFinder: {CostMatrix, search},
	Room: {Terrain: class {
		constructor(roomName) {
			this.get = (x, y) => (isWall(roomName, x, y) ? 1 : 0);
		}
	}},
	TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
	TERRAIN_MASK_WALL: 1,
	STRUCTURE_PORTAL: 'portal',
	STRUCTURE_SPAWN: 'spawn',
	STRUCTURE_KEEPER_LAIR: 'keeperLair',
	_: {
		filter: (object, predicate) => list(object).filter(predicate),
		find: (object, predicate) => list(object).find(predicate),
		map: (object, callback) => list(object).map(item => callback(item)),
		size: object => list(object).length,
	},
});

function load(path, stubs = {}) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

const heap = new Map();
const {default: NavMesh} = load('../../src/utils/nav-mesh.ts', {
	'utils/cache': {default: {inHeap(key, maxAge, generate) {
		if (!heap.has(key)) heap.set(key, generate());
		return heap.get(key);
	}}},
	hivemind: {default: {
		segmentMemory: {isReady: () => false},
		settings: {get: () => []},
		hasIntervalPassed: () => true,
	}},
	'utils/serialization': load('../../src/utils/serialization.ts'),
	'utils/map': load('../../src/utils/map.ts'),
	'utils/cost-matrix': {getCostMatrix(roomName, options) {
		const matrix = new CostMatrix();
		for (const [x, y] of keeperTiles[roomName] ?? []) matrix.set(x, y, options.allowDanger ? 25 : 255);
		return matrix;
	}},
	'utils/provocation': {isReservedByStrongerPlayer: () => false},
});

/**
 * Creates terrain with the given openings.
 *
 * Exits are `[side, from, to]`, everything else on the border is wall.
 */
function terrain(exits, inner = () => false) {
	return (x, y) => {
		if (!isExit(x, y)) return inner(x, y);

		return !exits.some(([side, from, to]) => {
			if (side === 'top') return y === 0 && x >= from && x <= to;
			if (side === 'bottom') return y === 49 && x >= from && x <= to;
			if (side === 'left') return x === 0 && y >= from && y <= to;
			return x === 49 && y >= from && y <= to;
		});
	};
}

function buildMesh(rooms, spawns = {}, keepers = {}) {
	walls = rooms;
	keeperTiles = keepers;
	heap.clear();
	searches = [];
	const coords = roomName => roomName.match(/W(\d+)N(\d+)/).slice(1).map(Number);
	globalThis.Memory = {rooms: {}};
	globalThis.Game = {
		time: 100,
		cpu: {getUsed: () => 0},
		rooms: Object.fromEntries(Object.keys(rooms).map(roomName => [roomName, {
			isMine: () => Boolean(spawns[roomName]),
			structuresByType: {spawn: spawns[roomName] ? [{pos: spawns[roomName]}] : undefined},
		}])),
		map: {
			describeExits: roomName => {
				const [w, n] = coords(roomName);
				return {1: `W${w}N${n + 1}`, 3: `W${w - 1}N${n}`, 5: `W${w}N${n - 1}`, 7: `W${w + 1}N${n}`};
			},
			getRoomStatus: () => ({status: 'normal'}),
			getRoomLinearDistance: (a, b) => Math.max(...coords(a).map((value, i) => Math.abs(value - coords(b)[i]))),
		},
	};
	const mesh = new NavMesh();
	for (const roomName in rooms) mesh.generateForRoom(roomName);
	searches = [];
	return mesh;
}

const names = result => {
	assert.equal(result.incomplete, false);
	return result.path.map(position => position.roomName);
};

// Counts how often the mesh is searched.
function meshSearches(mesh) {
	let count = 0;
	const addExits = mesh.addExitsToOpenList.bind(mesh);
	mesh.addExitsToOpenList = (...args) => {
		count++;
		addExits(...args);
	};

	return () => count;
}

// W2N1 is split by a vertical wall. The western half is only connected to
// W1N1 via W1N2 and W2N2.
const splitRooms = () => ({
	W1N1: terrain([['left', 20, 25], ['top', 20, 25]]),
	W1N2: terrain([['bottom', 20, 25], ['left', 20, 25]]),
	W2N1: terrain([['right', 20, 25], ['top', 10, 15]], x => x === 25),
	W2N2: terrain([['right', 20, 25], ['bottom', 10, 15]]),
});
const inWest = new RoomPosition(10, 25, 'W2N1');
const inEast = new RoomPosition(40, 25, 'W2N1');

test('the route uses the exit which leads to the area of the target', () => {
	const mesh = buildMesh(splitRooms());
	assert.equal(Memory.nav.rooms.W2N1.regions.length, 2);

	assert.deepEqual(names(mesh.findPath('W1N1', inEast)), ['W1N1', 'W2N1']);
	// The direct exit is closer, but leads to the wrong side of the wall.
	assert.deepEqual(names(mesh.findPath('W1N1', inWest)), ['W1N1', 'W1N2', 'W2N2', 'W2N1']);
});

test('the way to the target can lead through the wrong area of its room', () => {
	const rooms = splitRooms();
	// Without the northern rooms, W1N1 only reaches the eastern half, which
	// has a second exit to W2N2.
	rooms.W1N1 = terrain([['left', 20, 25]]);
	rooms.W2N1 = terrain([['right', 20, 25], ['top', 10, 15], ['top', 35, 40]], x => x === 25);
	rooms.W2N2 = terrain([['bottom', 10, 15], ['bottom', 35, 40]]);
	delete rooms.W1N2;
	const mesh = buildMesh(rooms);

	const result = mesh.findPath('W1N1', inWest);
	assert.deepEqual(names(result), ['W1N1', 'W2N1', 'W2N2', 'W2N1']);
	assert.deepEqual(result.path.at(-1), inWest);
});

test('entering the wrong area from the north does not close other exits', () => {
	const mesh = buildMesh({
		// Start room north of the split room, the way back leads east.
		W2N2: terrain([['bottom', 35, 40]]),
		W2N1: terrain([['top', 35, 40], ['right', 20, 25], ['left', 20, 25]], x => x === 25),
		W1N1: terrain([['left', 20, 25], ['bottom', 20, 25]]),
		W1N0: terrain([['top', 20, 25], ['left', 20, 25]]),
		W2N0: terrain([['right', 20, 25], ['left', 20, 25]]),
		W3N0: terrain([['right', 20, 25], ['top', 20, 25]]),
		W3N1: terrain([['bottom', 20, 25], ['right', 20, 25]]),
	});

	assert.deepEqual(names(mesh.findPath('W2N2', inWest)), ['W2N2', 'W2N1', 'W1N1', 'W1N0', 'W2N0', 'W3N0', 'W3N1', 'W2N1']);
});

for (const [name, inner, regions] of [
	['with regions', x => x === 25, 2],
	['without regions', () => false, undefined],
]) {
	test(`a target no exit reaches is not searched for on the mesh, room ${name}`, () => {
		const rooms = splitRooms();
		// A walled in area around the target.
		rooms.W2N1 = terrain([['right', 20, 25], ['top', 10, 15]], (x, y) => inner(x, y) || Math.max(Math.abs(x - 40), Math.abs(y - 10)) === 3);
		const mesh = buildMesh(rooms);
		assert.equal(Memory.nav.rooms.W2N1.regions?.length, regions);
		const count = meshSearches(mesh);

		assert.equal(mesh.findPath('W1N1', new RoomPosition(40, 10, 'W2N1')).incomplete, true);
		assert.equal(count(), 0);
		assert.ok(searches.every(({maxOps}) => maxOps > 2500));

		// The lookup is cached.
		const lookups = searches.length;
		mesh.findPath('W1N1', new RoomPosition(40, 10, 'W2N1'));
		assert.equal(searches.length, lookups);
	});
}

test('targets on blocked tiles and next to source keepers are reachable', () => {
	const rooms = splitRooms();
	// A source in a wall block with one free neighbour.
	rooms.W2N1 = terrain([['right', 20, 25], ['top', 10, 15]], (x, y) => x === 25 || (x >= 39 && x <= 41 && y >= 9 && y <= 11 && !(x === 40 && y === 11)));
	const mesh = buildMesh(rooms);
	assert.deepEqual(names(mesh.findPath('W1N1', new RoomPosition(40, 10, 'W2N1'))), ['W1N1', 'W2N1']);

	// Keeper area around the target.
	keeperTiles.W2N1 = [];
	for (let x = 30; x <= 40; x++) {
		for (let y = 30; y <= 40; y++) keeperTiles.W2N1.push([x, y]);
	}

	assert.deepEqual(names(mesh.findPath('W1N1', new RoomPosition(35, 35, 'W2N1'))), ['W1N1', 'W2N1']);
});

test('a room as destination does not need a free centre', () => {
	const rooms = splitRooms();
	rooms.W2N1 = terrain([['right', 20, 25], ['top', 10, 15]], (x, y) => x === 25 && y === 25);
	const mesh = buildMesh(rooms);

	const result = mesh.findPath('W1N1', 'W2N1');
	assert.deepEqual(names(result), ['W1N1', 'W2N1']);
	assert.deepEqual(result.path.at(-1), new RoomPosition(25, 25, 'W2N1'));
	assert.equal(mesh.estimateTravelTime('W1N1', 'W2N1'), result.length);
});

test('a destination without mesh data is reached through any exit', () => {
	const mesh = buildMesh(splitRooms());
	delete Memory.nav.rooms.W2N1;

	assert.deepEqual(names(mesh.findPath('W1N1', inWest)), ['W1N1', 'W2N1']);
});

test('an own room is left from its spawn', () => {
	const rooms = splitRooms();
	const mesh = buildMesh(rooms, {W2N1: new RoomPosition(10, 25, 'W2N1')});

	// Without a spawn both exits of the split room would be available.
	assert.deepEqual(names(mesh.findPath('W2N1', 'W1N1')), ['W2N1', 'W2N2', 'W1N2', 'W1N1']);
});

test('a start only uses exits it can reach without passing source keepers', () => {
	// A band of keeper tiles splits the room.
	const band = [23, 24, 25, 26, 27].flatMap(x => Array.from({length: 50}, (_, y) => [x, y]));
	const mesh = buildMesh({
		...splitRooms(),
		W2N1: terrain([['right', 20, 25], ['top', 10, 15]]),
	}, {}, {W2N1: band});
	assert.equal(Memory.nav.rooms.W2N1.regions.length, 2);
	const exits = (pos, allowDanger) => mesh.getAvailableExits(pos, 'W2N1', allowDanger).length;

	assert.equal(exits(inWest), 1);
	assert.equal(exits(inEast), 1);
	assert.equal(exits(inWest, true), 2);
	// Next to the keepers there is no way out without passing them.
	assert.equal(exits(new RoomPosition(25, 25, 'W2N1')), 2);
	assert.deepEqual(names(mesh.findPath(inWest, 'W1N1')), ['W2N1', 'W2N2', 'W1N2', 'W1N1']);
	assert.deepEqual(names(mesh.findPath(inWest, 'W1N1', {allowDanger: true})), ['W2N1', 'W1N1']);
});

test('walking to the centre of a room does not need a free centre', () => {
	const rooms = splitRooms();
	rooms.W2N1 = terrain([['right', 20, 25], ['top', 10, 15]], (x, y) => Math.max(Math.abs(x - 25), Math.abs(y - 25)) <= 1);
	buildMesh(rooms);
	Game.rooms = {};
	Object.assign(globalThis, {OK: 0, Creep: class {}, PowerCreep: class {}});
	load('../../src/prototype/creep.movement.ts', {
		'utils/nav-mesh': {default: NavMesh},
		'utils/serialization': load('../../src/utils/serialization.ts'),
		'utils/map': load('../../src/utils/map.ts'),
		hivemind: {default: {segmentMemory: {isReady: () => true}}},
	});

	const pos = Object.assign(new RoomPosition(25, 25, 'W1N1'), {getRangeTo: () => 10});
	const creep = Object.assign(new Creep(), {heapMemory: {}, pos, moveToRange: () => true});
	creep.moveUsingNavMesh(new RoomPosition(25, 25, 'W2N1'));

	assert.equal(creep.heapMemory._nmp.incomplete, false);
});

test('a route can be made to avoid an exit', () => {
	const rooms = splitRooms();
	// Without the wall, there are two ways into the target's area.
	rooms.W2N1 = terrain([['right', 20, 25], ['top', 10, 15]]);
	const mesh = buildMesh(rooms);
	const direct = mesh.findPath('W1N1', inWest);
	assert.deepEqual(names(direct), ['W1N1', 'W2N1']);

	const other = mesh.findPath('W1N1', inWest, {avoidExit: direct.path[0]});
	assert.deepEqual(names(other), ['W1N1', 'W1N2', 'W2N2', 'W2N1']);

	// With the wall, there is only one way. Avoiding any exit on it, also one
	// further along, leaves none.
	const onlyWay = buildMesh(splitRooms());
	const route = onlyWay.findPath('W1N1', inWest);
	for (const avoidExit of route.path.slice(0, -1)) {
		assert.equal(onlyWay.findPath('W1N1', inWest, {avoidExit}).incomplete, true);
	}
});
