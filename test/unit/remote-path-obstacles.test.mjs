import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

Object.assign(globalThis, {
	LOOK_STRUCTURES: 'structure',
	LOOK_CONSTRUCTION_SITES: 'constructionSite',
	STRUCTURE_KEEPER_LAIR: 'keeperLair',
	STRUCTURE_RAMPART: 'rampart',
	STRUCTURE_INVADER_CORE: 'invaderCore',
	WORK: 'work',
	BODYPART_COST: {work: 100, move: 50},
	DISMANTLE_POWER: 50,
	CREEP_LIFE_TIME: 1500,
	SOURCE_ENERGY_NEUTRAL_CAPACITY: 1500,
	ENERGY_REGEN_TIME: 300,
	_: {
		each: (object, callback) => {
			for (const [key, value] of Object.entries(object ?? {})) callback(value, key);
		},
		filter: (list, predicate) => Object.values(list ?? {}).filter(item => predicate(item)),
		find: (list, predicate) => list.find(item => predicate(item)),
		size: object => Object.keys(object ?? {}).length,
		sortBy: (list, iteratee) => [...list].sort((a, b) => iteratee(a) - iteratee(b)),
		sum: (list, iteratee) => list.reduce((total, item) => total + iteratee(item), 0),
	},
});

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

class CostMatrix {
	bits = new Uint8Array(2500);

	get(x, y) {
		return this.bits[(x * 50) + y];
	}

	set(x, y, value) {
		this.bits[(x * 50) + y] = value;
	}
}

// Two rooms on top of each other: the remote W1N2 above our home W1N1.
const rooms = ['W1N2', 'W1N1'];
const terrain = {wall: new Set(), swamp: new Set()};
const position = (x, y, roomName = 'W1N2') => ({x, y, roomName, lookFor: () => []});

// Dijkstra over both rooms, using the matrices from `roomCallback`.
function search(origin, {pos: goal, range}, {plainCost, swampCost, roomCallback}) {
	const matrices = rooms.map(roomName => roomCallback(roomName));
	const toPosition = id => position(id % 50, Math.floor(id / 50) % 50, rooms[Math.floor(id / 2500)]);
	const toId = pos => (rooms.indexOf(pos.roomName) * 2500) + (pos.y * 50) + pos.x;
	const stepCost = id => {
		const {x, y, roomName} = toPosition(id);
		const matrix = matrices[Math.floor(id / 2500)];
		if (!matrix) return null;

		const value = matrix.get(x, y);
		const name = `${roomName}:${x},${y}`;
		if (value === 255 || (value === 0 && terrain.wall.has(name))) return null;

		return value || (terrain.swamp.has(name) ? swampCost : plainCost);
	};

	const start = toId(origin);
	const costs = new Map([[start, 0]]);
	const parents = new Map();
	const buckets = [[start]];
	for (let cost = 0; cost < buckets.length; cost++) {
		for (const id of buckets[cost] ?? []) {
			if (costs.get(id) !== cost) continue;

			const x = id % 50;
			const worldY = Math.floor(id / 50);
			if (Math.max(Math.abs(x - goal.x), Math.abs(worldY - Math.floor(toId(goal) / 50))) <= range) {
				const path = [];
				for (let step = id; step !== start; step = parents.get(step)) path.unshift(toPosition(step));
				return {path, incomplete: false};
			}

			for (let dx = -1; dx <= 1; dx++) {
				for (let dy = -1; dy <= 1; dy++) {
					const next = id + dx + (dy * 50);
					if (x + dx < 0 || x + dx > 49 || next < 0 || next >= 5000) continue;

					const step = stepCost(next);
					if (step === null || (costs.get(next) ?? Infinity) <= cost + step) continue;

					costs.set(next, cost + step);
					parents.set(next, id);
					(buckets[cost + step] ??= []).push(next);
				}
			}
		}
	}

	return {path: [], incomplete: true};
}

globalThis.PathFinder = {CostMatrix, search};

const key = (x, y) => (x * 50) + y;
const source = 'W1N2@45x5';
const sourcePosition = position(45, 5);
// Where the only direct way south leads through the barrier.
const gate = 45;
const nearGap = 43;
const farGap = 0;

/**
 * Sets up a natural wall across the remote room at y = 20, open at the given x
 * coordinates, plus obstacles listed as [x, y, type, hits, reason].
 */
function setup({openings = [], obstacles = [], energy = 1500} = {}) {
	const segments = {};
	const heap = new Map();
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
			settings: {get: name => ({maxRemoteMineRoomDistance: 2, maxRemoteMinePathLength: 500})[name]},
			hasIntervalPassed: (interval, start) => Game.time - start >= interval,
			log: () => ({info() {}}),
		}},
		'utils/cache': {default: {
			inHeap(id, maxAge, callback) {
				if (!heap.has(id) || Game.time - heap.get(id).time >= maxAge) heap.set(id, {time: Game.time, value: callback()});
				return heap.get(id).value;
			},
			inObject: (object, id, maxAge, callback) => callback(),
		}},
		'utils/container': {default: {get() {}}},
		'utils/serialization': {
			serializeCoords: key,
			encodePosition: pos => `${pos.roomName}@${pos.x}x${pos.y}`,
			decodePosition(encoded) {
				const [roomName, x, y] = encoded.split(/[@x]/);
				return position(Number(x), Number(y), roomName);
			},
		},
		'utils/packrat': {
			packPosList: list => list,
			unpackPosList: list => list,
			unpackCoordList: list => list,
		},
		'utils/account': {getUsername: () => 'me'},
		'utils/map': {handleMapArea() {}},
		'utils/cost-matrix': {},
		'creep/dismantler-body': {default: limit => Array.from({length: Math.floor(limit / 150)}, () => ['work', 'move']).flat()},
	};
	const intelModule = {};
	stubs['room-intel'] = intelModule;
	Object.assign(intelModule, load('../../src/room-intel.ts', stubs));
	stubs['empire/remote-path-manager'] = load('../../src/empire/remote-path-manager.ts', stubs);

	terrain.wall.clear();
	terrain.swamp.clear();
	for (let x = 0; x < 50; x++) {
		if (!openings.includes(x) && x !== gate) terrain.wall.add(`W1N2:${x},20`);
		// Makes the far way around really long.
		if (x < 20) for (let y = 0; y < 50; y++) terrain.swamp.add(`W1N2:${x},${y}`);
	}

	const home = {
		name: 'W1N1',
		energyCapacityAvailable: energy,
		isMine: () => true,
		roomPlanner: {
			getLocations: () => [position(45, 5, 'W1N1')],
			getNavigationMatrix: () => ({clone: () => new CostMatrix()}),
		},
	};
	globalThis.Memory = {operations: {}, rooms: {}};
	globalThis.Game = {time: 1000, rooms: {W1N1: home}, myRooms: [home], map: {getRoomLinearDistance: () => 1}};

	const intel = intelModule.getRoomIntel('W1N2');
	const setObstacles = list => {
		Object.assign(intel.memory, {
			lastScan: Game.time,
			hasController: true,
			costPositions: [list.map(([x, y]) => ({x, y})), [], []],
			blockers: Object.fromEntries(list.filter(([, , type]) => type).map(([x, y, type, hits, reason]) => [key(x, y), [type, hits, reason]])),
		});
	};

	setObstacles(obstacles);

	const manager = new stubs['empire/remote-path-manager'].default();
	// Gets where the path crosses the barrier, or null if there is no path.
	const crossing = () => manager.getPathFor(sourcePosition)?.find(pos => pos.roomName === 'W1N2' && pos.y === 20).x ?? null;

	return {stubs, segments, intel, manager, crossing, setObstacles};
}

const wall = (hits, x = gate, y = 20) => [x, y, 'constructedWall', hits];

test('a cheap wall is cleared if the way around is long', () => {
	const {crossing} = setup({openings: [farGap], obstacles: [wall(1000)]});
	assert.equal(crossing(), gate);
});

test('a cheap wall is avoided if the way around is short', () => {
	const {crossing} = setup({openings: [nearGap], obstacles: [wall(1000)]});
	assert.equal(crossing(), nearGap);
});

test('a wall that costs more than the source earns is not cleared', () => {
	// The path through it is cheaper than the way around, but not worth it.
	assert.equal(setup({openings: [farGap], obstacles: [wall(600_000)], energy: 150}).crossing(), farGap);
	assert.equal(setup({obstacles: [wall(600_000)], energy: 150}).crossing(), null);
});

test('without a possible dismantler body nothing is cleared', () => {
	assert.equal(setup({obstacles: [wall(1000)], energy: 100}).crossing(), null);
});

test('protected structures and walls without hits are never on the path', () => {
	for (const obstacle of [[gate, 20, 'storage', 1000, 'protected'], [gate, 20, 'constructedWall', 0, 'cannot be dismantled']]) {
		assert.equal(setup({openings: [farGap], obstacles: [obstacle]}).crossing(), farGap);
		assert.equal(setup({obstacles: [obstacle]}).crossing(), null);
	}
});

test('walls have to be worth clearing all together', () => {
	const walls = [wall(200_000), wall(200_000, gate, 30), wall(200_000, gate, 40)];
	const corridor = list => {
		const world = setup({obstacles: list, energy: 150});
		for (const y of [30, 40]) {
			for (let x = 0; x < 50; x++) {
				if (x !== gate) terrain.wall.add(`W1N2:${x},${y}`);
			}
		}

		return world.crossing();
	};

	for (const single of walls) assert.equal(corridor([single]), gate);
	assert.equal(corridor(walls), null);
});

test('no path through a clearable wall to a source keeper room', () => {
	for (const [openings, expected] of [[[farGap], farGap], [[], null]]) {
		const {crossing, intel} = setup({openings, obstacles: [wall(1000)]});
		Object.assign(intel.memory, {hasController: false, sources: [{x: 45, y: 5}]});
		assert.equal(crossing(), expected);
	}
});

test('an obstacle without a record is passable only if the intel has records', () => {
	assert.equal(setup({obstacles: [[gate, 20]]}).crossing(), gate);

	const {crossing, intel} = setup({obstacles: [[gate, 20]]});
	delete intel.memory.blockers;
	assert.equal(crossing(), null);
});

test('invader cores do not block the path', () => {
	assert.equal(setup({obstacles: [[gate, 20, 'invaderCore', 1000, 'cannot be dismantled']]}).crossing(), gate);
});

function setupOperation() {
	const world = setup({openings: [farGap]});
	const {stubs, manager} = world;
	// The operation marks everything with a record as blocked.
	stubs['utils/cost-matrix'].getCostMatrix = roomName => ({
		get: (x, y) => (roomName === 'W1N2' && world.intel.getBlocker(x, y) ? 255 : 0),
	});
	stubs['operation/operation'] = load('../../src/operation/operation.ts', stubs);
	const {default: RemoteMiningOperation} = load('../../src/operation/remote-mining.ts', stubs);
	const operation = new (class extends RemoteMiningOperation {
		getPaths() {
			const path = manager.getPathFor(sourcePosition);
			return {[source]: path ? {accessible: true, path} : {accessible: false}};
		}
	})('mine:W1N2');

	return {...world, operation, generated: () => world.segments['remotePath:' + source].generated};
}

test('a blocked path is searched again with new intel after 1000 ticks', () => {
	const {operation, crossing, setObstacles, generated} = setupOperation();
	assert.equal(crossing(), gate);

	Game.time = 1500;
	setObstacles([[gate, 20, 'storage', 1000, 'protected']]);
	assert.equal(operation.isPathBlocked(source), true);
	assert.equal(crossing(), gate);
	assert.equal(generated(), 1000);

	Game.time = 2000;
	assert.equal(operation.isPathBlocked(source), true);
	assert.equal(crossing(), farGap);
	assert.equal(generated(), 2000);
});

test('a free path is kept for 5000 ticks', () => {
	const {operation, crossing, generated} = setupOperation();
	assert.equal(crossing(), gate);

	Game.time = 5999;
	assert.equal(operation.isPathBlocked(source), false);
	assert.equal(crossing(), gate);
	assert.equal(generated(), 1000);

	Game.time = 6000;
	assert.equal(crossing(), gate);
	assert.equal(generated(), 6000);
});

test('a missing path is not searched again early', () => {
	const {manager, crossing, segments} = setup({obstacles: [[gate, 20, 'storage', 1000, 'protected']]});
	assert.equal(crossing(), null);

	Game.time = 3000;
	manager.expirePath(source);
	assert.equal(segments['remotePath:' + source].generated, 1000);
});

for (const [title, openings, expected] of [['around the obstacle', [farGap], farGap], ['nowhere without a way around', [], null]]) {
	test(`after giving up the path search leads ${title}`, () => {
		const {operation, crossing, setObstacles, segments} = setupOperation();
		if (openings.length === 0) terrain.wall.add(`W1N2:${farGap},20`);
		setObstacles([wall(1000)]);
		assert.equal(crossing(), gate);

		for (let i = 0; i < 2; i++) {
			assert.equal(operation.allowsDismantler(source), true);
			operation.countDismantler(source);
		}

		assert.equal(operation.allowsDismantler(source), false);
		// Same tick, so only the mark tells the cached cost matrix apart.
		segments['remotePath:' + source].generated = 0;
		assert.equal(crossing(), expected);
	});
}

test('the dismantler takes down a public rampart that is not ours', () => {
	const Operation = class {
		needsDismantler() {
			return true;
		}

		getDismantlePositions() {
			return [target];
		}
	};
	const {default: DismantlerRole} = load('../../src/role/dismantler.ts', {
		'operation/remote-mining': {default: Operation},
		'role/role': {default: class {}},
		'utils/serialization': {encodePosition: pos => `${pos.roomName}@${pos.x}x${pos.y}`},
		'utils/provocation': {isProtectedStructure: () => false},
		'room-intel': {getRoomIntel: () => ({updateBlocker() {}})},
	});
	const rampart = {
		id: 'rampart',
		structureType: 'rampart',
		my: false,
		isWalkable: () => true,
		notifyWhenAttacked() {},
	};
	const target = {x: 10, y: 10, roomName: 'W1N2', lookFor: () => [rampart]};
	const dismantled = [];
	const creep = {
		memory: {source, sourceRoom: 'W1N1', targetRoom: 'W1N2'},
		heapMemory: {},
		room: {},
		pos: {roomName: 'W1N2', getRangeTo: () => 1},
		operation: new Operation(),
		dismantle: structure => dismantled.push(structure),
	};

	new DismantlerRole().run(creep);
	assert.deepEqual(dismantled, [rampart]);
});
