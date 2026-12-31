import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as avoidedTargets from '../../src/utils/avoided-targets.ts';

Object.assign(globalThis, {
	Structure: class {},
	RoomPosition: class {
		constructor(x, y, roomName) {
			Object.assign(this, {x, y, roomName});
		}
	},
	FIND_MY_CONSTRUCTION_SITES: 'sites',
	FIND_CONSTRUCTION_SITES: 'sites',
	FIND_NUKES: 'nukes',
	LOOK_STRUCTURES: 'structure',
	LOOK_CONSTRUCTION_SITES: 'constructionSite',
	LOOK_CREEPS: 'creep',
	LOOK_POWER_CREEPS: 'powerCreep',
	RESOURCE_ENERGY: 'energy',
	STRUCTURE_TOWER: 'tower',
	STRUCTURE_RAMPART: 'rampart',
	STRUCTURE_WALL: 'constructedWall',
	STRUCTURE_ROAD: 'road',
	STRUCTURE_CONTAINER: 'container',
	STRUCTURE_SPAWN: 'spawn',
	STRUCTURE_EXTENSION: 'extension',
	STRUCTURE_STORAGE: 'storage',
	STRUCTURE_LINK: 'link',
	STRUCTURE_LAB: 'lab',
	STRUCTURE_NUKER: 'nuker',
	STRUCTURE_FACTORY: 'factory',
	OBSTACLE_OBJECT_TYPES: [],
	CONTROLLER_STRUCTURES: {tower: {3: 1}},
	BODYPART_COST: {work: 100, move: 50, carry: 50},
	SPAWN_ENERGY_CAPACITY: 300,
	MAX_CONSTRUCTION_SITES: 100,
	OK: 0,
	Game: {constructionSites: {}},
	Memory: {rooms: {}},
	_: {
		filter: (list, predicate = Boolean) => Object.values(list ?? {}).filter(predicate),
		find: (list, predicate) => Object.values(list ?? {}).find(predicate),
		map: (list, iteratee) => list.map(iteratee),
		size: list => Object.keys(list ?? {}).length,
	},
});

function load(path, stubs = {}) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports.default;
}

const roomDefense = {ENEMY_STRENGTH_NONE: 0, ENEMY_STRENGTH_NORMAL: 2};
const hivemind = {default: {settings: {get: () => 100_000}}};
const BuilderRole = load('../../src/role/builder.ts', {
	'room-defense': roomDefense,
	'utils/avoided-targets': avoidedTargets,
	'utils/upgrade-budget': {getAllowedWork: () => 2, WORK_SURPLUS: 2},
	hivemind,
	utilities: {default: load('../../src/utilities.ts')},
	'utils/cache': {default: {inHeap: (key, ttl, callback) => callback(), inObject: (object, key, ttl, callback) => callback()}},
});
const RemoteBuilderRole = load('../../src/role/builder.remote.ts', {hivemind, 'utils/avoided-targets': avoidedTargets});
const RoomManager = load('../../src/room/room-manager.ts', {
	'utils/persistent-feature-flag': {default: class {}},
});

const towerSite = {id: 'tower', structureType: 'tower', progress: 4000, progressTotal: 5000};
const spawnSite = {id: 'spawn', structureType: 'spawn', progress: 0, progressTotal: 15_000};

test('room without a spawn: the spawn site is placed first, without ramparts', () => {
	const placed = [];
	const position = {
		lookFor: () => [],
		findInRange: () => [],
		createConstructionSite(type) {
			placed.push(type);
			return 0;
		},
	};
	const manager = new RoomManager({controller: {level: 3}, energyCapacityAvailable: 800});
	manager.roomPlanner = {isPlannedLocation: () => true, getLocations: () => [position]};
	manager.structuresByType = {};
	manager.roomConstructionSites = [];
	manager.newStructures = 0;
	manager.checkWallIntegrity = () => false;
	manager.buildRoomDefenseFirst();
	assert.equal(placed[0], 'spawn');

	placed.length = 0;
	manager.newStructures = 0;
	manager.structuresByType = {spawn: [{}]};
	manager.buildRoomDefenseFirst();
	assert.ok(!placed.includes('spawn'));
});

test('builder in a room without a spawn builds the spawn before a tower', () => {
	const room = {
		name: 'W1N1',
		memory: {},
		controller: {level: 3},
		defense: {getEnemyStrength: () => 0},
		structures: [],
		myStructuresByType: {},
		find: () => [towerSite, spawnSite],
		getCreepsWithOrder: () => [],
	};
	const builder = new BuilderRole();
	builder.isSafePosition = () => true;
	const creep = {room, memory: {}, heapMemory: {}, pos: {getRangeTo: () => 1}};
	builder.calculateBuilderTarget(creep);

	assert.equal(creep.memory.order.target, 'spawn');
});

// Runs a building remote builder and returns what it did.
function remoteBuild({spawns = [], level = 3, sites = [towerSite, spawnSite], buildTarget}) {
	const rampart = {id: 'rampart', structureType: 'rampart', hits: 100, hitsMax: 300_000, my: true};
	const room = {
		controller: {level, ticksToDowngrade: 5000, progress: 0, progressTotal: 100},
		isMine: () => true,
		needsReclaiming: () => true,
		structuresByType: {spawn: spawns, rampart: [rampart]},
		myStructuresByType: {spawn: spawns},
		find: () => sites,
	};
	const actions = [];
	const creep = {
		room,
		memory: {building: true, buildTarget},
		heapMemory: {},
		store: {getUsedCapacity: () => 50, getFreeCapacity: () => 0},
		whenInRange: (range, target) => actions.push(target.id),
	};
	Game.getObjectById = id => [rampart, ...sites].find(object => object.id === id);
	new RemoteBuilderRole().run(creep);

	return creep.memory.upgrading ? 'upgrade' : actions[0];
}

test('remote builder in a room without a spawn builds the spawn first', () => {
	assert.equal(remoteBuild({}), 'spawn');
	assert.equal(remoteBuild({buildTarget: 'tower'}), 'spawn');
	assert.equal(remoteBuild({level: 1}), 'upgrade');
});

test('remote builder in a room with a spawn upgrades to RCL 4 first', () => {
	assert.equal(remoteBuild({spawns: [{store: {energy: 300, getCapacity: () => 300}}]}), 'upgrade');
});

test('remote builder waits in the shelter, then goes home', () => {
	const travelled = [];
	const creep = {
		memory: {shelterRoom: 'W1N2', targetRoom: 'W1N1'},
		pos: {roomName: 'W1N2'},
		interRoomTravel(position) {
			travelled.push(position.roomName);
			return position.roomName !== this.pos.roomName;
		},
		whenInRange() {},
	};
	Memory.rooms = {W1N1: {enemies: {safe: false}}};
	new RemoteBuilderRole().run(creep);
	assert.deepEqual(travelled, ['W1N2']);
	assert.equal(creep.memory.shelterRoom, 'W1N2');

	Memory.rooms.W1N1.enemies.safe = true;
	new RemoteBuilderRole().run(creep);
	assert.deepEqual(travelled, ['W1N2', 'W1N1']);
	assert.equal(creep.memory.shelterRoom, undefined);
});
