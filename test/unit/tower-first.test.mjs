import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as avoidedTargets from '../../src/utils/avoided-targets.ts';

Object.assign(globalThis, {
	Structure: class {},
	FIND_MY_CONSTRUCTION_SITES: 'sites',
	LOOK_STRUCTURES: 'structure',
	LOOK_CONSTRUCTION_SITES: 'constructionSite',
	LOOK_CREEPS: 'creep',
	LOOK_POWER_CREEPS: 'powerCreep',
	STRUCTURE_TOWER: 'tower',
	STRUCTURE_RAMPART: 'rampart',
	STRUCTURE_WALL: 'constructedWall',
	STRUCTURE_ROAD: 'road',
	STRUCTURE_CONTAINER: 'container',
	STRUCTURE_SPAWN: 'spawn',
	STRUCTURE_EXTENSION: 'extension',
	STRUCTURE_LINK: 'link',
	STRUCTURE_LAB: 'lab',
	STRUCTURE_NUKER: 'nuker',
	STRUCTURE_FACTORY: 'factory',
	OBSTACLE_OBJECT_TYPES: ['tower'],
	CONTROLLER_STRUCTURES: {tower: {2: 0, 3: 1}},
	CONSTRUCTION_COST: {rampart: 1},
	MAX_CONSTRUCTION_SITES: 100,
	OK: 0,
	Game: {constructionSites: {}},
	Memory: {rooms: {}},
	_: {
		filter: (list, predicate = Boolean) => list.filter(predicate),
		map: (list, iteratee) => list.map(iteratee),
		groupBy: () => ({}),
		size: object => Object.keys(object ?? {}).length,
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
const BuilderRole = load('../../src/role/builder.ts', {
	'room-defense': roomDefense,
	'utils/avoided-targets': avoidedTargets,
	'utils/upgrade-budget': {getAllowedWork: () => 2, WORK_SURPLUS: 2},
	hivemind:{default: {settings: {get: () => 100_000}}},
	utilities: {default: load('../../src/utilities.ts')},
	'utils/cache': {default: {inHeap: (key, ttl, callback) => callback(), inObject: (object, key, ttl, callback) => callback()}},
});
const RoomManager = load('../../src/room/room-manager.ts', {
	'room-defense': roomDefense,
	'utils/persistent-feature-flag': {
		default: class {
			reset() {}
		},
	},
});

for (const [name, strength] of [['NONE', 0], ['DEADLY', 4]]) {
	test(`builder prefers a tower site over a low rampart with enemy strength ${name}`, () => {
		const rampart = {id: 'rampart', structureType: 'rampart', hits: 5000, hitsMax: 300_000, needsDismantling: () => false};
		const site = {id: 'tower', structureType: 'tower', progress: 0, progressTotal: 5000};
		const room = {
			name: 'W1N1',
			memory: {},
			controller: {level: 3},
			defense: {getEnemyStrength: () => strength, getDesiredWallStrength: () => 100_000, hasSafeModeCooldown: () => false},
			structures: [rampart],
			find: () => [site],
			getCreepsWithOrder: () => [],
			getEffectiveAvailableEnergy: () => 10_000,
		};
		rampart.room = room;
		Game.getObjectById = () => rampart;

		const builder = new BuilderRole();
		builder.isSafePosition = () => true;
		const creep = {room, memory: {}, heapMemory: {}, pos: {getRangeTo: () => 1}};
		builder.calculateBuilderTarget(creep);

		assert.equal(creep.memory.order.target, 'tower');
	});
}

for (const [level, expected] of [[3, ['tower']], [2, []]]) {
	test(`room manager places ${expected.length} tower sites at RCL ${level} during a player attack`, () => {
		const placed = [];
		const destroy = () => assert.fail('nothing may be destroyed during an attack');
		const unplannedTower = {structureType: 'tower', pos: {}, destroy};
		const position = {
			lookFor: () => [],
			createConstructionSite(type) {
				placed.push(type);
				return 0;
			},
		};
		const manager = new RoomManager({
			name: 'W1N1',
			controller: {level},
			defense: {getEnemyStrength: () => 4, getEnemyInfo: () => ({invaderOnly: false})},
			find: () => [],
			structures: [unplannedTower],
			structuresByType: {tower: [unplannedTower]},
		});
		manager.roomPlanner = {
			isPlanningFinished: () => true,
			isPlannedLocation: () => true,
			getLocations: type => (type === 'tower.0' ? [position] : []),
		};
		manager.removeUnplannedStructures = destroy;
		manager.runLogic();

		assert.deepEqual(placed, expected);
	});
}
