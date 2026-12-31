import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const constants = ['WORK', 'CARRY', 'MOVE', 'ATTACK', 'RANGED_ATTACK', 'HEAL', 'CLAIM', 'TOUGH', 'RESOURCE_ENERGY', 'FIND_MY_CONSTRUCTION_SITES', 'LOOK_STRUCTURES', 'LOOK_CONSTRUCTION_SITES', 'FIND_NUKES'];
const structureTypes = {SPAWN: 'spawn', TOWER: 'tower', EXTENSION: 'extension', RAMPART: 'rampart', WALL: 'constructedWall', ROAD: 'road', CONTAINER: 'container', LAB: 'lab', NUKER: 'nuker', FACTORY: 'factory', OBSERVER: 'observer', POWER_SPAWN: 'powerSpawn', STORAGE: 'storage', LINK: 'link', INVADER_CORE: 'invaderCore', KEEPER_LAIR: 'keeperLair'};
const values = list => Object.values(list ?? {});
Object.assign(
	globalThis,
	Object.fromEntries(constants.map(name => [name, name.toLowerCase()])),
	Object.fromEntries(Object.entries(structureTypes).map(([name, type]) => [`STRUCTURE_${name}`, type])),
	{
		OK: 0,
		Structure: class {},
		ATTACK_POWER: 30,
		RANGED_ATTACK_POWER: 10,
		HEAL_POWER: 12,
		DISMANTLE_POWER: 50,
		MAX_CONSTRUCTION_SITES: 100,
		OBSTACLE_OBJECT_TYPES: [],
		CONSTRUCTION_COST: {rampart: 1, constructedWall: 1, container: 5000},
		Memory: {rooms: {}},
		Game: {time: 1000, cpu: {bucket: 10_000}, constructionSites: {}, myRooms: [], operationsByType: {mining: {}}},
		_: {
			filter: (list, predicate) => values(list).filter(predicate ?? Boolean),
			map: (list, iteratee) => values(list).map(iteratee),
			each: (list, iteratee) => Object.entries(list ?? {}).forEach(([key, value]) => iteratee(value, key)),
			size: list => values(list).length,
			groupBy: () => ({}),
		},
	},
);

const settings = {maxWallHealth: {3: 20_000, 4: 100_000, 5: 500_000, 6: 2_000_000, 7: 3_000_000, 8: 20_000_000}, minWallIntegrity: 1_000_000};
const stubs = {
	hivemind: {default: {log: () => ({info() {}}), settings: {get: name => settings[name]}, relations: {isAlly: name => name === 'friend', isNpc: name => name === 'Invader'}}},
	'utils/cache': {default: {inHeap: (key, ttl, callback) => callback(), inObject: (object, key, ttl, callback) => callback()}},
	'utils/container': {default: {get: () => ({isFunnelingElsewhere: () => false})}},
	'utils/serialization': {encodePosition: position => position.roomName},
	'utils/provocation': {mustNotProvoke: () => false},
	'utils/throttle': {throttle: () => false},
	'utils/avoided-targets': {isAvoided: () => false},
	'role/role': {default: class {}},
	'role/transporter': {default: class {
		performGetEnergy() {}
	}},
	'process/process': {default: class {}},
};

function load(path, name = 'default') {
	const source = readFileSync(new URL(`../../src/${path}.ts`, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {}, module, module.exports);
	return name ? module.exports[name] : module.exports;
}

stubs.utilities = {default: load('utilities')};
stubs['room-defense'] = load('room-defense', null);
stubs['utils/upgrade-budget'] = load('utils/upgrade-budget', null);
const RoomDefense = stubs['room-defense'].default;
const BuilderRole = load('role/builder');
const RoomManager = load('room/room-manager');
const IntelProcess = load('process/rooms/intel');

const SURPLUS_LEVELS = {4: 12_500, 5: 12_500, 6: 20_000, 7: 40_000, 8: 52_500};

function makeRoom({level = 5, stored = 100_000, storage = true, evacuating = false, strength = 0, cooldown = false} = {}) {
	Game.operationsByType.mining = {};
	Memory.rooms = {};
	const objects = {};
	Game.getObjectById = id => objects[id];

	const room = {
		name: 'W1N1',
		memory: {},
		stored,
		sites: [],
		structures: [],
		controller: {level, safeModeCooldown: cooldown ? 100 : undefined},
		storage: storage ? {} : undefined,
		myStructuresByType: {spawn: [{pos: {isEqualTo: () => false}}], tower: [{pos: {isEqualTo: () => false}}]},
		roomPlanner: {isPlannedLocation: (position, type) => type === 'rampart' || type === 'wall' || type === 'road'},
		creepsByRole: {},
		find: () => room.sites,
		isEvacuating: () => evacuating,
		isStripmine: () => false,
		getEffectiveAvailableEnergy: () => room.stored,
		getRemoteHarvestSourcePositions: () => [],
		getCreepsWithOrder: () => [],
	};
	room.defense = Object.create(RoomDefense.prototype);
	room.defense.room = room;
	room.defense.getEnemyStrength = () => strength;

	const add = (list, object) => {
		objects[object.id] = object;
		list.push(object);
		return object;
	};

	room.site = structureType => add(room.sites, {id: `${structureType}Site`, structureType, progress: 0, progressTotal: structureType === 'rampart' ? 1 : 5000, pos: {}});
	room.structure = (structureType, hits, hitsMax = 3_000_000) => add(room.structures, {id: `${structureType}${hits}`, structureType, hits, hitsMax, room, pos: {isEqualTo: () => false}, needsDismantling: () => false});

	return room;
}

function makeBuilder(room) {
	const role = new BuilderRole();
	role.isSafePosition = () => true;
	role.performRecycle = () => assert.fail('builder was recycled');
	const repaired = [];
	const creep = {
		id: 'builder',
		room,
		memory: {repairing: true},
		heapMemory: {},
		pos: {getRangeTo: () => 1},
		store: {energy: 50, getUsedCapacity: () => 50, getCapacity: () => 50},
		getActiveBodyparts: () => 1,
		whenInRange(range, target, callback) {
			callback();
		},
		repair: target => repaired.push(target.id),
		build: target => repaired.push(target.id),
	};
	const choose = () => {
		role.calculateBuilderTarget(creep);
		return creep.memory.order?.target;
	};

	return {role, creep, repaired, choose};
}

function isChosen(setup, add) {
	const room = makeRoom(setup);
	add(room);
	return Boolean(makeBuilder(room).choose());
}

const extension = room => room.site('extension');
const lab = room => room.site('lab');
const rampart = hits => room => room.structure('rampart', hits);

test('each kind of work needs its level of stored energy', () => {
	for (const level of [4, 5, 6, 7, 8]) {
		const chosen = stored => [extension, lab, rampart(50_000), rampart(300_000)]
			.map(add => isChosen({level, stored}, add));
		// At RCL 4 a rampart at 300k is above its target.
		const strong = level >= 5;

		assert.deepEqual(chosen(9999), [false, false, false, false], `RCL ${level}`);
		assert.deepEqual(chosen(10_000), [true, false, true, false], `RCL ${level}`);
		assert.deepEqual(chosen(SURPLUS_LEVELS[level] - 1), [true, false, true, false], `RCL ${level}`);
		assert.deepEqual(chosen(SURPLUS_LEVELS[level]), [true, true, true, strong], `RCL ${level}`);
	}
});

test('a builder with only surplus work left waits', () => {
	for (const level of [4, 5, 6, 7]) {
		const room = makeRoom({level, stored: 11_000});
		room.site('lab');
		room.site('extension');
		const {role, creep, choose} = makeBuilder(room);

		assert.equal(choose(), 'extensionSite');
		room.sites.pop();
		delete creep.memory.order;
		Game.getObjectById = () => null;
		role.run(creep);

		assert.ok(creep.heapMemory.waitForWorkUntil > Game.time);
		assert.equal(room.memory.noBuilderNeeded, undefined);
		assert.deepEqual(creep.memory, {repairing: true});
	}
});

test('a builder waits for strong ramparts that others still have an order for', () => {
	const room = makeRoom({stored: 11_000});
	room.structure('constructedWall', 300_000);
	room.getCreepsWithOrder = () => ['other', 'another'];
	const {creep, choose} = makeBuilder(room);

	assert.equal(choose(), undefined);
	assert.ok(creep.heapMemory.waitForWorkUntil > Game.time);
});

test('a running rampart order stops and goes on with the stored energy', () => {
	for (const level of [5, 6, 7]) {
		const room = makeRoom({level});
		room.structure('rampart', 300_000);
		const {role, creep, repaired} = makeBuilder(room);

		assert.equal(role.performRepair(creep), true);
		room.stored = SURPLUS_LEVELS[level] - 1;
		assert.equal(role.performRepair(creep), false);
		assert.equal(creep.memory.order, undefined);
		role.repairNearby(creep);
		assert.equal(repaired.length, 1);

		room.stored = SURPLUS_LEVELS[level];
		Game.time += 5;
		assert.equal(role.performRepair(creep), true);
		assert.equal(repaired.length, 2);
	}
});

test('urgent work is done with little energy', () => {
	for (const level of [4, 5, 6, 7]) {
		const setup = {level, stored: 3000};
		assert.ok(isChosen(setup, rampart(5000)));
		assert.ok(isChosen(setup, room => room.structure('container', 1000, 250_000)));
		assert.ok(isChosen(setup, room => room.site('rampart')));
		assert.ok(isChosen(setup, room => {
			room.myStructuresByType.tower = [];
			room.site('tower');
		}));
		assert.ok(!isChosen(setup, room => room.site('tower')));
		assert.ok(isChosen({...setup, strength: 2}, rampart(50_000)));
		assert.ok(isChosen({...setup, strength: 2}, lab));
	}
});

test('a player threat makes ramparts below their target useful', () => {
	const seen = (roomName, player) => room => {
		room.structure('rampart', 300_000);
		room.getRemoteHarvestSourcePositions = () => [{roomName: 'W3N1'}];
		Game.operationsByType.mining = {'mine:W3N1': {getRoomsOnPath: () => ['W1N1', 'W2N1', 'W3N1'], isUnderAttack: () => false}};
		Memory.rooms[roomName] = {enemies: {player, expires: Game.time + 100}};
	};

	for (const level of [5, 6, 7]) {
		const setup = {level, stored: 10_000};
		assert.ok(isChosen({...setup, cooldown: true}, rampart(300_000)));
		assert.ok(isChosen(setup, seen('W1N1', true)));
		assert.ok(isChosen(setup, seen('W2N1', true)));
		assert.ok(!isChosen(setup, seen('W2N1', false)));
		assert.ok(!isChosen({...setup, stored: 9999}, seen('W2N1', true)));
	}
});

test('intel only flags dangerous creeps of players', () => {
	const flag = owner => {
		const process = Object.create(IntelProcess.prototype);
		process.room = {
			name: 'W2N1',
			memory: {},
			structuresByType: {},
			isMine: () => false,
			enemyCreeps: {[owner]: [{owner: {username: owner}, body: [], ticksToLive: 100, isDangerous: () => true, getHealCapacity: () => 0, getDamageCapacity: () => 30}]},
		};
		process.findHostiles();
		return Boolean(process.room.memory.enemies?.player);
	};

	assert.equal(flag('someone'), true);
	assert.equal(flag('Invader'), false);
	assert.equal(flag('friend'), false);
});

test('rooms without a budget keep their rules', () => {
	for (const setup of [{storage: false}, {level: 3}, {evacuating: true}]) {
		assert.ok(isChosen({...setup, stored: 3000}, lab));
		assert.ok(isChosen({...setup, stored: 5000}, rampart(15_000)));
		assert.ok(!isChosen({...setup, stored: 3000}, rampart(15_000)));
	}
});

test('at most 2 sites of expensive structures, and the room is not considered built', () => {
	const placed = [];
	const room = makeRoom();
	const manager = Object.create(RoomManager.prototype);
	const flags = [];
	const position = () => ({
		lookFor: () => [],
		findInRange: () => [],
		createConstructionSite(structureType) {
			placed.push(structureType);
			return 0;
		},
	});
	Object.assign(manager, {
		room,
		memory: {},
		featureFlags: {isSet: () => false, getNumeric: () => room.controller.level, set: flag => flags.push(flag)},
		roomPlanner: {isPlanningFinished: () => true, getLocations: () => [position(), position(), position()]},
		recoverRoom: () => false,
		cleanRoom() {},
		checkWallIntegrity: () => true,
		manageStructures() {
			this.buildPlannedStructures('lab', 'lab');
			this.buildPlannedStructures('nuker', 'nuker');
			this.buildPlannedStructures('extension', 'extension');
		},
	});

	manager.runLogic();
	assert.deepEqual(placed, ['lab', 'lab', 'extension', 'extension', 'extension']);

	// Waiting sites count as well.
	placed.length = 0;
	room.sites = [{structureType: 'lab'}, {structureType: 'factory'}];
	manager.runLogic();
	assert.deepEqual(placed, ['extension', 'extension', 'extension']);
	assert.deepEqual(flags, []);
});
