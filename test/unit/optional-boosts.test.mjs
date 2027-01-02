import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const entries = object => Object.entries(object ?? {});
const values = object => Object.values(object ?? {});
Object.assign(globalThis, {
	RESOURCE_ENERGY: 'energy',
	CREEP_LIFE_TIME: 1500,
	LAB_BOOST_MINERAL: 30,
	LAB_BOOST_ENERGY: 20,
	LAB_MINERAL_CAPACITY: 3000,
	LAB_ENERGY_CAPACITY: 2000,
	LAB_REACTION_AMOUNT: 5,
	STRUCTURE_LAB: 'lab',
	REACTIONS: {H: {O: 'OH'}},
	OK: 0,
	_: {
		filter: (list, predicate = Boolean) => values(list).filter(item => predicate(item)),
		find: (list, predicate) => entries(list).find(([key, item]) => predicate(item, key))?.[1],
		some: (list, predicate) => entries(list).some(([key, item]) => predicate(item, key)),
		keys: object => Object.keys(object ?? {}),
		size: object => values(object).length,
		sum: (list, iteratee) => entries(list).reduce((total, [key, item]) => total + iteratee(item, key), 0),
		each: (object, callback) => entries(object).forEach(([key, item]) => callback(item, key)),
	},
});

const stubs = {
	'room-defense': {ENEMY_STRENGTH_NORMAL: 2},
	'utils/cache': {default: {inObject: (object, key, ttl, callback) => callback()}},
	hivemind: {default: {}},
};

function load(path) {
	const source = readFileSync(new URL(`../../src/${path}.ts`, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports.default;
}

for (const path of ['dispatcher/task-provider', 'dispatcher/resource-destination/structure', 'dispatcher/resource-source/structure']) {
	stubs[path] = {default: load(path)};
}

const BoostManager = load('boost-manager');
const LabDestination = load('dispatcher/resource-destination/lab');
const LabSource = load('dispatcher/resource-source/lab');
const HelperSpawnRole = load('spawn-role/helper');
const ManageLabsProcess = load('process/rooms/owned/labs');

function makeLab(contents = {}) {
	const capacity = type => (type === 'energy' ? 2000 : 3000);
	const lab = {
		id: 'lab1',
		mineralType: Object.keys(contents).find(type => type !== 'energy'),
		store: {
			...contents,
			getUsedCapacity: type => contents[type] ?? 0,
			getFreeCapacity: type => capacity(type) - (contents[type] ?? 0),
			getCapacity: capacity,
		},
		isOperational: () => true,
		boosted: [],
		boostCreep(creep) {
			lab.boosted.push(creep.name);
			return OK;
		},
	};
	return lab;
}

// A room with one lab, and by default 1000 GH in storage.
function setup({lab = makeLab(), stored = {GH: 1000, UH: 1000}} = {}) {
	const room = {
		name: 'W1N1',
		memory: {labs: {reactor: ['lab1']}},
		controller: {level: 6},
		myStructuresByType: {lab: [lab]},
		creepsByRole: {},
		enemyStrength: 0,
		defense: {getEnemyStrength: () => room.enemyStrength},
		isEvacuating: () => false,
		getCurrentResourceAmount: type => stored[type] ?? 0,
		getCreepsWithOrder: () => [],
	};
	globalThis.Memory = {};
	globalThis.Game = {time: 1, creeps: {}, getObjectById: () => lab};
	const manager = new BoostManager(room);
	room.boostManager = manager;

	const addCreep = (name, role, boosts, age = 10) => {
		const creep = {
			name,
			room,
			pos: {roomName: room.name},
			memory: {role},
			ticksToLive: 1500 - age,
			goingTo: [],
			// Creeps are always in range of their target here.
			whenInRange(range, target, callback) {
				creep.goingTo.push(target);
				callback();
			},
		};
		Game.creeps[name] = creep;
		manager.markForBoosting(name, boosts);
		manager.manageBoostLabs();
		return creep;
	};

	return {room, lab, manager, addCreep};
}

const context = {creep: {}};
const deliveries = room => new LabDestination(room).getTasks(context).map(task => [task.resourceType, task.amount]);
const helperOptions = room => {
	const role = new HelperSpawnRole();
	role.cacheEmptySpawnOptionsFor = (spawnRoom, timeout, callback) => callback();
	return role.getSpawnOptions(room).length;
};

for (const currentReaction of [undefined, ['H', 'O']]) {
	test(`transporters fill the lab for an upgrader ${currentReaction ? 'with' : 'without'} a reaction`, () => {
		const {room, addCreep} = setup();
		room.memory.currentReaction = currentReaction;
		room.memory.labs = {source1: 'none', source2: 'none', reactor: ['lab1']};
		Game.getObjectById = id => (id === 'lab1' ? room.myStructuresByType.lab[0] : null);
		const provider = new LabDestination(room);
		// Nothing to do yet, so an empty reaction task list is cached now.
		assert.deepEqual(provider.getTasks(context), []);

		addCreep('u', 'upgrader', {GH: 10});

		assert.deepEqual(provider.getTasks(context).map(task => [task.resourceType, task.amount]), [['GH', 300], ['energy', 200]]);
		assert.equal(helperOptions(room), 0);

		room.creepsByRole.helper = {h: {}};
		assert.deepEqual(deliveries(room), []);
	});
}

test('a room without a boost manager, like one we do not own, gets no lab tasks', () => {
	const {room} = setup({lab: makeLab({OH: 500})});
	delete room.boostManager;
	// A lost room keeps its lab memory.
	Object.assign(room.memory, {canPerformReactions: true, currentReaction: ['H', 'O']});

	assert.deepEqual(new LabSource(room).getTasks(context), []);
	assert.deepEqual(new LabDestination(room).getTasks(context), []);
});

test('energy is accepted by a lab that holds a mineral', () => {
	const {room} = setup({lab: makeLab({GH: 300})});
	const creep = {memory: {}, store: {getUsedCapacity: () => 100}};

	assert.equal(new LabDestination(room).isValid({target: 'lab1', resourceType: 'energy'}, {creep}), true);
});

test('a defender boost gets a helper and no transporter tasks', () => {
	const {room, addCreep} = setup();
	addCreep('d', 'brawler', {UH: 10});

	assert.equal(helperOptions(room), 1);
	assert.deepEqual(deliveries(room), []);
});

test('an upgrader is boosted at a ready lab, which is then released', () => {
	const {lab, manager, addCreep} = setup({lab: makeLab({GH: 300, energy: 200}), stored: {}});
	// A ready lab is used even after the waiting time is over.
	const creep = addCreep('u', 'upgrader', {GH: 10}, 200);

	assert.equal(manager.overrideCreepLogic(creep), true);
	assert.deepEqual(lab.boosted, ['u']);
	assert.deepEqual(Memory.boost, {creeps: {}, labs: {}});
});

test('an upgrader works at once when the mineral is gone', () => {
	const {manager, addCreep} = setup({stored: {}});
	const creep = addCreep('u', 'upgrader', {GH: 10});

	assert.equal(manager.overrideCreepLogic(creep), false);
	assert.deepEqual(Memory.boost, {creeps: {}, labs: {}});
});

test('a worker stops waiting for its lab after 100 ticks, a defender does not', () => {
	for (const [role, waits] of [['upgrader', false], ['harvester', false], ['brawler', true]]) {
		const {manager, addCreep} = setup();
		const creep = addCreep('c', role, {GH: 10}, 100);
		assert.equal(manager.overrideCreepLogic(creep), true);

		creep.ticksToLive--;
		assert.equal(manager.overrideCreepLogic(creep), waits, role);
		assert.equal(Object.keys(Memory.boost.labs).length, waits ? 1 : 0, role);
	}
});

test('an upgrader without a free lab does not wait', () => {
	const {manager, addCreep} = setup();
	addCreep('d', 'brawler', {UH: 10});
	const creep = addCreep('u', 'upgrader', {GH: 10});

	assert.equal(manager.overrideCreepLogic(creep), false);
	assert.deepEqual(creep.goingTo, []);
	assert.deepEqual(Object.keys(Memory.boost.creeps), ['d']);
});

test('with enemies around, a defender gets the upgrader\'s lab in the same tick', () => {
	const {room, manager, addCreep} = setup();
	addCreep('u', 'upgrader', {GH: 10});
	assert.equal(manager.getRequiredBoostType('lab1'), 'GH');

	room.enemyStrength = 2;
	addCreep('d', 'brawler', {UH: 10});

	assert.equal(manager.getRequiredBoostType('lab1'), 'UH');
	assert.deepEqual(Object.keys(Memory.boost.creeps), ['d']);
});

test('a reserved lab with another mineral is emptied first', () => {
	const {room, addCreep} = setup({lab: makeLab({OH: 500})});
	addCreep('u', 'upgrader', {GH: 10});

	assert.deepEqual(new LabSource(room).getTasks(context).map(task => [task.resourceType, task.priority]), [['OH', 3]]);
});

test('a boost stays in its lab while no reaction is running', () => {
	const {room, addCreep} = setup({lab: makeLab({GH: 300})});
	room.memory.canPerformReactions = true;
	addCreep('u', 'upgrader', {GH: 10});

	assert.deepEqual(new LabSource(room).getTasks(context), []);
});

test('lab usage stays a number when the only reactor lab is used for a boost', () => {
	const {room, addCreep} = setup();
	addCreep('u', 'upgrader', {GH: 10});

	const sources = {s1: {mineralType: 'H'}, s2: {mineralType: 'O'}};
	Game.getObjectById = id => sources[id];
	room.memory = {labs: {source1: 's1', source2: 's2', reactor: ['lab1']}, currentReaction: ['H', 'O'], labUsage: {busy: null, idle: 3, waiting: null, total: 9}};
	const process = new ManageLabsProcess({});
	process.room = room;
	process.runReactions();

	assert.deepEqual(room.memory.labUsage, {busy: 0, idle: 0, waiting: 1, total: 1});
});
