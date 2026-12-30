import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

class Position {
	constructor(x, y, roomName) {
		Object.assign(this, {x, y, roomName});
	}

	findClosestByRange() {
		return null;
	}

	getRangeTo(other) {
		const target = other.pos ?? other;
		return target.roomName === this.roomName ? Math.max(Math.abs(target.x - this.x), Math.abs(target.y - this.y)) : Infinity;
	}
}

Object.assign(globalThis, {
	RoomPosition: Position,
	StructureController: class {},
	OK: 0,
	ATTACK_POWER: 30,
	ATTACK: 'attack',
	RANGED_ATTACK: 'ranged_attack',
	HEAL: 'heal',
	RESOURCE_ENERGY: 'energy',
	SYSTEM_USERNAME: 'Screeps',
	Memory: {rooms: {}},
	Game: {time: 100, creepsByRole: {}, operationsByType: {mining: {}}, operations: {}},
	_: {
		filter: (list, predicate) => list.filter(predicate),
		size: list => list.length,
		each: (object, iteratee) => Object.entries(object).every(([key, value]) => iteratee(value, key) !== false),
		cloneDeep: object => structuredClone(object),
	},
});

const encodePosition = ({x, y, roomName}) => `${roomName}@${x}x${y}`;
const decodePosition = position => {
	const [, roomName, x, y] = position.match(/^(\w+)@(\d+)x(\d+)$/);
	return new Position(Number(x), Number(y), roomName);
};

let remotePath;
const stubs = {
	hivemind: {default: {settings: {get: () => []}, relations: {isAlly: () => false}, segmentMemory: {isReady: () => true}, hasIntervalPassed: (interval, time) => Game.time >= time + interval, log: () => ({info() {}})}},
	'utils/serialization': {encodePosition, decodePosition, serializePositionPath: path => path.map(encodePosition)},
	'utils/safe-room': {isProtectedRoom: () => false},
	'utils/provocation': {isReservedByStrongerPlayer: () => false, mustNotProvoke: () => false},
	'utils/container': {default: {get: () => null}},
	'role/role': {default: class {
		performRecycle(creep) {
			creep.calls.push('recycle');
			creep.heapMemory.suicideSpawn = 'spawn';
		}
	}},
	'empire/remote-path-manager':{default: class {
		getPathFor() {
			return remotePath;
		}
	}},
	'operation/operation': {default: class {
		constructor(name) {
			this.name = name;
			this.roomName = name.split(':')[1];
			this.memory = {};
		}

		addResourceCost() {}
	}},
};

function load(path, wholeModule) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return wholeModule ? module.exports : module.exports.default;
}

stubs['utils/map'] = load('../../src/utils/map.ts', true);
stubs['utils/cache'] = load('../../src/utils/cache.ts', true);
stubs['utils/creep-progress'] = load('../../src/utils/creep-progress.ts', true);

const Operation = load('../../src/operation/remote-mining.ts');
const SpawnRole = load('../../src/spawn-role/brawler.ts');
const BrawlerRole = load('../../src/role/brawler.ts');
const ClaimerRole = load('../../src/role/claimer.ts');

// Paths start at the source in W3N1 and end in our room W1N1.
const pathFrom = y => [
	...[10, 11, 12].map(x => new Position(x, y, 'W3N1')),
	...[10, 11, 12].map(x => new Position(x, y, 'W2N1')),
	new Position(10, y, 'W1N1'),
];
const sources = [new Position(9, 20, 'W3N1'), new Position(9, 30, 'W3N1')];
const enemies = {safe: false, expires: 200};

function spawnSetup(rooms) {
	Memory.rooms = rooms;
	const operation = new Operation('mine:W3N1');
	Object.assign(operation, {
		getPaths: () => Object.fromEntries(sources.map(source => [encodePosition(source), {path: pathFrom(source.y)}])),
		getRoomsOnPath: () => ['W3N1', 'W2N1', 'W1N1'],
		isPathBlocked: () => false,
		isProfitable: () => true,
		// Cached in the game.
		isUnderAttack: () => true,
		getTotalEnemyData: () => ({}),
	});
	Game.operationsByType.mining['mine:W3N1'] = operation;
	Game.operations['mine:W3N1'] = operation;

	const spawnRole = new SpawnRole();
	spawnRole.isActivelyUsedSource = () => true;
	spawnRole.getDefenseCreepSize = () => 1;
	spawnRole.calculateBodyCost = () => 0;
	const room = {name: 'W1N1', memory: {}, getRemoteHarvestSourcePositions: () => sources, getEffectiveAvailableEnergy: () => 10_000};
	const getOptions = () => {
		const options = [];
		spawnRole.getRemoteDefenseSpawnOptions(room, options);
		return options;
	};

	return {spawnRole, room, getOptions};
}

test('defenders go to the source if the mined room is attacked', () => {
	const {getOptions} = spawnSetup({W3N1: {enemies}, W2N1: {enemies}});
	assert.deepEqual(getOptions().map(option => option.targetPos), ['W3N1@9x20', 'W3N1@9x30']);
});

test('defenders go to a path tile if only a room on the way is attacked', () => {
	const {getOptions} = spawnSetup({W2N1: {enemies}});
	assert.deepEqual(getOptions().map(option => option.targetPos), ['W2N1@11x20', 'W2N1@11x30']);
});

test('the cooldown after a spawn applies to all sources of the room', () => {
	const {spawnRole, room, getOptions} = spawnSetup({W3N1: {enemies}});
	spawnRole.onSpawn(room, getOptions()[0], [], 'defender');
	assert.deepEqual(getOptions(), []);
});

// A creep that moves one tile of its cached path per tick.
function defender(start) {
	const calls = [];
	const creep = {
		calls,
		pos: start,
		heapMemory: {},
		memory: {target: 'W3N1@9x20', pathTarget: 'W3N1@9x20', operation: 'mine:W3N1'},
		room: {name: start.roomName, isMine: () => false, enemyCreeps: {}},
		isPartOfTrain: () => false,
		isInRoom: () => creep.pos.x > 2 && creep.pos.x < 47 && creep.pos.y > 2 && creep.pos.y < 47,
		getActiveBodyparts: type => (type === 'attack' ? 1 : 0),
		setCachedPath(path, reverse) {
			const positions = path.map(decodePosition);
			this.memory.cachedPath = {path: reverse ? positions.reverse() : positions, position: 0};
		},
		getCachedPath: () => creep.memory.cachedPath.path,
		clearCachedPath: () => delete creep.memory.cachedPath,
		hasArrived: () => false,
		followCachedPath() {
			const next = this.memory.cachedPath.path[this.memory.cachedPath.position++];
			if (next) this.move(next);
		},
		move(position) {
			calls.push(encodePosition(position));
			this.pos = position;
			this.room.name = position.roomName;
		},
		interRoomTravel(target) {
			if (this.pos.roomName === target.roomName) return false;

			calls.push('interRoomTravel ' + encodePosition(target));
			return true;
		},
		whenInRange: (range, target) => calls.push(`range ${range} ${encodePosition(target)}`),
	};

	return creep;
}

const role = new BrawlerRole();
const step = (creep, ticks = 1) => {
	for (let i = 0; i < ticks; i++) role.performMilitaryMove(creep);
};

test('a defender follows the remote path to the target room', () => {
	remotePath = pathFrom(20);
	const creep = defender(new Position(10, 20, 'W1N1'));
	step(creep, 5);
	assert.deepEqual(creep.calls, ['W1N1@10x20', 'W2N1@12x20', 'W2N1@11x20', 'W2N1@10x20', 'W3N1@12x20']);

	// Arrived, the path is dropped and it waits at the source.
	creep.calls.length = 0;
	step(creep);
	assert.deepEqual(creep.calls, ['range 3 W3N1@9x20']);
	assert.equal(creep.memory.cachedPath, undefined);
	assert.equal(creep.memory.pathTarget, undefined);
});

test('after a fight on the way, a defender goes back to the path', () => {
	remotePath = pathFrom(20);
	const creep = defender(new Position(10, 20, 'W1N1'));
	step(creep, 2);
	creep.room.enemyCreeps = {player: [{isDangerous: () => true, owner: {username: 'player'}}]};
	let fights = 0;
	stubs['utils/container'].default.get = () => ({
		getMostValuableTarget: () => null,
		performKitingMovement() {
			fights++;
			// What goTo() does.
			creep.memory.cachedPath = {path: [], position: 0};
		},
	});
	step(creep);
	creep.room.enemyCreeps = {};
	creep.calls.length = 0;
	step(creep);
	assert.equal(fights, 1);
	assert.deepEqual(creep.calls, ['W1N1@10x20']);
});

test('without a path, a defender travels to its target position', () => {
	remotePath = null;
	const creep = defender(new Position(10, 20, 'W1N1'));
	step(creep);
	assert.deepEqual(creep.calls, ['interRoomTravel W3N1@9x20']);
});

for (const isLoaded of [false, true]) {
	test(`a defender past the target room turns back, path loaded: ${isLoaded}`, () => {
		remotePath = pathFrom(20);
		const creep = defender(new Position(10, 20, 'W1N1'));
		creep.memory.target = 'W2N1@11x20';
		if (isLoaded) step(creep);
		// Pushed across the exit while kiting.
		creep.pos = new Position(12, 20, 'W3N1');
		creep.calls.length = 0;
		step(creep);
		assert.deepEqual(creep.calls, ['interRoomTravel W2N1@11x20']);

		// Back at the border of the target room, the path may not lead it out again.
		creep.pos = new Position(1, 20, 'W2N1');
		creep.calls.length = 0;
		step(creep);
		assert.deepEqual(creep.calls, ['range 3 W2N1@11x20']);
	});
}

for (const [isMine, range] of [[false, 21], [true, 10]]) {
	test(`another brawler waits within range ${range} of the center, own room: ${isMine}`, () => {
		const creep = defender(new Position(10, 20, 'W3N1'));
		creep.memory = {target: 'W3N1@9x20'};
		creep.room.isMine = () => isMine;
		step(creep);
		assert.deepEqual(creep.calls, [`range ${range} W3N1@25x25`]);
	});
}

test('a defender stuck on the remote path switches to the nav mesh', () => {
	remotePath = pathFrom(20);
	const creep = defender(new Position(10, 20, 'W1N1'));
	creep.followCachedPath = () => {};
	const tick = () => {
		step(creep);
		Game.time++;
	};

	for (let i = 0; i < 199; i++) tick();
	assert.deepEqual(creep.calls, []);
	tick();
	assert.deepEqual(creep.calls, ['interRoomTravel W3N1@9x20']);
	assert.equal(creep.memory.pathTarget, undefined);
	assert.equal(creep.memory.cachedPath, undefined);
	assert.equal(creep.heapMemory._travel.retried, true);
	assert.equal(creep.heapMemory._travel.avoid, undefined);
	Game.time = 100;
});

// What interRoomTravel() does once it has given up.
function giveUp(creep) {
	creep.heapMemory._givenUp = {room: decodePosition(creep.memory.target).roomName, until: Game.time + 500};
	creep.interRoomTravel = () => false;
}

test('a defender which gave up is recycled, and its target gets no defender for a while', () => {
	const {spawnRole, getOptions} = spawnSetup({W3N1: {enemies: {safe: false, expires: 5000}}});
	const creep = defender(new Position(10, 20, 'W1N1'));
	delete creep.memory.pathTarget;
	giveUp(creep);
	step(creep);
	assert.deepEqual(creep.calls, ['recycle']);
	// Also on every following tick.
	role.run(creep);
	assert.deepEqual(creep.calls, ['recycle', 'recycle']);

	// The other target still gets a defender.
	assert.deepEqual(getOptions().map(option => option.targetPos), ['W3N1@9x30']);

	Game.time += 1501;
	assert.deepEqual(getOptions().map(option => option.targetPos), ['W3N1@9x20', 'W3N1@9x30']);
	assert.ok(spawnRole);
	Game.time = 100;
});

test('all parts of a train which gave up are recycled', () => {
	const creep = defender(new Position(10, 20, 'W1N1'));
	delete creep.memory.pathTarget;
	const part = {calls: [], heapMemory: {}, fatigue: 0, pos: {roomName: 'W1N1', getDirectionTo: () => 1}, move() {}};
	creep.fatigue = 0;
	Object.assign(creep, {
		isPartOfTrain: () => true,
		isTrainFullySpawned: () => true,
		isTrainHead: () => true,
		isTrainJoined: () => true,
		getTrainParts: () => [creep, part],
	});
	giveUp(creep);
	step(creep);

	assert.deepEqual([creep.calls, part.calls], [['recycle'], ['recycle']]);
});

test('a claimer which gave up is recycled', () => {
	const claimer = new ClaimerRole();
	claimer.combatManager = {needsToFlee: () => false};
	const creep = defender(new Position(10, 20, 'W1N1'));
	creep.memory = {target: 'W4N1@9x20', mission: 'reserve'};
	giveUp(creep);
	claimer.run(creep);
	claimer.run(creep);

	assert.deepEqual(creep.calls, ['recycle', 'recycle']);
	assert.equal(stubs['utils/cache'].default.fromHeap('unreachable:W4N1@9x20'), true);
});

test('unreachable power rooms and rooms to reclaim get no defender', () => {
	const cache = stubs['utils/cache'].default;
	const spawnRole = new SpawnRole();
	spawnRole.getDefenseCreepSize = () => 1;
	spawnRole.navMesh = {findPath: () => ({incomplete: false})};
	const getRoomCenter = () => new Position(25, 25, 'W5N1');
	const room = {name: 'W1N1', getEffectiveAvailableEnergy: () => 20_000, roomPlanner: {getRoomCenter}};
	const target = {name: 'W5N1', needsReclaiming: () => true, isSafeForReclaiming: () => true, roomPlanner: {getRoomCenter}};
	Memory.rooms = {W6N1: {enemies: {safe: false, damage: 0, parts: {}}}};
	Game.creepsByRole.brawler = [];
	Memory.strategy = {power:{rooms: {W6N1: {isActive: true, spawnRooms: {W1N1: true}}}}};
	const powerOptions = () => {
		const options = [];
		spawnRole.getPowerHarvestDefenseSpawnOptions(room, options);
		return options;
	};

	assert.equal(spawnRole.canReclaimRoom(target, room), true);
	assert.equal(powerOptions().length, 1);
	cache.inHeap('unreachable:W5N1@25x25', 1500, () => true);
	cache.inHeap('unreachable:W6N1@24x24', 1500, () => true);
	assert.equal(spawnRole.canReclaimRoom(target, room), false);
	assert.equal(powerOptions().length, 0);
});
