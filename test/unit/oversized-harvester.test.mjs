import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const values = collection => Object.values(collection ?? {});

Object.assign(globalThis, {
	MOVE: 'move',
	WORK: 'work',
	CARRY: 'carry',
	TOUGH: 'tough',
	ATTACK: 'attack',
	RANGED_ATTACK: 'ranged_attack',
	HEAL: 'heal',
	MAX_CREEP_SIZE: 50,
	CREEP_SPAWN_TIME: 3,
	ENERGY_REGEN_TIME: 300,
	PWR_REGEN_SOURCE: 13,
	SPAWN_ENERGY_CAPACITY: 300,
	HARVEST_POWER: 2,
	BUILD_POWER: 5,
	CONTAINER_HITS: 250_000,
	CONTROLLER_RESERVE_MAX: 5000,
	STRUCTURE_SPAWN: 'spawn',
	STRUCTURE_KEEPER_LAIR: 'keeperLair',
	BODYPART_COST: {work: 100, carry: 50, move: 50},
	_: {
		each: (list, callback) => Object.entries(list ?? {}).forEach(([key, value]) => callback(value, key)),
		// The body builder needs the key, to leave MOVE out of its weights.
		filter: (list, predicate) => Object.entries(list ?? {}).filter(([key, value]) => predicate(value, key)).map(([, value]) => value),
		some: (list, predicate) => values(list).some(predicate),
		map: (list, iteratee) => values(list).map(iteratee),
		min: list => Math.min(...values(list)),
		sum: (list, iteratee = value => value) => values(list).reduce((sum, value) => sum + iteratee(value), 0),
		keys: object => Object.keys(object),
		size: list => Object.keys(list ?? {}).length,
	},
});

function load(path, stubs = {}) {
	const source = readFileSync(new URL(`../../src/${path}.ts`, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', 'global', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports, globalThis);
	return module.exports;
}

let averages = {};
const RemoteMiningOperation = class {};
const stubs = {
	'utils/stats': {default: {getStat: key => averages[key] ?? null}},
	'creep/body-builder': load('creep/body-builder'),
	'spawn-role/spawn-role': load('spawn-role/spawn-role'),
	'utils/cost-matrix': {getDangerMatrix: () => ({get: () => 0})},
	'utils/map': {handleMapArea: (x, y, callback) => callback(x, y)},
	'utils/serialization': {encodePosition: position => position.roomName},
	'utils/account': {getUsername: () => 'me'},
	'utils/container': {default: {get() {}}},
	'room-intel': {getRoomIntel: () => ({
		isSourceKeeperRoom: () => false,
		getReservationStatus: () => null,
		getSourcePositions: () => [],
	})},
	'operation/remote-mining': {default: RemoteMiningOperation},
};
stubs['utils/cpu-budget'] = load('utils/cpu-budget', stubs);
const cpuBudget = stubs['utils/cpu-budget'].default;
const HarvesterSpawnRole = load('spawn-role/harvester', stubs).default;
const RemoteMiningSpawnRole = load('spawn-role/remote-mining', stubs).default;
const RemoteHarvesterRole = load('role/harvester.remote', stubs).default;

const cpuShort = {bucket: 5000, cpu_total: 15};
const cpuFree = {bucket: 10_000, cpu_total: 15};
const workParts = body => body.filter(part => part === WORK).length;

// A bot with CPU limit 20 and one remote mining room that uses 2 CPU.
function setup(averageStats) {
	averages = averageStats;
	globalThis.Memory = {};
	const mining = {'mine:W1N2': {getStat: () => 2, getAge: () => 5000}};
	globalThis.Game = {time: 5000, cpu: {limit: 20}, spawns: {}, creepsByRole: {}, operationsByType: {mining}};
}

test('CPU is short with a low bucket, or when one more remote room does not fit', () => {
	for (const [averageStats, expected] of [
		[{bucket: 8000, cpu_total: 5}, true],
		[{bucket: 10_000, cpu_total: 16.5}, true],
		[{bucket: 10_000, cpu_total: 16}, false],
		[{bucket: 8001, cpu_total: 5}, false],
		[{bucket: 5000}, false],
		[{cpu_total: 20}, false],
		[{}, false],
	]) {
		setup(averageStats);
		assert.equal(cpuBudget.isCpuShort(), expected, JSON.stringify(averageStats));
	}

	// A room added just now counts twice.
	setup({bucket: 10_000, cpu_total: 15});
	Memory.strategy = {remoteHarvesting: {lastIncrease: 4000}};
	assert.equal(cpuBudget.isCpuShort(), true);
});

const capacities = {4: 1300, 5: 1800, 6: 2300, 7: 5600, 8: 12_900};

function makeRoom(level, stored) {
	const capacity = capacities[level];
	const room = {
		name: 'W1N1',
		controller: {level},
		storage: {},
		energyAvailable: capacity,
		energyCapacityAvailable: capacity,
		creepsByRole: {harvester: {}},
		myStructuresByType: {},
		isFullOnEnergy: () => false,
		getStoredEnergy: () => stored,
	};
	const source = {id: 'source', room, energyCapacity: 3000, pos: {getRangeTo: () => 10}, harvesters: []};
	room.sources = [source];
	Game.getObjectById = () => source;
	return room;
}

function localWorkParts(level, averageStats, stored = 100_000) {
	setup(averageStats);
	const role = new HarvesterSpawnRole();
	const room = makeRoom(level, stored);
	const [option] = role.getSpawnOptions(room);
	return workParts(role.getCreepBody(room, option));
}

function remoteWorkParts(level, averageStats, {stored = 100_000, established = true} = {}) {
	setup(averageStats);
	const room = makeRoom(level, stored);
	Object.assign(Game.operationsByType.mining['mine:W1N2'], {
		hasInvaderCore: () => false,
		getPaths: () => ({W1N2: {travelTime: 80}}),
		getContainer: () => null,
		hasContainer: () => established,
		getHarvesterSize: () => 5,
	});
	const role = new RemoteMiningSpawnRole();
	const options = [];
	role.addHarvesterSpawnOptions(room, options, {roomName: 'W1N2'});
	return workParts(role.getCreepBody(room, options[0]));
}

test('harvesters are twice as big while CPU is short and energy is stored', () => {
	for (const level of [5, 6, 7, 8]) {
		assert.equal(localWorkParts(level, cpuShort), 10);
		assert.equal(remoteWorkParts(level, cpuShort), 10);
		assert.equal(remoteWorkParts(level, cpuShort, {established: false}), 10);
	}

	// 1300 spawn energy pays for a bit less on a local source.
	assert.equal(localWorkParts(4, cpuShort), 9);
	assert.equal(remoteWorkParts(4, cpuShort), 10);
	assert.equal(remoteWorkParts(4, cpuShort, {established: false}), 8);
});

test('harvesters have the normal size with free CPU or little stored energy', () => {
	for (const level of [4, 5, 6, 7, 8]) {
		for (const [averageStats, stored] of [[cpuFree, 100_000], [cpuShort, capacities[level] - 1], [{}, 100_000]]) {
			assert.equal(localWorkParts(level, averageStats, stored), 5);
			assert.equal(remoteWorkParts(level, averageStats, {stored}), 6);
		}
	}
});

test('a forced harvester is not oversized', () => {
	// Enough to refill the spawns, but little enough to force a harvester.
	assert.equal(localWorkParts(5, cpuShort, 4000), 5);
});

// A harvester on its container, and a hauler that empties it every 100 ticks.
function mine(work, carry, ticks) {
	const role = Object.create(RemoteHarvesterRole.prototype);
	const source = {energy: 3000, energyCapacity: 3000, ticksToRegeneration: undefined};
	let stored = 0;
	const container = {pos: {}, store: {getFreeCapacity: () => 2000 - stored}};
	const operation = Object.assign(new RemoteMiningOperation(), {hasContainer: () => true, getContainer: () => container});
	let carried = 0;
	const creep = {
		operation,
		memory: {},
		getActiveBodyparts: () => work,
		store: {getFreeCapacity: () => carry - carried},
		pos: {getRangeTo: () => 0},
	};

	let collected = 0;
	let actions = 0;
	for (let time = 1; time <= ticks; time++) {
		if (source.energy > 0 && role.mayHarvest(creep, source)) {
			actions++;
			const amount = Math.min(work * HARVEST_POWER, source.energy);
			source.energy -= amount;
			source.ticksToRegeneration ??= 300;
			const kept = Math.min(amount, carry - carried);
			carried += kept;
			// What does not fit into the container is lost.
			stored = Math.min(2000, stored + amount - kept);
		}

		if (source.ticksToRegeneration !== undefined && --source.ticksToRegeneration === 0) {
			source.energy = source.energyCapacity;
			source.ticksToRegeneration = undefined;
		}

		if (time % 100 === 0) {
			const load = Math.min(stored, 1000);
			stored -= load;
			collected += load;
		}
	}

	return {collected, actions};
}

test('a harvester of twice the size collects the same energy with far fewer harvests', () => {
	for (const carry of [0, 50]) {
		const small = mine(5, carry, 6000);
		const big = mine(10, carry, 6000);
		assert.ok(big.collected >= 0.98 * small.collected, `${big.collected} of ${small.collected}`);
		assert.ok(big.actions <= 0.6 * small.actions, `${big.actions} of ${small.actions}`);
	}
});
