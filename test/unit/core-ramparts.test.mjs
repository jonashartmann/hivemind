import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const constants = ['STRUCTURE_SPAWN', 'STRUCTURE_TOWER', 'STRUCTURE_STORAGE', 'STRUCTURE_RAMPART', 'STRUCTURE_WALL', 'STRUCTURE_ROAD', 'STRUCTURE_CONTAINER', 'ATTACK', 'RANGED_ATTACK', 'HEAL', 'CLAIM', 'RESOURCE_ENERGY', 'FIND_MY_CONSTRUCTION_SITES', 'WORK', 'CREEP_LIFE_TIME'];
Object.assign(globalThis, Object.fromEntries(constants.map(name => [name, name])), {
	Structure: class {},
	CONSTRUCTION_COST: {STRUCTURE_SPAWN: 15_000, STRUCTURE_TOWER: 5000, STRUCTURE_STORAGE: 30_000, STRUCTURE_RAMPART: 1, STRUCTURE_WALL: 1},
	CONTROLLER_DOWNGRADE: {3: 20_000, 4: 40_000},
	Game: {time: 1000, myRooms: [], cpu: {bucket: 10_000}},
	ATTACK_POWER: 30,
	RANGED_ATTACK_POWER: 10,
	HEAL_POWER: 12,
	DISMANTLE_POWER: 50,
	_: {
		groupBy: () => ({}),
		filter: (list, predicate) => Object.values(list ?? {}).filter(predicate ?? Boolean),
		map: (list, iteratee) => Object.values(list ?? {}).map(iteratee),
		size: list => Object.keys(list ?? {}).length,
		each: (list, iteratee) => Object.values(list ?? {}).forEach(iteratee),
	},
});

const stubs = {
	hivemind: {default: {log: () => ({info() {}}), hasIntervalPassed: () => false, settings:{get: name => (name === 'maxWallHealth' ? {3: 100_000, 4: 300_000} : 0)}}},
	'utils/cache': {default: {inHeap: (key, ttl, callback) => callback(), inObject: (object, key, ttl, callback) => callback()}},
	'utils/container': {default: {get: () => ({isFunnelingElsewhere: () => false})}},
	'role/role': {default: class {}},
	'role/transporter': {default: class {}},
	'spawn-role/spawn-role': {default: class {
		cacheEmptySpawnOptionsFor(room, ttl, callback) {
			return callback();
		}
	}},
	'dispatcher/resource-destination/structure': {default: class {
		cacheEmptyTaskListFor(key, ttl, callback) {
			return callback();
		}
	}},
};

function load(path, name = 'default') {
	const source = readFileSync(new URL(`../../src/${path}.ts`, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {}, module, module.exports);
	return name ? module.exports[name] : module.exports;
}

stubs['utils/upgrade-budget'] = load('utils/upgrade-budget', null);
const RoomDefense = load('room-defense');
const BuilderRole = load('role/builder');
const RoomManager = load('room/room-manager');
const UpgraderSpawnRole = load('spawn-role/upgrader');
const BuilderSpawnRole = load('spawn-role/builder');
const TowerDestination = load('dispatcher/resource-destination/tower');
const utilities = load('utilities');

const pos = x => ({x, isEqualTo(other) {
	return this.x === other.x;
}, getRangeTo() {
	return 1;
}});

// Spawn at x = 1, tower at 2, storage at 3, the planned outer line at 10.
function makeRoom({exposed = true, level = 4, coreHits, outerHits = 500_000, towerEnergy = 1000} = {}) {
	const room = {name: 'W1N1', memory: {}, controller: {level, safeModeCooldown: exposed ? 100 : undefined, ticksToDowngrade: 40_000}};
	const structure = (structureType, x, extra) => ({id: `${structureType}${x}`, structureType, pos: pos(x), room, hits: 3000, hitsMax: 3000, needsDismantling: () => false, ...extra});
	const rampart = (x, hits) => structure('STRUCTURE_RAMPART', x, {hits, hitsMax: 3_000_000});

	const spawn = structure('STRUCTURE_SPAWN', 1);
	const tower = structure('STRUCTURE_TOWER', 2, {store: {RESOURCE_ENERGY: towerEnergy * 0.9, getCapacity: () => towerEnergy}});
	const storage = structure('STRUCTURE_STORAGE', 3);
	const core = coreHits === undefined ? [] : [1, 2, 3].map(x => rampart(x, coreHits));
	const outer = rampart(10, outerHits);
	const stray = rampart(20, 5000);
	const ramparts = [...core, outer, stray];
	const all = [spawn, tower, storage, ...ramparts];

	Object.assign(room, {
		structures: all,
		structuresByType: {STRUCTURE_RAMPART: ramparts},
		myStructuresByType: {STRUCTURE_SPAWN: [spawn], STRUCTURE_TOWER: [tower], STRUCTURE_STORAGE: [storage], STRUCTURE_RAMPART: ramparts},
		storage,
		roomPlanner: {
			isPlannedLocation: (position, type) => type === 'rampart' && position.x === 10,
			getLocations: type => (type === 'rampart' ? [outer.pos] : []),
			hasRoomPlan: () => true,
		},
		creepsByRole: {},
		find: () => [],
		isEvacuating: () => false,
		needsReclaiming: () => false,
		isStripmine: () => false,
		getEffectiveAvailableEnergy: () => 60_000,
		getCreepsWithOrder: () => [],
		getRemoteHarvestSourcePositions: () => [],
	});
	room.defense = Object.create(RoomDefense.prototype);
	room.defense.room = room;
	room.defense.getEnemyStrength = () => 0;

	return {room, core, outer, stray};
}

function rampartSites(options) {
	const {room} = makeRoom(options);
	const sites = [];
	const manager = Object.create(RoomManager.prototype);
	Object.assign(manager, {room, roomPlanner: room.roomPlanner});
	manager.buildPlannedStructures = () => true;
	manager.tryBuild = position => sites.push(position.x);
	manager.manageRamparts();
	return sites;
}

test('core rampart sites only while exposed at RCL 4+', () => {
	assert.deepEqual(rampartSites({}), [1, 2, 3]);
	assert.deepEqual(rampartSites({exposed: false}), []);
	assert.deepEqual(rampartSites({level: 3}), []);
});

test('a fully built room still gets core rampart sites', () => {
	const sites = setup => {
		const {room} = makeRoom(setup);
		room.roomPlanner.isPlanningFinished = () => true;
		const placed = [];
		const manager = Object.create(RoomManager.prototype);
		Object.assign(manager, {room, roomPlanner: room.roomPlanner, memory: {}, featureFlags: {isSet: () => true, getNumeric: () => room.controller.level}});
		manager.tryBuild = position => placed.push(position.x);
		manager.runLogic();
		return placed;
	};

	assert.deepEqual(sites({}), [1, 2, 3]);
	assert.deepEqual(sites({exposed: false}), []);
});

test('core ramparts are never dismantled and stay repair targets', () => {
	for (const exposed of [true, false]) {
		const {room, core, stray} = makeRoom({exposed, coreHits: 1000});
		const manager = Object.create(RoomManager.prototype);
		Object.assign(manager, {room, roomPlanner: room.roomPlanner, memory: {}});
		stubs.hivemind.default.settings.get = name => (name === 'maxWallHealth' ? {4: 300_000} : name === 'dismantleUnwantedRamparts');
		manager.dismantleUnwantedDefenses();
		assert.deepEqual(Object.keys(manager.memory.dismantle), [stray.id]);

		globalThis.Game.getObjectById = id => room.structures.find(s => s.id === id);
		const targets = new BuilderRole().getAvailableRepairTargets({room});
		assert.ok(core.every(rampart => targets.includes(rampart)));
		assert.ok(!targets.includes(stray));
	}
});

test('only buildable structures are repair targets', () => {
	const {room} = makeRoom();
	const damaged = structureType => ({id: structureType, structureType, pos: pos(30), hits: 1000, hitsMax: 3000, needsDismantling: () => false});
	const spawn = damaged('STRUCTURE_SPAWN');
	room.structures = [damaged('terminalNode'), spawn];
	globalThis.Game.getObjectById = id => room.structures.find(s => s.id === id);

	assert.deepEqual(new BuilderRole().getAvailableRepairTargets({room}), [spawn]);
});

test('weak core ramparts are repaired before the outer line above 10k', () => {
	const options = setup => {
		const {room, core, outer} = makeRoom(setup);
		const role = new BuilderRole();
		return [core[0], outer].map(target => {
			const option = {priority: 3, weight: 0};
			role.modifyRepairDefensesOption({room}, option, target);
			return option;
		});
	};

	// Also just below the target, where walls normally count as done.
	for (const coreHits of [1000, 1_900_000]) {
		const [core, outer] = options({coreHits, outerHits: 11_000});
		assert.ok(core.priority > outer.priority);
		assert.equal(core.maxHealth, 2_000_000);
	}

	const [core, outer] = options({coreHits: 100_000, outerHits: 9000});
	assert.ok(outer.priority >= core.priority && outer.weight > core.weight);
	// Normal wall strength when not exposed.
	assert.equal(options({exposed: false, coreHits: 1000})[0].maxHealth, 300_000);
});

test('no upgraders while a core rampart is weak', () => {
	const role = new UpgraderSpawnRole();
	const amount = setup => role.getUpgraderAmount(makeRoom(setup).room);
	const usual = amount({exposed: false});
	assert.ok(usual > 0);
	assert.equal(amount({}), 0);
	assert.equal(amount({coreHits: 1_999_999}), 0);
	assert.equal(amount({coreHits: 2_000_000}), usual);

	const {room} = makeRoom({});
	room.controller.ticksToDowngrade = 100;
	assert.equal(role.getUpgraderAmount(room), 1);
});

test('builders are still spawned for weak core ramparts', () => {
	const parts = setup => {
		const {room} = makeRoom(setup);
		room.memory.noBuilderNeeded = 999;
		return new BuilderSpawnRole().getNeededWorkParts(room);
	};

	assert.ok(parts({}) > 0);
	assert.equal(parts({coreHits: 2_000_000}), 0);
	assert.equal(parts({exposed: false}), 0);
});

test('without storage, builders above the base number spawn after haulers', () => {
	const option = ({workParts = 10, sites = [], level = 3, storage = false, terminal = false} = {}) => {
		const {room} = makeRoom({level});
		if (!storage) delete room.storage;
		room.terminal = terminal;
		room.find = () => sites.map(structureType => ({structureType}));
		room.creepsByRole.builder = {a: {getActiveBodyparts: () => workParts}};
		room.getEffectiveAvailableEnergy = () => 500_000;
		const role = new BuilderSpawnRole();
		role.getLowestRampartValue = () => 3_000_000;
		return role.getSpawnOptions(room)[0];
	};

	const hauler = {priority: 3, weight: 0};
	const winner = setup => (utilities.getBestOption([hauler, option(setup)]) === hauler ? 'hauler' : 'builder');

	for (const sites of [[], ['extension'], ['STRUCTURE_ROAD']]) {
		assert.equal(winner({sites}), 'hauler');
		assert.equal(winner({sites, workParts: 0}), 'builder');
		assert.equal(winner({sites, workParts: 9}), 'builder');
	}

	assert.equal(winner({sites: ['STRUCTURE_SPAWN']}), 'builder');
	assert.equal(winner({sites: ['STRUCTURE_ROAD', 'STRUCTURE_TOWER']}), 'builder');

	// Weak core ramparts (RCL 4), then storage or terminal: as before.
	for (const setup of [{level: 4}, {storage: true}, {terminal: true}]) {
		assert.equal(option(setup).priority, 3);
		assert.equal(option({...setup, sites: ['STRUCTURE_ROAD']}).priority, 4);
	}
});

test('a tower at 90% is refilled only while exposed', () => {
	const tasks = exposed => {
		const destination = new TowerDestination();
		destination.room = makeRoom({exposed}).room;
		return destination.getTasks({});
	};

	assert.equal(tasks(true).length, 1);
	assert.equal(tasks(false).length, 0);
});

test('a missing core rampart leaves the wall intact', () => {
	assert.equal(makeRoom({}).room.defense.isWallIntact(), true);
});
