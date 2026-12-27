import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

Object.assign(globalThis, {
	Structure: class {},
	STRUCTURE_SPAWN: 'spawn',
	STRUCTURE_EXTENSION: 'extension',
	STRUCTURE_LINK: 'link',
	STRUCTURE_CONTAINER: 'container',
	STRUCTURE_ROAD: 'road',
	CONSTRUCTION_COST: {spawn: 15_000},
	CONTROLLER_STRUCTURES: {spawn: {6: 1, 7: 2}},
	LOOK_STRUCTURES: 'structure',
	LOOK_CONSTRUCTION_SITES: 'constructionSite',
	LOOK_CREEPS: 'creep',
	LOOK_POWER_CREEPS: 'powerCreep',
	FIND_NUKES: 'nukes',
	OBSTACLE_OBJECT_TYPES: [],
	MAX_CONSTRUCTION_SITES: 100,
	OK: 0,
	Game: {constructionSites: {}},
	_: {size: list => Object.keys(list ?? {}).length},
});

const logged = [];
const hivemind = {default: {log: () => ({info: (...args) => logged.push(args.join(' '))})}};
const source = readFileSync(new URL('../../src/room/room-manager.ts', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
const module = {exports: {}};
new Function('require', 'module', 'exports', outputText)(name => name === 'hivemind' ? hivemind : {default: class {}}, module, module.exports);
const RoomManager = module.exports.default;

function spawn(name, {planned = false, operational = true, spawning = null} = {}) {
	return {
		name,
		planned,
		spawning,
		my: true,
		pos: {x: 10, y: 20},
		destroyed: false,
		isOperational: () => operational,
		destroy() {
			this.destroyed = true;
			return 0;
		},
	};
}

// A room with full storage and several large builders.
function createManager(spawns, {energy = 100_000, level = 7} = {}) {
	logged.length = 0;
	const builder = {ticksToLive: 1500, getActiveBodyparts: () => 16};
	const manager = Object.create(RoomManager.prototype);
	manager.room = {
		name: 'W1N1',
		controller: {level},
		storage: {store: {energy}},
		creepsByRole: {builder: {a: builder, b: builder}},
	};
	manager.memory = {};
	manager.roomPlanner = {isPlannedLocation: pos => spawns.some(s => s.pos === pos && s.planned)};
	manager.structuresByType = {spawn: spawns};
	manager.constructionSitesByType = {};
	manager.roomConstructionSites = [];
	manager.newStructures = 0;
	return manager;
}

const destroyed = spawns => spawns.filter(s => s.destroyed).map(s => s.name);

test('the only spawn is never destroyed', () => {
	const spawns = [spawn('old')];
	const manager = createManager(spawns, {level: 6});
	manager.manageSpawns();
	assert.deepEqual(destroyed(spawns), []);
	assert.equal(manager.memory.hasMisplacedSpawn, false);
});

test('a misplaced spawn is destroyed and logged while a planned one works', () => {
	const spawns = [spawn('old'), spawn('new', {planned: true})];
	const manager = createManager(spawns);
	manager.manageSpawns();
	assert.deepEqual(destroyed(spawns), ['old']);
	assert.equal(manager.memory.runNextTick, true);
	assert.equal(logged.length, 1);
	assert.match(logged[0], /misplaced spawn old at 10 20 to rebuild it.*100000/);
});

test('nothing is destroyed while the second spawn is not operational', () => {
	const spawns = [spawn('old'), spawn('new', {planned: true, operational: false})];
	createManager(spawns).manageSpawns();
	assert.deepEqual(destroyed(spawns), []);
});

test('a spawning spawn or too little energy delays removal', () => {
	for (const [options, energy] of [[{spawning: {}}, 100_000], [{}, 30_000]]) {
		const spawns = [spawn('old', options), spawn('new', {planned: true})];
		const manager = createManager(spawns, {energy});
		manager.manageSpawns();
		assert.deepEqual(destroyed(spawns), []);
		assert.equal(manager.memory.hasMisplacedSpawn, true);
	}
});

test('only one misplaced spawn is destroyed per run', () => {
	const spawns = [spawn('old'), spawn('older')];
	createManager(spawns).manageSpawns();
	assert.deepEqual(destroyed(spawns), ['old']);
});

test('below the spawn limit the planned spawn is built first', () => {
	const placed = [];
	const position = {
		lookFor: () => [],
		findInRange: () => [],
		createConstructionSite(type) {
			placed.push(type);
			return 0;
		},
	};
	const spawns = [spawn('old')];
	const manager = createManager(spawns);
	manager.roomPlanner = {
		isPlannedLocation: pos => pos === position,
		getLocations: type => type === 'spawn' ? [position] : [],
	};
	manager.manageSpawns();
	assert.deepEqual(placed, ['spawn']);
	assert.deepEqual(destroyed(spawns), []);
});
