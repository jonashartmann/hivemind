import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const values = list => Object.values(list ?? {});
Object.assign(globalThis, {
	RESOURCE_ENERGY: 'energy',
	OK: 0,
	ERR_NOT_ENOUGH_RESOURCES: -6,
	CARRY: 'carry',
	MOVE: 'move',
	ATTACK: 'attack',
	RANGED_ATTACK: 'ranged_attack',
	CLAIM: 'claim',
	EVENT_ATTACK: 1,
	EVENT_BUILD: 4,
	EVENT_REPAIR: 7,
	EVENT_UPGRADE_CONTROLLER: 9,
	TOP: 1,
	TOP_RIGHT: 2,
	RIGHT: 3,
	BOTTOM_RIGHT: 4,
	BOTTOM: 5,
	BOTTOM_LEFT: 6,
	LEFT: 7,
	TOP_LEFT: 8,
	BODYPART_COST: {carry: 50, move: 50, attack: 80},
	CREEP_LIFE_TIME: 1500,
	FIND_MY_CREEPS: 'myCreeps',
	STRUCTURE_SPAWN: 'spawn',
	STRUCTURE_EXTENSION: 'extension',
	STRUCTURE_TOWER: 'tower',
	STRUCTURE_POWER_SPAWN: 'powerSpawn',
	_: {
		filter: (list, predicate) => values(list).filter(predicate),
		sample: list => list[0],
		size: list => values(list).length,
		reduce: (list, iteratee, initial) => values(list).reduce((total, item) => iteratee(total, item), initial),
		sum: (list, iteratee = item => item) => values(list).reduce((total, item) => total + iteratee(item), 0),
		union: (a, b) => [...new Set([...a, ...b])],
	},
});

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

let delivered = 0;
const stubs = {
	hivemind: {default: {segmentMemory: {isReady: () => true}}},
	'utils/store': {getResourcesIn: store => Object.keys(store.resources)},
	'utils/container': {default: {get: () => ({needsToFlee: () => false})}},
	'utils/spawn-energy-reserve': {needsSpawnEnergyReserve: () => false},
	'utils/export-stats': {
		addDeliveredEnergy(amount) {
			delivered += amount;
		},
	},
};
stubs['role/role'] = load('../../src/role/role.ts', stubs);
stubs['spawn-role/spawn-role'] = load('../../src/spawn-role/spawn-role.ts', stubs);
const {default: RelayHaulerRole} = load('../../src/role/hauler.relay.ts', stubs);
const {default: RemoteMiningSpawnRole} = load('../../src/spawn-role/remote-mining.ts', stubs);
const {default: DismantlerSpawnRole} = load('../../src/spawn-role/dismantler.ts', stubs);

const recorder = () => ({
	gain: 0,
	cost: 0,
	addResourceGain(amount) {
		this.gain += amount;
	},
	addResourceCost(amount) {
		this.cost += amount;
	},
	countDismantler() {},
});

// A full hauler in its home room. Intents take effect when the tick ends.
function hauler({withOperation = true, storage = true} = {}) {
	delivered = 0;
	const carried = {energy: 100};
	let pending = 0;
	const unload = amount => {
		pending = amount;
		return OK;
	};

	const room = {
		name: 'W1N1',
		storage: storage ? {} : undefined,
		myStructuresByType: {},
		getStorageLocation: () => ({}),
		getBestStorageTarget: () => null,
		destinationDispatcher: {getTask: () => null},
		isMine: () => true,
	};
	const source = recorder();
	const next = recorder();
	const operations = {'mine:W1N2': withOperation ? source : undefined, 'mine:W1N3': next};
	const creep = {
		memory: {sourceRoom: 'W1N1', delivering: true, operation: 'mine:W1N2'},
		heapMemory: {},
		body: [{type: CARRY}, {type: MOVE}],
		room,
		store: {
			get resources() {
				return carried.energy > 0 ? carried : {};
			},
			getUsedCapacity: () => carried.energy,
			getCapacity: () => 100,
		},
		pos: {roomName: 'W1N1', getRangeTo: () => 1, findInRange: () => []},
		get operation() {
			return operations[this.memory.operation];
		},
		transfer: (target, resourceType) => unload(Math.min(carried.energy, target.free ?? carried.energy)),
		drop: () => unload(carried.energy),
		whenInRange: (range, target, callback) => callback(),
		isInRoom: () => true,
		say() {},
		hasCachedPath: () => false,
	};
	globalThis.Game = {time: 1000, rooms: {W1N1: room}, getObjectById: () => null};

	const role = new RelayHaulerRole();
	role.pickupNearbyResources = () => false;
	role.performPickup = () => {};
	role.startPickup = () => {
		delete creep.memory.delivering;
		creep.memory.operation = 'mine:W1N3';
	};
	const tick = () => {
		role.run(creep);
		carried.energy -= pending;
		pending = 0;
		Game.time++;
	};

	return {creep, room, role, carried, source, next, tick};
}

const methods = {
	'into storage': ({room}) => {
		room.getBestStorageTarget = () => ({id: 'storage', pos: {}, store: {getFreeCapacity: () => 1000}});
	},
	'into an extension': ({room}) => {
		room.storage = undefined;
		room.myStructuresByType.extension = [{free: 100, pos: {}, store: {getFreeCapacity: () => 100}}];
	},
	'into a creep': ({creep}) => {
		creep.pos.findInRange = () => [{memory: {role: 'builder'}}];
	},
	'through the dispatcher': context => {
		context.room.storage = undefined;
		context.room.destinationDispatcher = {
			getTask: () => ({}),
			validateTask: () => true,
			executeTask: () => context.creep.transfer({}, RESOURCE_ENERGY),
		};
	},
	'by dropping': () => {},
};

for (const [title, arrange] of Object.entries(methods)) {
	test(`unloading ${title} counts once, for the room the energy came from`, () => {
		const context = hauler();
		arrange(context);
		context.tick();
		context.tick();
		context.tick();
		assert.equal(context.carried.energy, 0);
		assert.equal(context.source.gain, 100);
		assert.equal(context.next.gain, 0);
		assert.equal(delivered, 100);
	});
}

test('picking up energy counts nothing', () => {
	const {carried, creep, source, tick} = hauler();
	delete creep.memory.delivering;
	creep.memory.source = 'x';
	carried.energy = 0;
	tick();
	carried.energy = 50;
	tick();
	assert.equal(source.gain, 0);
	assert.equal(delivered, 0);
});

test('without an operation only the total goes up', () => {
	const {tick, next} = hauler({withOperation: false});
	tick();
	tick();
	assert.equal(next.gain, 0);
	assert.equal(delivered, 100);
});

test('a hauler that runs for 100 ticks is charged 100/1500 of its body cost', () => {
	const {role, creep, source, carried} = hauler();
	role.performDeliver = () => {};
	carried.energy = 50;
	for (let i = 0; i < 100; i++) role.run(creep);
	assert.ok(Math.abs(source.cost - (100 * 100 / 1500)) < 1e-9);
});

test('SK killers and dismantlers of a mining operation are charged on spawn', () => {
	const operation = recorder();
	globalThis.Game = {operations: {'mine:W1N2': operation}, operationsByType: {mining: {'mine:W1N2': operation}}};
	const room = {memory: {}, defense: {getEnemyStrength: () => 0}};
	const body = ['attack', 'move'];

	new RemoteMiningSpawnRole().onSpawn(room, {unitType: 'skKiller', targetRoom: 'W1N2'}, body, 'a');
	assert.equal(operation.cost, 130);
	new DismantlerSpawnRole().onSpawn(room, {operation: 'mine:W1N2'}, body);
	assert.equal(operation.cost, 260);
	new DismantlerSpawnRole().onSpawn(room, {targetRoom: 'W1N2'}, body);
	new RemoteMiningSpawnRole().onSpawn(room, {unitType: 'hauler'}, body, 'b');
	assert.equal(operation.cost, 260);
});

function exporter() {
	const source = {id: 'source', energy: 3000};
	const room = {
		name: 'W1N1',
		controller: {my: true},
		enemyCreeps: {},
		myStructuresByType: {},
		sources: [source],
		events: [],
		getEventLog() {
			return this.events;
		},
	};
	const operation = (stats, age) => ({getStat: type => stats[type], getAge: () => age});
	globalThis.Memory = {hivemind: {process: {
		creeps: {parentId: 'root', cpu: 5, lastRun: 1000},
		'creeps_hauler.relay': {parentId: 'creeps', cpu: 1.234_56, lastRun: 990},
		creeps_scout: {parentId: 'creeps', cpu: 2, lastRun: 989},
	}}};
	globalThis.Game = {
		time: 1000,
		cpu: {getUsed: () => 7, limit: 20, bucket: 10_000},
		gcl: {},
		market: {},
		creeps: {},
		rooms: {W1N1: room},
		operationsByType: {
			mining: {'mine:W1N2': operation({cpu: 0.123_45, energy: -2}, 80)},
			room: {'room:W1N1': operation({cpu: 3}, 80)},
		},
	};
	const module = load('../../src/utils/export-stats.ts', {
		'utils/cache': {default: {}},
		'utils/container': {default: {get: () => ({getSpawnWaitTicks: () => 0})}},
		'utils/creep-cpu': {getTopCreepCpu: () => null},
		'utils/creep-progress': {getStuckCreeps: () => ({})},
	});
	const run = () => {
		module.default();
		return Memory.stats;
	};

	return {module, room, source, run};
}

test('creepCpu contains roles only, and 0 for roles that stopped running', () => {
	const stats = exporter().run();
	assert.deepEqual(stats.creepCpu, {'hauler.relay': 1.235, scout: 0});
	assert.deepEqual(stats.remotes, {W1N2: {cpu: 0.123, energy: -2, age: 80}});
	assert.equal(stats.rooms.W1N1.cpu, 3);
});

test('remoteMining is missing without the strategy memory', () => {
	const {run} = exporter();
	assert.equal('remoteMining' in run(), false);
	Memory.strategy = {remoteHarvesting: {currentCount: 6, rooms: ['W1N2', 'W1N3'], available: 4}};
	assert.deepEqual(run().remoteMining, {target: 6, active: 2, available: 4});
});

test('energyHarvested goes up when a source goes down', () => {
	const {source, run} = exporter();
	source.energy = 2000;
	assert.equal(run().totals.energyHarvested, 0);
	source.energy = 1990;
	assert.equal(run().totals.energyHarvested, 10);
	source.energy = 3000;
	assert.equal(run().totals.energyHarvested, 10);
});

test('totals continue from the previous stats', () => {
	const {module, run} = exporter();
	module.addDeliveredEnergy(50);
	assert.deepEqual(run().totals, {cpu: 7, energyHarvested: 0, energyDelivered: 50});
	assert.deepEqual(run().totals, {cpu: 14, energyHarvested: 0, energyDelivered: 50});
});

const nothingSpent = {build: 0, repair: 0, upgrade: 0, spawn: 0};

test('energy spent is counted per room and continues from the previous stats', () => {
	const {room, run} = exporter();
	Game.rooms.W2N2 = {...room, name: 'W2N2', events: []};
	assert.deepEqual(run().rooms.W1N1.energySpent, nothingSpent);

	room.events = [
		// The engine sets no energySpent for building.
		{event: EVENT_BUILD, data: {amount: 5}},
		{event: EVENT_REPAIR, data: {amount: 1000, energySpent: 10}},
		{event: EVENT_UPGRADE_CONTROLLER, data: {amount: 3, energySpent: 2}},
		{event: EVENT_ATTACK, data: {damage: 30}},
	];
	run();
	assert.deepEqual(run().rooms.W1N1.energySpent, {build: 10, repair: 20, upgrade: 4, spawn: 0});
	assert.deepEqual(Memory.stats.rooms.W2N2.energySpent, nothingSpent);
});

test('terminalEnergy is 0 without a terminal', () => {
	const {room, run} = exporter();
	assert.equal(run().rooms.W1N1.terminalEnergy, 0);
	room.terminal = {store: {energy: 7000}};
	assert.equal(run().rooms.W1N1.terminalEnergy, 7000);
});

test('spawned creeps add their body cost once, failed spawns nothing', () => {
	const {module, run} = exporter();
	const {default: SpawnManager} = load('../../src/spawn-manager.ts', {
		'utils/export-stats': module,
		hivemind: {default: {log: () => ({error() {}})}},
	});
	const manager = new SpawnManager();
	manager.roles = {mule: {getCreepBody: () => [CARRY, MOVE], getCreepMemory: () => ({}), getCreepBoosts: () => null, onSpawn() {}}};
	Memory.creepCounter = {mule: 1};
	const room = {name: 'W1N1', energyAvailable: 300, energyCapacityAvailable: 300, creepsByRole: {}, getEnergyStructures: () => []};
	let result = OK;
	const spawn = {getSpawnDirections: () => [], spawnCreep: (body, name, {dryRun} = {}) => dryRun ? OK : result};

	manager.trySpawnCreep(room, spawn, {role: 'mule'});
	manager.spawnRevoveryCreep(room, spawn);
	assert.equal(run().rooms.W1N1.energySpent.spawn, 400);

	result = -6;
	manager.trySpawnCreep(room, spawn, {role: 'mule'});
	manager.spawnRevoveryCreep(room, spawn);
	assert.equal(run().rooms.W1N1.energySpent.spawn, 400);
});
