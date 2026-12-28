import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

class RoomPosition {
	constructor(x, y, roomName) {
		Object.assign(this, {x, y, roomName});
	}

	getRangeTo(target) {
		const pos = target.pos ?? target;
		if (pos.roomName !== this.roomName) return Number.POSITIVE_INFINITY;
		return Math.max(Math.abs(pos.x - this.x), Math.abs(pos.y - this.y));
	}

	isEqualTo(pos) {
		return this.getRangeTo(pos) === 0;
	}

	// The "direction" is the position itself, so move() knows where to go.
	getDirectionTo(pos) {
		return pos;
	}

	findClosestByRange(list, {filter}) {
		return list.filter(pos => filter(pos)).sort((a, b) => this.getRangeTo(a) - this.getRangeTo(b))[0];
	}

	lookFor() {
		return [];
	}
}

Object.assign(globalThis, {
	OK: 0,
	ERR_NO_PATH: -2,
	RoomPosition,
	RoomObject: class {},
	RoomVisual: null,
	LOOK_CREEPS: 'creep',
	LOOK_POWER_CREEPS: 'powerCreep',
	LOOK_STRUCTURES: 'structure',
	LOOK_CONSTRUCTION_SITES: 'constructionSite',
	Creep: class {},
	PowerCreep: class {},
	_: {
		clone: list => [...list],
		each: (object, callback) => {
			for (const value of Object.values(object ?? {})) callback(value);
		},
		filter: (list, predicate) => Object.values(list ?? {}).filter(item => predicate(item)),
		map: (list, callback) => list.map(item => callback(item)),
		size: object => Object.keys(object ?? {}).length,
	},
});

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

const encode = pos => `${pos.roomName}@${pos.x}x${pos.y}`;
const decode = encoded => {
	const [roomName, x, y] = encoded.split(/[@x]/);
	return new RoomPosition(Number(x), Number(y), roomName);
};

// Everything from x = 40 on and every other room is unreachable, unless opened up.
const world = {open: false, partial: false, ops: 100, searches: [], meshPath: null, meshSearches: 0};
const isReachable = pos => world.open || (pos.roomName === 'W1N1' && pos.x < 40);

function getPath(start, {pos}, allowDanger, options) {
	const maxOps = options.maxOps ?? 10_000;
	world.searches.push({target: encode(pos), maxOps, allowDanger: options.allowDanger});

	const incomplete = !isReachable(pos);
	const end = incomplete ? (world.partial ? {x: 30, y: pos.y} : start) : pos;
	const path = [];
	let {x, y} = start;
	while (x !== end.x || y !== end.y) {
		x += Math.sign(end.x - x);
		y += Math.sign(end.y - y);
		path.push(new RoomPosition(x, y, start.roomName));
	}

	return {path, incomplete, ops: incomplete ? maxOps : world.ops};
}

const stubs = {
	'utils/container': {default: {get: key => ({
		TrafficManager: {setMoving() {}, setBlockingCreep() {}},
		RoomStatus: {},
		NavMesh: {getRoomDistance: () => 1},
	})[key]}},
	hivemind: {default: {
		log: () => ({error() {}, debug() {}}),
		segmentMemory: {isReady: () => true},
	}},
	'utils/nav-mesh': {default: class {
		findPath() {
			world.meshSearches++;
			return world.meshPath ? {incomplete: false, path: world.meshPath} : {incomplete: true};
		}
	}},
	'settings-manager': {default: {get: key => key === 'disableRoomVisuals'}},
	utilities: {default: {getPath}},
	'utils/serialization': {
		encodePosition: encode,
		decodePosition: decode,
		serializePositionPath: path => path.map(pos => encode(pos)),
		deserializePositionPath: path => path.map(pos => decode(pos)),
	},
	'room-intel': {getRoomIntel: () => ({registerScoutAttempt() {}})},
	'role/role': {default: class {}},
};
load('../../src/prototype/creep.movement.ts', stubs);

function setup(changes = {}) {
	Object.assign(world, {open: false, partial: false, ops: 100, searches: [], meshPath: null, meshSearches: 0}, changes);
	globalThis.Game = {time: 1000, rooms: {}};

	const creep = Object.assign(new Creep(), {
		name: 'test',
		pos: new RoomPosition(10, 10, 'W1N1'),
		memory: {},
		heapMemory: {},
		room: {name: 'W1N1', visual: {text() {}}, calculateRoomPath: () => ['W2N1']},
		say() {},
		move(pos) {
			this.next = pos;
		},
	});

	const tick = callback => {
		const result = callback();
		const moved = Boolean(creep.next);
		creep.pos = creep.next ?? creep.pos;
		delete creep.next;
		Game.time++;
		return {result, moved};
	};

	const goTo = (x, y = 10) => tick(() => creep.goTo(new RoomPosition(x, y, 'W1N1')));
	const fullSearches = () => world.searches.filter(search => search.maxOps > 500).length;

	return {creep, tick, goTo, fullSearches};
}

for (const partial of [false, true]) {
	test(`an unreachable target is rarely searched, ${partial ? 'partial' : 'empty'} path`, () => {
		const {creep, goTo, fullSearches} = setup({partial});
		const results = Array.from({length: 100}, () => goTo(45).result);
		assert.ok(fullSearches() <= 6);
		// The partial path has 20 steps.
		const usedUp = partial ? 25 : 0;
		assert.deepEqual(results.slice(usedUp).filter(Boolean), []);
		assert.equal(creep.pos.x, partial ? 30 : 10);
	});
}

test('a moving unreachable target gets cheap searches', () => {
	const {goTo, fullSearches} = setup({partial: true});
	for (let i = 0; i < 100; i++) goTo(45, 10 + (i % 2));
	assert.ok(fullSearches() <= 6);
	assert.deepEqual([...new Set(world.searches.map(search => search.maxOps))].sort((a, b) => a - b), [500, 10_000]);
});

test('a moving reachable target gets a new path and a move every tick', () => {
	const {creep, goTo, fullSearches} = setup();
	for (let i = 0; i < 20; i++) assert.deepEqual(goTo(35, 20 + (i % 2)), {result: true, moved: true});
	assert.equal(fullSearches(), 20);
	assert.equal(creep.heapMemory._pathFailure, undefined);
});

test('another target is served at once, the failed one stays blocked', () => {
	const {goTo} = setup();
	goTo(45);
	assert.deepEqual(goTo(20), {result: true, moved: true});
	const count = world.searches.length;
	assert.deepEqual(goTo(45), {result: false, moved: false});
	assert.equal(world.searches.length, count);
});

test('a target that becomes reachable is moved to after the back-off', () => {
	const {creep, goTo} = setup();
	goTo(45);
	world.open = true;
	for (let i = 0; i < 4; i++) assert.equal(goTo(45).moved, false);
	assert.deepEqual(goTo(45), {result: true, moved: true});
	assert.equal(creep.heapMemory._pathFailure, undefined);
});

test('a stuck creep whose repath fails keeps its cached path', () => {
	const {creep, goTo} = setup({open: true});
	goTo(45);
	world.open = false;
	const {path} = creep.memory.cachedPath;
	for (let i = 0; i < 3; i++) {
		creep.heapMemory._stuckDetection = [creep.pos, 2];
		assert.deepEqual(goTo(45), {result: true, moved: true});
		assert.equal(creep.memory.cachedPath.path, path);
	}

	assert.equal(world.searches.length, 2);
});

test('an expensive repath delays the next one', () => {
	const {creep, goTo} = setup({ops: 3000});
	goTo(35);
	for (let i = 0; i < 6; i++) {
		creep.heapMemory._stuckDetection = [creep.pos, 2];
		goTo(35);
	}

	// First path, repath, then another one 5 ticks later.
	assert.equal(world.searches.length, 3);
});

// A creep travelling between rooms. There is no route to W5N5.
function setupTravel() {
	const context = setup({open: true});
	const {creep, tick} = context;
	// A long way to go to the next room.
	creep.pos = new RoomPosition(-150, 10, 'W1N1');
	context.roomSearches = 0;
	creep.room.calculateRoomPath = roomName => {
		context.roomSearches++;
		return roomName === 'W5N5' ? null : ['W2N1'];
	};

	context.travel = (roomName, allowDanger) => tick(() => creep.interRoomTravel(new RoomPosition(25, 25, roomName), allowDanger));

	return context;
}

for (const stop of [false, true]) {
	test(`an unreachable room is rarely searched${stop ? ', also after stopping' : ''}`, () => {
		const context = setupTravel();
		const results = Array.from({length: 100}, () => {
			if (stop) context.creep.stopNavMeshMove();
			return context.travel('W5N5').result;
		});
		assert.ok(world.meshSearches <= 6);
		assert.ok(context.roomSearches <= 6);
		assert.ok(results.slice(0, 3).includes(false));
	});
}

test('without a mesh path the creep moves by rooms on every tick', () => {
	const {travel} = setupTravel();
	for (let i = 0; i < 100; i++) assert.deepEqual(travel('W2N1'), {result: true, moved: true});
	assert.ok(world.meshSearches <= 6);
});

test('a mesh path found after the back-off is used', () => {
	const {creep, travel} = setupTravel();
	travel('W2N1');
	world.meshPath = [new RoomPosition(30, 10, 'W1N1')];
	for (let i = 0; i < 4; i++) travel('W2N1');
	assert.equal(world.meshSearches, 1);
	travel('W2N1');
	assert.equal(world.meshSearches, 2);
	assert.equal(world.searches.at(-1).target, 'W1N1@30x10');
	assert.deepEqual(creep.heapMemory._meshFailures, {});
});

test('another room is served at once, the failed one stays blocked', () => {
	const context = setupTravel();
	context.travel('W5N5');
	assert.equal(context.travel('W5N5').result, false);
	assert.deepEqual(context.travel('W2N1'), {result: true, moved: true});
	assert.equal(world.meshSearches, 2);
	assert.equal(context.roomSearches, 2);
	context.travel('W5N5');
	assert.equal(world.meshSearches, 2);
	assert.equal(context.roomSearches, 2);
});

for (const allowDanger of [false, true]) {
	for (const moveWithoutNavMesh of [false, true]) {
		test(`tile searches get allowDanger ${allowDanger}, ${moveWithoutNavMesh ? 'without' : 'with'} nav mesh`, () => {
			const {creep, travel} = setupTravel();
			creep.heapMemory.moveWithoutNavMesh = moveWithoutNavMesh;
			travel('W2N1', allowDanger);
			assert.equal(world.searches.at(-1).allowDanger, allowDanger);
		});
	}
}

test('a scout gives up on an unreachable room and picks another one', () => {
	const {creep, tick} = setup();
	globalThis.Memory = {strategy: {}};
	const {default: ScoutRole} = load('../../src/role/scout.ts', stubs);
	const role = new ScoutRole();
	role.getBestScoutOption = scout => {
		const [info] = role.filterScoutableRooms(scout, [{roomName: 'W5N5'}, {roomName: 'W6N6'}]);
		return info && {info};
	};

	creep.memory.scoutTarget = 'W5N5';
	for (let i = 0; i < 3 && creep.memory.scoutTarget === 'W5N5'; i++) tick(() => role.performScout(creep));
	assert.equal(creep.memory.scoutTarget, 'W6N6');
	assert.deepEqual(creep.memory.invalidScoutTargets, ['W5N5']);
});
