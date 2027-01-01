import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

Object.assign(globalThis, {
	CARRY: 'carry',
	WORK: 'work',
	BUILD_POWER: 5,
	HARVEST_POWER: 2,
	CONTAINER_HITS: 250_000,
	CONTROLLER_RESERVE_MAX: 5000,
	CREEP_SPAWN_TIME: 3,
	STRUCTURE_KEEPER_LAIR: 'keeperLair',
	RESOURCE_ENERGY: 'energy',
	_: {
		filter: (list, predicate) => Object.values(list ?? {}).filter(predicate),
		map: (list, iteratee) => list.map(iteratee),
		some: (list, predicate) => Object.values(list ?? {}).some(predicate),
		sum: list => list.reduce((total, item) => total + item, 0),
	},
});

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

const stubs = {
	hivemind: {default: {segmentMemory: {isReady: () => true}}},
	'utils/cache': {default: {inHeap: (key, ttl, callback) => callback(), inObject: (object, key, ttl, callback) => callback()}},
	'utils/serialization': {encodePosition: position => position.roomName},
	'room-intel': {getRoomIntel: () => ({
		isSourceKeeperRoom: () => false,
		getReservationStatus: () => Memory.reservation,
		getSourcePositions: () => [],
	})},
	'utils/account': {getUsername: () => 'me'},
	'room-defense': {ENEMY_STRENGTH_NORMAL: 2},
	'utils/cpu-budget': {default: {getHarvesterSizeFactor: () => 1}},
};
stubs['utils/safe-room'] = load('../../src/utils/safe-room.ts', stubs);
stubs['operation/operation'] = load('../../src/operation/operation.ts', stubs);
stubs['spawn-role/spawn-role'] = load('../../src/spawn-role/spawn-role.ts', stubs);
const {default: RemoteMiningOperation} = load('../../src/operation/remote-mining.ts', stubs);
const {default: RemoteMiningSpawnRole} = load('../../src/spawn-role/remote-mining.ts', stubs);

const enemies = (damage = 1000, heal = 500, attack = 20) => ({safe: false, expires: 100_000, damage, heal, parts: {attack}});

// Home is W1N1, the remote is W1N3 and the route leads through W1N2.
function setup({safeMode, strength = 4, container = true} = {}) {
	const room = {
		name: 'W1N1',
		memory: {},
		controller: {level: 3, safeMode},
		defense: {getEnemyStrength: () => strength},
		isMine: () => true,
		getRemoteHarvestSourcePositions: () => [{roomName: 'W1N3'}],
	};
	globalThis.Memory = {rooms: {W1N1: {enemies: enemies()}}, operations: {'mine:W1N3': {roomName: 'W1N3'}}};
	globalThis.Game = {time: 1000, rooms: {W1N1: room}, creeps: {}, creepsByRole: {}, operations: {}, operationsByType: {mining: {}}};
	const operation = new (class extends RemoteMiningOperation {
		getPaths() {
			return {W1N3: {travelTime: 80, requiredCarryParts: 4, path: ['W1N3', 'W1N2', 'W1N1'].map(roomName => ({roomName}))}};
		}

		needsDismantler() {
			return false;
		}

		hasContainer() {
			return container;
		}

		getContainer() {
			return null;
		}

		getHarvesterSize() {
			return 6;
		}
	})('mine:W1N3');
	Game.operationsByType.mining['mine:W1N3'] = operation;

	const role = new RemoteMiningSpawnRole();
	role.getMaximumHaulerSize = () => 4;
	role.getMaximumHaulerBody = () => [];
	role.getHarvesterCreepBody = () => [];
	return {room, operation, role, options: () => role.getSpawnOptions(room)};
}

const spawnHaulers = ({role, room}) => {
	for (const name of ['a', 'b', 'c']) role.onSpawn(room, {unitType: 'hauler'}, [], name);
};

for (const [title, config, count] of [
	['safe mode', {safeMode: 15_000}, 1],
	['no safe mode', {}, 0],
	['safe mode almost over', {safeMode: 500}, 0],
]) {
	test(`${count} remote spawn options with a deadly enemy at home, ${title}`, () => {
		assert.equal(setup(config).options().length, count);
	});
}

for (const roomName of ['W1N3', 'W1N2']) {
	test(`no remote spawn options with an enemy in ${roomName} despite safe mode`, () => {
		const {options} = setup({safeMode: 15_000});
		Memory.rooms[roomName] = {enemies: enemies()};
		assert.equal(options().length, 0);
	});
}

test('early losses stop spawning until they expire', () => {
	const context = setup({safeMode: 15_000});
	spawnHaulers(context);
	Game.time += 999;
	assert.equal(context.options().length, 0);
	Game.time += 1;
	context.role.roomTimeouts = {};
	assert.equal(context.options().length, 1);
	assert.deepEqual(context.room.memory.remoteSafeModeSpawns, {});
});

test('living creeps are not losses', () => {
	const context = setup({safeMode: 15_000});
	spawnHaulers(context);
	Game.creeps.a = {};
	assert.equal(context.options().length, 1);
});

test('creeps spawned before the exception applied do not count', () => {
	const context = setup({safeMode: 15_000, strength: 0});
	spawnHaulers(context);
	context.room.defense.getEnemyStrength = () => 4;
	assert.equal(context.options().length, 1);
});

test('enemy data ignores a protected home', () => {
	const {operation} = setup({safeMode: 15_000});
	Memory.rooms.W1N3 = {enemies: enemies(30, 0, 1)};
	const {damage, heal, parts} = operation.getTotalEnemyData();
	assert.deepEqual({damage, heal, parts}, {damage: 30, heal: 0, parts: {attack: 1}});
});

test('haulers are recorded, claimers are not', () => {
	const {role, room} = setup({safeMode: 15_000});
	role.onSpawn(room, {unitType: 'hauler'}, [], 'hauler');
	role.onSpawn(room, {unitType: 'claimer', targetPos: {roomName: 'W1N3'}}, [], 'claimer');
	assert.deepEqual(room.memory.remoteSafeModeSpawns, {hauler: 1000});
});

for (const [title, overrides, carryParts, isShort] of [
	['RCL 3 without storage', {}, 4, true],
	['RCL 2', {controller: {level: 2}}, 4, false],
	['RCL 3 with a storage', {storage: {}}, 4, false],
	['RCL 3 with half of the carry parts', {}, 5, false],
]) {
	test(`hauler isShort is ${isShort} at ${title}`, () => {
		const {role, room} = setup();
		Object.assign(room, overrides);
		role.getMaximumCarryParts = () => 10;
		Game.creepsByRole['hauler.relay'] = [{memory: {sourceRoom: 'W1N1'}, ticksToLive: 1000, getActiveBodyparts: () => carryParts}];
		const options = [];
		role.addHaulerSpawnOptions(room, options, 10);
		assert.equal(options[0].isShort, isShort);
	});
}

const summary = options => options.map(({unitType, priority}) => ({unitType, priority}));

test('a source with a container and no harvester gets a harvester before haulers', () => {
	const {options} = setup({safeMode: 15_000});
	assert.deepEqual(summary(options()), [{unitType: 'harvester', priority: 3}]);
});

test('haulers come first while a harvester is alive', () => {
	const {options} = setup({safeMode: 15_000});
	Game.creepsByRole['harvester.remote'] = {a: {memory: {source: 'W1N3'}, ticksToLive: 1500, getActiveBodyparts: () => 6}};
	assert.deepEqual(summary(options()), [{unitType: 'hauler', priority: 3}]);
});

test('a source without container and harvester keeps low priority', () => {
	const {options} = setup({safeMode: 15_000, container: false});
	assert.deepEqual(summary(options()), [{unitType: 'harvester', priority: 1}]);
});

test('a foreign reservation blocks the harvester but not haulers', () => {
	const {options} = setup({safeMode: 15_000});
	Memory.reservation = {username: 'them', ticksToEnd: 1000};
	assert.deepEqual(summary(options()), [{unitType: 'hauler', priority: 3}]);
});
