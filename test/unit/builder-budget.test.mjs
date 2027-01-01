import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const constants = ['WORK', 'CARRY', 'MOVE', 'TOUGH', 'ATTACK', 'RANGED_ATTACK', 'HEAL', 'CLAIM', 'RESOURCE_ENERGY', 'FIND_MY_CONSTRUCTION_SITES'];
// RESOURCE_ENERGY is set below, as builders read their store with it.
const structureTypes = {SPAWN: 'spawn', TOWER: 'tower', EXTENSION: 'extension', RAMPART: 'rampart', WALL: 'constructedWall', ROAD: 'road', CONTAINER: 'container', LAB: 'lab', NUKER: 'nuker', FACTORY: 'factory', STORAGE: 'storage', LINK: 'link', TERMINAL: 'terminal'};
const values = list => Object.values(list ?? {});
Object.assign(
	globalThis,
	Object.fromEntries(constants.map(name => [name, name.toLowerCase()])),
	Object.fromEntries(Object.entries(structureTypes).map(([name, type]) => [`STRUCTURE_${name}`, type])),
	{
		OK: 0,
		RESOURCE_ENERGY: 'energy',
		ATTACK_POWER: 30,
		RANGED_ATTACK_POWER: 10,
		HEAL_POWER: 12,
		DISMANTLE_POWER: 50,
		MAX_CREEP_SIZE: 50,
		CONTROLLER_MAX_UPGRADE_PER_TICK: 15,
		CONTROLLER_DOWNGRADE: {3: 20_000, 4: 40_000, 5: 80_000, 6: 120_000, 7: 150_000, 8: 200_000},
		BODYPART_COST: {work: 100, carry: 50, move: 50},
		CONSTRUCTION_COST: {rampart: 1},
		Game: {time: 1000, cpu: {bucket: 10_000}, creepsByRole: {}, operationsByType: {mining: {}}},
		Memory: {rooms: {}},
		_: {
			// The body builder needs the key.
			filter: (list, predicate = Boolean) => Object.entries(list ?? {}).filter(([key, value]) => predicate(value, key)).map(([, value]) => value),
			map: (list, iteratee) => values(list).map(iteratee),
			each: (list, iteratee) => values(list).forEach(iteratee),
			size: list => values(list).length,
			keys: object => Object.keys(object ?? {}),
			sum: (list, iteratee) => values(list).reduce((total, item) => total + (iteratee ? iteratee(item) : item), 0),
			min: (list, key) => values(list).reduce((best, item) => (best && best[key] <= item[key] ? best : item), null) ?? {},
			groupBy: () => ({}),
		},
	},
);

const settings = {maxWallHealth: {3: 20_000, 4: 100_000, 5: 500_000, 6: 2_000_000, 7: 3_000_000, 8: 20_000_000}, minWallIntegrity: 1_000_000, minEnergyToUpgradeAtRCL8: 100_000};
const stubs = {
	hivemind: {default: {log: () => ({info() {}}), settings: {get: name => settings[name]}}},
	'utils/cache': {default: {inHeap: (key, ttl, callback) => callback(), inObject: (object, key, ttl, callback) => callback()}},
	'utils/container': {default: {get: () => ({isFunnelingElsewhere: () => false, isFunnelingTo: () => false})}},
	'utils/serialization': {encodePosition: position => position.roomName},
	'utils/throttle': {throttle: () => false},
	'utils/avoided-targets': {isAvoided: () => false},
	'excess-energy-balancer': {default: {maySpendEnergyOnGpl: () => true}},
	'role/role': {default: class {}},
	'role/transporter': {default: class {
		performGetEnergy(creep) {
			const amount = Math.min(creep.store.getCapacity() - creep.store.energy, creep.room.stored);
			creep.room.stored -= amount;
			creep.store.energy += amount;
		}
	}},
	'spawn-role/spawn-role': {default: class {
		cacheEmptySpawnOptionsFor(room, ttl, callback) {
			return callback();
		}

		getEnergyLimit(option, defaultLimit) {
			return defaultLimit;
		}
	}},
};

function load(path) {
	const source = readFileSync(new URL(`../../src/${path}.ts`, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {}, module, module.exports);
	return module.exports;
}

stubs.utilities = {default: load('utilities').default};
stubs['room-defense'] = load('room-defense');
stubs['utils/upgrade-budget'] = load('utils/upgrade-budget');
stubs['creep/body-builder'] = load('creep/body-builder');
const {sampleUpgradeSurplus, usesUpgradeBudget, mayUpgrade} = stubs['utils/upgrade-budget'];
const RoomDefense = stubs['room-defense'].default;
const BuilderSpawnRole = load('spawn-role/builder').default;
const UpgraderSpawnRole = load('spawn-role/upgrader').default;
const BuilderRole = load('role/builder').default;

const LEVELS = [4, 5, 6, 7, 8];
const RESERVES = {4: 20_000, 5: 20_000, 6: 35_000, 7: 75_000, 8: 100_000};
const TARGETS = settings.maxWallHealth;
// Stored energy from which surplus work is allowed.
const SURPLUS_LEVELS = {4: 12_500, 5: 12_500, 6: 20_000, 7: 40_000, 8: 52_500};

const creep = workParts => ({getActiveBodyparts: () => workParts});

// 60 planned ramparts make a base number of 16.
function makeRoom({level = 5, stored = RESERVES[level], surplus = 30, lowest = TARGETS[level], sites = [], terminal = true, storage = true, evacuating = false, enemies = 0, cooldown = false, player = false, builders = []} = {}) {
	Memory.rooms = player ? {W1N1: {enemies: {player: true, expires: 1e9}}} : {};
	const planned = Array.from({length: 60}, (value, i) => i);
	const room = {
		name: 'W1N1',
		memory: {controllerContainer: 'container', upgradeBudget: {surplus}},
		controller: {level, safeModeCooldown: cooldown ? 100 : undefined, ticksToDowngrade: CONTROLLER_DOWNGRADE[level], progress: 0, progressTotal: 1e6},
		storage: storage ? {} : undefined,
		terminal: terminal ? {} : undefined,
		myStructuresByType: {rampart: [{pos: {}, hits: lowest}]},
		roomPlanner: {
			hasRoomPlan: () => true,
			getLocations: type => (type === 'rampart' ? planned : []),
			isPlannedLocation: (position, type) => type === 'rampart',
		},
		creepsByRole: {builder: builders.map(parts => creep(parts))},
		energyCapacityAvailable: 5000,
		energyAvailable: 5000,
		find: () => sites.map(structureType => ({structureType})),
		isEvacuating: () => evacuating,
		isStripmine: () => false,
		getEffectiveAvailableEnergy: () => stored,
		getRemoteHarvestSourcePositions: () => [],
	};
	room.defense = Object.create(RoomDefense.prototype);
	room.defense.room = room;
	room.defense.getEnemyStrength = () => enemies;
	room.defense.needsCoreRamparts = () => false;
	room.defense.isAnyRoomSafeModed = () => false;

	return room;
}

const spawnRole = new BuilderSpawnRole();
const wanted = setup => spawnRole.getNeededWorkParts(makeRoom(setup));
const options = setup => spawnRole.getSpawnOptions(makeRoom(setup));

test('no builders without need, plan or energy', () => {
	for (const level of LEVELS) {
		const room = makeRoom({level});
		room.memory.noBuilderNeeded = Game.time - 1;
		assert.equal(spawnRole.getNeededWorkParts(room), 0);

		const unplanned = makeRoom({level});
		unplanned.roomPlanner.hasRoomPlan = () => false;
		assert.equal(spawnRole.getNeededWorkParts(unplanned), 0);

		for (const threat of [{}, {player: true}]) {
			assert.equal(wanted({level, stored: 2500, ...threat}), 0);
			assert.ok(wanted({level, stored: 2501, ...threat}) > 0);
		}
	}
});

test('with a threat, builders follow the stored energy', () => {
	for (const level of LEVELS) {
		for (const threat of [{player: true}, {cooldown: true}, {enemies: 2}]) {
			const parts = (stored, extra) => wanted({level, stored, lowest: 5000, sites: ['lab'], ...threat, ...extra});
			assert.equal(parts(9999), 1);
			assert.equal(parts(10_000), 16.5);
			assert.equal(parts(10_001), 40.5);
			assert.equal(parts(200_001), 60.5);
			assert.equal(parts(400_001), 80.5);
			assert.equal(parts(400_001, {lowest: 100_000_000}), 32.5);
		}
	}
});

test('without a threat, useful work gets the base number or the surplus', () => {
	for (const level of LEVELS) {
		for (const work of [{sites: ['extension']}, {lowest: 50_000}]) {
			const sites = work.sites ? 0.5 : 0;
			const parts = (stored, surplus) => wanted({level, stored, surplus, ...work});
			assert.equal(parts(9999, 30), 5);
			assert.equal(parts(10_000, 0), 16 + sites);
			assert.equal(parts(RESERVES[level], 40), work.sites ? 16.5 : 20);
			assert.equal(parts(RESERVES[level], 200), work.sites ? 16.5 : 40);
		}
	}
});

test('without a threat, surplus work gets the surplus number', () => {
	for (const level of LEVELS) {
		// At RCL 4 every rampart that needs work is useful.
		for (const work of [{sites: ['lab']}, ...(level > 4 ? [{lowest: TARGETS[level] * 0.8}] : [])]) {
			const parts = (stored, surplus = 30) => wanted({level, stored, surplus, ...work});
			assert.equal(parts(SURPLUS_LEVELS[level] - 1), 5);
			assert.equal(parts(SURPLUS_LEVELS[level], 0), 5);
			assert.ok(parts(SURPLUS_LEVELS[level]) > 5);
			assert.equal(parts(RESERVES[level]), 15);
			assert.equal(parts(RESERVES[level] + 5000), 15.5);
			assert.equal(parts(RESERVES[level], 200), work.sites ? 16.5 : 40);
		}
	}
});

test('builders drop to upkeep once ramparts are at 90% of the target', () => {
	for (const level of LEVELS) {
		const parts = lowest => wanted({level, lowest, stored: 1_000_000});
		assert.equal(parts(TARGETS[level] * 0.9), 5);
		assert.ok(parts((TARGETS[level] * 0.9) - 1) > 5);
	}
});

// What was wanted before builders followed the surplus.
function previousParts({stored, lowest, sites = [], terminal}) {
	if (stored < 5000) return 0;
	if (stored < 10_000) return 1;

	let factor = 1;
	if (stored > 400_000) factor = 2;
	else if (stored > 200_000) factor = 1.5;
	if (terminal && lowest < 3_000_000 && stored > 10_000) factor *= 2.5;

	return (16 * factor) + (sites.length / 2);
}

test('builder numbers compared to the previous rules', () => {
	for (const level of LEVELS) {
		for (const stored of [2501, 4999, 5000, 9999, 10_000, 10_001, 40_000, 100_000, 250_000, 500_000]) {
			for (const lowest of [5000, 99_000, 1_000_000, 2_500_000, 3_500_000, 25_000_000]) {
				for (const sites of [[], ['extension'], ['lab', 'lab']]) {
					for (const terminal of [true, false]) {
						const setup = {level, stored, lowest, sites, terminal, surplus: 200};
						const parts = wanted(setup);
						const previous = previousParts(setup);
						const info = JSON.stringify(setup);
						if (stored < 10_000) assert.ok(parts <= 5, info);
						else if (!(level === 8 && lowest >= 3_000_000 && lowest < TARGETS[8])) assert.ok(parts <= previous, info);

						if (stored >= 10_000 && lowest < TARGETS[level] * 0.9) {
							assert.ok(wanted({...setup, player: true}) >= previous, info);
						}
					}
				}
			}
		}
	}
});

test('bodies only cover the missing parts unless threatened', () => {
	for (const level of LEVELS) {
		const setup = {level, sites: ['extension'], surplus: 0};
		const [option] = options(setup);
		assert.deepEqual(option, {priority: 4, weight: 0.5, size: 17});
		assert.ok(spawnRole.getCreepBody(makeRoom(setup), option).filter(part => part === WORK).length <= 17);

		assert.deepEqual(options({...setup, builders: [13]}), []);
		assert.deepEqual(options({...setup, builders: [12]}), [{priority: 4, weight: 0.5, size: 5}]);
		assert.deepEqual(options({...setup, builders: [12], player: true}), [{priority: 4, weight: 0.5, size: null}]);

		// Upkeep only.
		assert.deepEqual(options({level}), [{priority: 3, weight: 0.5, size: 5}]);
		assert.deepEqual(options({level, builders: [1]}), [{priority: 2, weight: 0.5, size: 4}]);
		assert.deepEqual(options({level, builders: [4]}), []);
		assert.deepEqual(options({level, stored: 2501}), [{priority: 3, weight: 0.5, size: 5}]);
	}
});

test('rooms without a budget keep their options', () => {
	assert.deepEqual(options({level: 5, evacuating: true, lowest: 5000}), [{priority: 4, weight: 0.5, size: 3}]);
	assert.deepEqual(options({level: 3, stored: 4999}), []);
	assert.deepEqual(options({level: 3, stored: 60_000, terminal: false}), [{priority: 3, weight: 0.5, size: null}]);
	assert.deepEqual(options({level: 5, storage: false, terminal: false, stored: 0}), [{priority: 3, weight: 0.5, size: null}]);
});

test('the surplus is sampled at RCL 8 without budgeting upgrades', () => {
	const room = makeRoom({level: 8, stored: 150_000});
	delete room.memory.upgradeBudget;
	sampleUpgradeSurplus(room);
	assert.equal(room.memory.upgradeBudget.energy, 150_000);
	assert.equal(usesUpgradeBudget(room), false);

	const upgraders = new UpgraderSpawnRole();
	assert.equal(upgraders.getUpgraderAmount(room), 0);
	assert.equal(upgraders.getUpgraderAmount(makeRoom({level: 8, stored: 250_000, surplus: 200})), 1);
});

// A room after a level-up, with an income of 20 per tick after spawning.
function simulate(level, {player = false} = {}) {
	const ticks = 20_000;
	Game.time = 1000;
	const reserve = RESERVES[Math.max(4, level - 1)];
	const room = makeRoom({level, stored: reserve, terminal: level > 6, player});
	const spent = {build: 0, repair: 0, upgrade: 0};
	Memory.stats = {rooms: {W1N1: {energySpent: spent}}};
	room.stored = reserve;
	room.memory.upgradeBudget = {time: Game.time, energy: reserve, spent: 0, surplus: 20};
	room.getEffectiveAvailableEnergy = () => room.stored;

	const sites = [];
	const objects = {};
	Game.getObjectById = id => objects[id];
	const addSite = (structureType, progressTotal, count) => {
		for (let i = 0; i < count; i++) {
			const id = `${structureType}${Object.keys(objects).length}`;
			objects[id] = {id, structureType, progress: 0, progressTotal, pos: {}};
			sites.push(objects[id]);
		}
	};

	addSite('extension', 3000, 10);
	let missingLabs = level >= 6 ? 3 : 0;
	if (level === 6) addSite('terminal', 100_000, 1);
	room.find = () => sites;

	const ramparts = Array.from({length: 60}, (value, i) => {
		const id = `rampart${i}`;
		objects[id] = {id, structureType: 'rampart', room, hits: TARGETS[level - 1], hitsMax: 30_000_000, pos: {isEqualTo: () => false}, needsDismantling: () => false};
		return objects[id];
	});
	room.structures = ramparts;
	room.myStructuresByType = {rampart: ramparts, spawn: [{}], tower: [{}]};
	room.getCreepsWithOrder = (type, target) => room.creepsByRole.builder.filter(other => other.memory.order?.type === type && other.memory.order.target === target);

	const role = new BuilderRole();
	role.isSafePosition = () => true;
	role.performRecycle = builder => {
		room.creepsByRole.builder = room.creepsByRole.builder.filter(other => other !== builder);
	};

	const spend = (builder, kind, amount) => {
		builder.store.energy -= amount;
		spent[kind] += amount;
	};

	let id = 0;
	const makeBuilder = body => {
		const parts = body.filter(part => part === WORK).length;
		const capacity = body.filter(part => part === CARRY).length * 50;
		const builder = {
			id: `builder${id++}`,
			room,
			dies: Game.time + 1500,
			memory: {},
			heapMemory: {},
			pos: {getRangeTo: () => 1},
			store: {energy: 0, getCapacity: () => capacity, getUsedCapacity() {
				return this.energy;
			}},
			getActiveBodyparts: () => parts,
			whenInRange(range, target, callback) {
				callback();
			},
			build(site) {
				const amount = Math.min(5 * parts, builder.store.energy, site.progressTotal - site.progress);
				spend(builder, 'build', amount);
				site.progress += amount;
				if (site.progress < site.progressTotal) return;

				sites.splice(sites.indexOf(site), 1);
				delete objects[site.id];
				if (site.structureType === 'terminal') room.terminal = {};
			},
			repair(target) {
				const amount = Math.min(parts, builder.store.energy);
				spend(builder, 'repair', amount);
				target.hits += 100 * amount;
			},
			upgradeController: () => spend(builder, 'upgrade', Math.min(parts, builder.store.energy)),
		};
		return builder;
	};

	const spawnRoles = {builder: new BuilderSpawnRole(), upgrader: new UpgraderSpawnRole()};
	room.creepsByRole = {builder: [], upgrader: []};
	const result = {extensionsDone: null, firstLab: null, lowest: room.stored, carried: 0, upgrades: []};

	for (let tick = 0; tick < ticks; tick++) {
		Game.time++;
		room.stored += 20;
		if (tick % 100 === 0) {
			for (const rampart of ramparts) rampart.hits -= 300;
		}

		while (missingLabs > 0 && sites.filter(site => site.structureType === 'lab').length < 2) {
			addSite('lab', 50_000, 1);
			missingLabs--;
		}

		for (const name of ['builder', 'upgrader']) {
			room.creepsByRole[name] = room.creepsByRole[name].filter(other => other.dies > Game.time);
			if (tick % 50 !== 0) continue;

			const [option] = spawnRoles[name].getSpawnOptions(room);
			if (!option) continue;

			const body = spawnRoles[name].getCreepBody(room, option);
			if (name === 'builder') {
				room.creepsByRole.builder.push(makeBuilder(body));
			}
			else {
				const parts = body.filter(part => part === WORK).length;
				room.creepsByRole.upgrader.push({body, dies: Game.time + 1500, getActiveBodyparts: () => parts});
			}
		}

		sampleUpgradeSurplus(room);
		for (const builder of [...room.creepsByRole.builder]) role.run(builder);
		if (mayUpgrade(room)) {
			for (const upgrader of room.creepsByRole.upgrader) {
				const amount = Math.min(upgrader.getActiveBodyparts(), room.stored);
				room.stored -= amount;
				spent.upgrade += amount;
			}
		}

		result.lowest = Math.min(result.lowest, room.stored);
		result.carried = Math.max(result.carried, _.sum(room.creepsByRole.builder, builder => builder.store.getCapacity()));
		if (result.extensionsDone === null && !sites.some(site => site.structureType === 'extension')) result.extensionsDone = tick;
		if (result.firstLab === null && sites.some(site => site.structureType === 'lab' && site.progress > 0)) result.firstLab = tick;
		result.upgrades.push(spent.upgrade);
	}

	return {...result, repaired: spent.repair};
}

test('after a level-up, building, ramparts and upgrading share the energy', () => {
	for (const level of [4, 5, 6, 7]) {
		const result = simulate(level);
		const info = `RCL ${level}`;

		assert.ok(result.extensionsDone !== null, info);
		// Ramparts may keep builders away from labs for the whole run.
		assert.ok(result.firstLab === null || result.firstLab > result.extensionsDone, `${info}: lab at ${result.firstLab}, extensions at ${result.extensionsDone}`);
		assert.ok(result.lowest >= 10_000 - result.carried, `${info}: lowest ${result.lowest}`);

		const {upgrades, extensionsDone} = result;
		for (let start = extensionsDone; start + 2000 < upgrades.length; start++) {
			assert.ok(upgrades[start + 2000] > upgrades[start], `${info}: no upgrading after ${start}`);
		}

		const share = (upgrades.at(-1) - upgrades[extensionsDone]) / (20 * (upgrades.length - extensionsDone));
		assert.ok(share >= 0.25, `${info}: upgrade share ${share}`);

		const threatened = simulate(level, {player: true});
		assert.ok(threatened.repaired > result.repaired,`${info}: ${threatened.repaired} <= ${result.repaired}`);
	}
});
