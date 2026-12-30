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

	findPathTo(target, {range, maxOps = 2000}) {
		world.searches.push({target: encode(target), maxOps});
		const end = isReachable(target) ? target : {x: Math.max(this.x, 30), y: target.y};
		const path = [];
		let {x, y} = this;
		while ((x !== end.x || y !== end.y) && new RoomPosition(x, y, this.roomName).getRangeTo(target) > range) {
			x += Math.sign(end.x - x);
			y += Math.sign(end.y - y);
			path.push({x, y, direction: new RoomPosition(x, y, this.roomName)});
		}

		return path;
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
	ATTACK: 'attack',
	RANGED_ATTACK: 'ranged_attack',
	HEAL: 'heal',
	CLAIM: 'claim',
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
		some: (list, predicate) => Object.values(list ?? {}).some(item => predicate(item)),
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

// With `walledIn`, only room centres are blocked, up to a range of 21.
function getPath(start, {pos, range}, allowDanger, options) {
	const maxOps = options.maxOps ?? 10_000;
	const incomplete = world.walledIn ? pos.x === 25 && pos.y === 25 && !(range >= 21) : !isReachable(pos);
	world.searches.push({target: encode(pos), range, incomplete, maxOps, allowDanger: options.allowDanger, avoidNearbyCreeps: options.avoidNearbyCreeps});

	const end = incomplete ? (world.partial ? {x: 30, y: pos.y} : start) : pos;
	const path = [];
	let {x, y, roomName} = start;
	const walkTo = (goal, goalRange = 0) => {
		while (Math.max(Math.abs(goal.x - x), Math.abs(goal.y - y)) > goalRange) {
			x += Math.sign(goal.x - x);
			y += Math.sign(goal.y - y);
			path.push(new RoomPosition(x, y, roomName));
		}
	};

	// W2N1 is west of W1N1.
	if (!incomplete && pos.roomName !== roomName) {
		walkTo({x: 0, y});
		[x, roomName] = [49, pos.roomName];
		path.push(new RoomPosition(x, y, roomName));
	}

	walkTo(end, incomplete ? 0 : range);

	return {path, incomplete, ops: incomplete ? maxOps : world.ops};
}

const stubs = {
	'utils/container': {default: {get: key => ({
		TrafficManager: {setMoving() {}, setBlockingCreep() {}},
		RoomStatus: {},
		NavMesh: {getRoomDistance: () => 1},
	})[key]}},
	hivemind: {default: {
		log: () => ({error() {}, debug() {}, info: (...args) => world.lines.push(args.join(' '))}),
		segmentMemory: {isReady: () => !world.noMemory},
	}},
	'utils/nav-mesh': {default: class {
		findPath(start, end, options) {
			world.meshSearches++;
			world.avoided.push(options.avoidExit && encode(options.avoidExit));
			const path = options.avoidExit ? world.otherPath : world.meshPath;
			return path ? {incomplete: false, path} : {incomplete: true};
		}
	}},
	'settings-manager': {default: {get: key => key === 'disableRoomVisuals'}},
	utilities: {default: {getPath, getBestOption: list => [...list].sort((a, b) => b.priority - a.priority || b.weight - a.weight)[0]}},
	'utils/serialization': {
		encodePosition: encode,
		decodePosition: decode,
		serializePositionPath: path => path.map(pos => encode(pos)),
		deserializePositionPath: path => path.map(pos => decode(pos)),
	},
	'room-intel': {getRoomIntel: () => ({registerScoutAttempt() {}})},
	'role/role': {default: class {}},
};
stubs['utils/map'] = load('../../src/utils/map.ts', {});
stubs['utils/creep-progress'] = load('../../src/utils/creep-progress.ts', stubs);
load('../../src/prototype/creep.movement.ts', stubs);

function setup(changes = {}) {
	Object.assign(world, {open: false, partial: false, walledIn: false, ops: 100, searches: [], meshPath: null, meshSearches: 0, otherPath: null, avoided: [], lines: [], noMemory: false}, changes);
	globalThis.Game = {time: 1000, rooms: {}, map: {getRoomLinearDistance: () => 1}};

	const creep = Object.assign(new Creep(), {
		name: 'test',
		pos: new RoomPosition(10, 10, 'W1N1'),
		memory: {},
		heapMemory: {},
		room: {
			get name() {
				return creep.pos.roomName;
			},
			visual: {text() {}},
			calculateRoomPath: () => ['W2N1'],
		},
		say() {},
		move(pos) {
			this.next = pos;
		},
	});

	const tick = callback => {
		const result = callback();
		const moved = Boolean(creep.next);
		if (creep.next && !creep.blocked) creep.pos = creep.next;
		else if (creep.pos.roomName === 'W1N1' && creep.pos.x === 0) creep.pos = new RoomPosition(49, creep.pos.y, 'W2N1');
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
	assert.equal(creep.heapMemory._meshFailures.size, 0);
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

// A cached path that starts in W2N1.
const farPath = () => ({path: [40, 41, 42].map(x => encode(new RoomPosition(x, 10, 'W2N1'))), position: null});

test('a hauler walks to a cached path in another room with one search', () => {
	const {creep, tick} = setup({open: true});
	creep.memory.cachedPath = farPath();
	for (let i = 0; i < 40 && creep.pos.roomName === 'W1N1'; i++) tick(() => creep.followCachedPath());
	assert.equal(creep.pos.roomName, 'W2N1');
	assert.equal(world.searches.length, 1);
});

test('a hauler blocked for 3 ticks searches once more', () => {
	const {creep, tick} = setup({open: true});
	creep.memory.cachedPath = farPath();
	for (let i = 0; i < 40 && creep.pos.roomName === 'W1N1'; i++) {
		creep.blocked = i >= 3 && i < 6;
		tick(() => creep.followCachedPath());
	}

	assert.equal(creep.pos.roomName, 'W2N1');
	assert.deepEqual(world.searches.map(search => Boolean(search.avoidNearbyCreeps)), [false, true]);
});

test('a hauler rarely searches for an unreachable path start', () => {
	const {creep, tick, fullSearches} = setup();
	creep.memory.cachedPath = farPath();
	for (let i = 0; i < 100; i++) tick(() => creep.followCachedPath());
	assert.ok(fullSearches() <= 6);
});

for (const [x, reachable] of [[35, true], [45, false]]) {
	test(`a blocked goTo() searches only for its target, reachable: ${reachable}`, () => {
		const {creep, goTo, fullSearches} = setup();
		const target = encode(new RoomPosition(x, 10, 'W1N1'));
		creep.memory.go = {target, lastAccess: Game.time};
		creep.memory.cachedPath = farPath();
		for (let i = 0; i < 100; i++) {
			const count = world.searches.length;
			goTo(x);
			assert.ok(world.searches.length <= count + 1);
		}

		assert.deepEqual([...new Set(world.searches.map(search => search.target))], [target]);
		assert.ok(fullSearches() <= (reachable ? 1 : 6));
		assert.equal(creep.pos.x, reachable ? 35 : 10);
	});
}

const {default: BrawlerRole} = load('../../src/role/brawler.ts', stubs);

function setupBrawler(part, positions) {
	const context = setup();
	const {creep, tick} = context;
	const targets = positions.map(([x, y], i) => ({id: `t${i}`, pos: new RoomPosition(x, y, 'W1N1')}));
	Game.getObjectById = id => targets.find(target => target.id === id);
	creep.getActiveBodyparts = type => (type === part ? 1 : 0);

	const role = new BrawlerRole();
	// Earlier targets are preferred.
	role.getAvailableMilitaryTargets = () => targets.map((object, i) => ({priority: 4, weight: -i, type: 'hostilecreep', object}));
	const fight = () => tick(() => {
		role.calculateMilitaryTarget(creep);
		role.moveToEngageTarget(creep, Game.getObjectById(creep.memory.order.target));
	});

	return {...context, targets, fight};
}

for (const part of ['attack', 'ranged_attack']) {
	test(`a brawler rarely searches for an unreachable target, ${part}`, () => {
		const {fight, fullSearches} = setupBrawler(part, [[45, 10]]);
		for (let i = 0; i < 100; i++) fight();
		assert.ok(fullSearches() <= 6);
	});
}

test('a brawler searches cheaply for an unreachable target that moves', () => {
	const {fight, targets, fullSearches} = setupBrawler('attack', [[45, 10]]);
	for (let i = 0; i < 100; i++) {
		targets[0].pos = new RoomPosition(45, 10 + (i % 2), 'W1N1');
		fight();
	}

	assert.ok(fullSearches() <= 6);
	assert.ok(world.searches.every(search => search.maxOps === 2000 || search.maxOps === 500));
});

test('a brawler follows a reachable target that moves on every tick', () => {
	const {creep, fight, targets} = setupBrawler('attack', [[15, 10]]);
	for (let i = 0; i < 100; i++) {
		targets[0].pos = new RoomPosition(15, 10 + (i % 2), 'W1N1');
		assert.equal(fight().moved, true);
	}

	assert.equal(world.searches.length, 100);
	assert.equal(creep.heapMemory._pathFailure, undefined);
});

test('a brawler leaves an unreachable target for a reachable one', () => {
	const {creep, fight, targets} = setupBrawler('attack', [[45, 10], [10, 30]]);
	fight();
	assert.equal(fight().moved, true);
	assert.equal(creep.memory.order.target, 't1');

	targets[0].pos = new RoomPosition(creep.pos.x + 3, creep.pos.y, 'W1N1');
	fight();
	assert.equal(creep.memory.order.target, 't0');
});

// A route through the exit to the target in W2N1.
for (const [name, target, range] of [['room centre', [25, 25], 21], ['target', [30, 10], 1]]) {
	test(`the last leg to a ${name} asks for range ${range}, exits for range 1`, () => {
		const meshPath = [new RoomPosition(0, 10, 'W1N1'), new RoomPosition(...target, 'W2N1')];
		const {creep, tick} = setup({meshPath});
		const moves = [];
		creep.moveToRange = (pos, moveRange) => moves.push([encode(pos), moveRange]);
		const travel = () => tick(() => creep.interRoomTravel(meshPath[1]));

		travel();
		// Next to the exit, the creep moves on.
		creep.pos = new RoomPosition(1, 10, 'W1N1');
		travel();
		travel();

		const last = [encode(meshPath[1]), range];
		assert.deepEqual(moves, [[encode(meshPath[0]), 1], last, last]);
	});
}

for (const moveWithoutNavMesh of [false, true]) {
	test(`a creep gets into a room with a blocked centre, ${moveWithoutNavMesh ? 'without' : 'with'} nav mesh`, () => {
		const center = new RoomPosition(25, 25, 'W2N1');
		const {creep, tick} = setup({walledIn: true});
		if (!moveWithoutNavMesh) world.meshPath = [new RoomPosition(0, 10, 'W1N1'), center];

		for (let i = 0; i < 40 && tick(() => creep.interRoomTravel(center)).result; i++) {
			// Ending a tick on an exit tile takes the creep into the next room.
			if (creep.pos.roomName === 'W1N1' && creep.pos.x === 0) creep.pos = new RoomPosition(49, creep.pos.y, 'W2N1');
		}

		assert.equal(creep.pos.roomName, 'W2N1');
		assert.ok(creep.isInRoom());
		assert.deepEqual(world.searches.filter(search => search.incomplete), []);
	});
}

for (const [mine, range] of [[false, 21], [true, 3]]) {
	test(`a scout without a target waits within range ${range} in ${mine ? 'our own' : 'a foreign'} room`, () => {
		const {creep} = setup();
		creep.room.isMine = () => mine;
		const ranges = [];
		creep.whenInRange = waitRange => ranges.push(waitRange);
		const {default: ScoutRole} = load('../../src/role/scout.ts', stubs);
		new ScoutRole().performScout(creep);

		assert.deepEqual(ranges, [range]);
	});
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

// The way to W3N1 leads through the exit on the left, which does not work: the
// creep switches between both sides of it.
const exit = new RoomPosition(0, 10, 'W1N1');
const otherExit = new RoomPosition(10, 0, 'W1N1');
const farTarget = new RoomPosition(25, 25, 'W3N1');

function setupFlip(changes = {}) {
	const context = setup({meshPath: [exit, farTarget], ...changes});
	const {creep, tick} = context;
	creep.moveToRange = () => true;
	creep.pos = exit;
	context.travel = (target = farTarget) => tick(() => creep.interRoomTravel(target)).result;
	context.flip = ticks => Array.from({length: ticks}, () => {
		const next = creep.pos.roomName === 'W1N1' ? new RoomPosition(49, 10, 'W2N1') : exit;
		const result = context.travel();
		creep.pos = next;
		return result;
	});

	return context;
}

test('a creep stuck at a border tries another route, then gives up for a while', () => {
	const {creep, travel, flip} = setupFlip({otherPath: [otherExit, farTarget]});
	// The first tick in W2N1 enters a new room.
	assert.ok(flip(200).every(Boolean));
	assert.deepEqual(world.avoided, [undefined]);
	flip(2);
	assert.deepEqual(world.avoided, [undefined, 'W1N1@0x10']);
	assert.equal(creep.heapMemory._nmp.path[0], 'W1N1@10x0');

	// Again one tick to enter the other room, then 200.
	assert.ok(flip(200).every(Boolean));
	assert.deepEqual(flip(2), [false, false]);
	assert.equal(world.lines.length, 1);
	assert.match(world.lines[0], /W3N1 25,25 avoided exit W1N1@0x10/);
	assert.doesNotMatch(world.lines[0], /\bat\b/);

	const searches = [world.meshSearches, world.searches.length];
	assert.ok(!flip(490).some(Boolean));
	assert.deepEqual([world.meshSearches, world.searches.length], searches);
	// Another room is served at once.
	assert.equal(travel(new RoomPosition(25, 25, 'W4N1')), true);
	Game.time += 10;
	assert.equal(travel(), true);
	// The trip starts from the beginning.
	assert.equal(world.avoided.at(-1), undefined);
});

for (const [name, changes, avoided] of [['there is no other route', {}, 'W1N1@0x10'], ['there was no route', {meshPath: null}, 'none']]) {
	test(`a creep stuck at a border gives up right away if ${name}`, () => {
		const {creep, flip} = setupFlip(changes);
		// Keep the fallback going, there is no way by rooms from the other side.
		creep.room.calculateRoomPath = () => ['W3N1'];
		const results = flip(202);
		// One tick to enter W2N1, then 200.
		assert.equal(results.indexOf(false), 201);
		assert.equal(world.lines.length, 1);
		assert.ok(world.lines[0].endsWith('avoided exit ' + avoided));
	});
}

test('only a new room starts the count again, tired and blind ticks do not count', () => {
	const {creep, travel} = setupFlip();
	const count = (ticks, roomName, changes = {}) => {
		creep.pos = new RoomPosition(10, 10, roomName);
		creep.fatigue = changes.fatigue ?? 0;
		world.noMemory = changes.noMemory ?? false;
		for (let i = 0; i < ticks; i++) travel();
		return creep.heapMemory._travel.ticks;
	};

	assert.equal(count(50, 'W1N1'), 50);
	assert.equal(count(1, 'W2N1'), 0);
	assert.equal(count(10, 'W1N1'), 10);
	assert.equal(count(10, 'W2N1'), 20);
	assert.equal(count(10, 'W2N1', {fatigue: 2}), 20);
	assert.equal(count(10, 'W2N1', {noMemory: true}), 20);

	// Twice in the same tick counts once.
	Game.time--;
	assert.equal(count(1, 'W2N1'), 20);
});

test('a creep which finds the other route arrives, and its state is gone', () => {
	const {creep, travel, flip} = setupFlip({otherPath: [otherExit, farTarget]});
	flip(202);
	creep.pos = new RoomPosition(25, 20, 'W3N1');
	assert.equal(travel(), false);
	assert.equal(creep.heapMemory._travel, undefined);
	assert.equal(creep.heapMemory._nmp, undefined);
	assert.equal(world.lines.length, 0);
});

test('a scout which gave up picks another room', () => {
	const {creep, tick} = setup();
	globalThis.Memory = {strategy: {}};
	const {default: ScoutRole} = load('../../src/role/scout.ts', stubs);
	const role = new ScoutRole();
	role.getBestScoutOption = () => ({info: {roomName: 'W6N6'}});
	creep.memory.scoutTarget = 'W5N5';
	creep.heapMemory._givenUp = {room: 'W5N5', until: Game.time + 500};

	tick(() => role.performScout(creep));
	assert.equal(creep.memory.scoutTarget, 'W6N6');
	assert.equal(world.searches.length + world.meshSearches, 0);
});
