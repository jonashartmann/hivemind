import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

class Creep {}

Object.assign(globalThis, {
	Creep,
	PowerCreep: class {},
	ATTACK: 'attack',
	RANGED_ATTACK: 'ranged_attack',
	HEAL: 'heal',
	TOUGH: 'tough',
	MOVE: 'move',
	CLAIM: 'claim',
	WORK: 'work',
	DISMANTLE_POWER: 50,
	ATTACK_POWER: 30,
	RANGED_ATTACK_POWER: 10,
	HEAL_POWER: 12,
	RANGED_HEAL_POWER: 4,
	TOWER_POWER_ATTACK: 600,
	MAX_CREEP_SIZE: 50,
	BODYPART_COST: {attack: 80, move: 50},
	BOOSTS: {heal: {XLHO2: {heal: 4}}, tough: {XGHO2: {damage: 0.3}}},
	STRUCTURE_TOWER: 'tower',
	STRUCTURE_SPAWN: 'spawn',
	STRUCTURE_RAMPART: 'rampart',
	FIND_MY_CREEPS: 'myCreeps',
	_: {
		filter: (list, predicate) => Object.values(list ?? {}).filter(predicate),
		sum: (list, iteratee) => list.reduce((total, item) => total + iteratee(item), 0),
	},
});

const hivemind = {relations: {isAlly: name => name === 'friend'}};

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports.default;
}

load('../../src/prototype/creep.military.ts', {hivemind: {default: hivemind}});
const RoomDefense = load('../../src/room-defense.ts', {
	hivemind: {default: hivemind},
	'utils/cache': {default: {inHeap: (key, ttl, callback) => callback()}},
});

// Parts are listed as [type, count, boost].
const creep = (username, ...parts) => Object.assign(new Creep(), {
	owner: {username},
	body: parts.flatMap(([type, count, boost]) => Array.from({length: count}, () => ({type, boost, hits: 100}))),
});

function isWinnable({enemies = [], towerEnergy = [], spawns = 0, rampartHits}) {
	const room = {
		memory: {},
		energyCapacityAvailable: 1300,
		enemyCreeps: {},
		myStructuresByType: {
			tower: towerEnergy.map(energy => ({energy, isOperational: () => true})),
			spawn: Array.from({length: spawns}, () => ({isOperational: () => true})),
			rampart: rampartHits ? [{hits: rampartHits, pos: {isEqualTo: () => true}}] : [],
		},
		roomPlanner: {
			getLocations: () => (rampartHits ? [{}] : []),
			isPlannedLocation: () => false,
		},
		find: () => [],
		getEventLog: () => [],
	};
	for (const enemy of enemies) (room.enemyCreeps[enemy.owner.username] ||= []).push(enemy);
	globalThis.Game = {rooms: {W1N1: room}};

	return new RoomDefense('W1N1').isFightWinnable();
}

// 35 ATTACK and 24 HEAL / RANGED_ATTACK parts in total.
const raiders = (healBoost, toughBoost) => [
	creep('player', ['tough', 5, toughBoost], ['attack', 20], ['heal', 6, healBoost], ['move', 19]),
	creep('player', ['tough', 5, toughBoost], ['attack', 15], ['ranged_attack', 12], ['heal', 6, healBoost], ['move', 12]),
];
const weakling = creep('player', ['attack', 5], ['move', 5]);

test('two strong attackers against an unsealed room without towers', () => {
	assert.equal(isWinnable({enemies: raiders(), spawns: 1}), false);
});

test('boosted healing out-heals a tower behind sealed ramparts', () => {
	assert.equal(isWinnable({enemies: raiders('XLHO2', 'XGHO2'), towerEnergy: [500], spawns: 1, rampartHits: 10_000}), false);
});

test('a tower behind sealed ramparts beats a weak attacker', () => {
	assert.equal(isWinnable({enemies: [weakling], towerEnergy: [500], rampartHits: 10_000}), true);
});

test('nothing to fight with', () => {
	assert.equal(isWinnable({enemies: [weakling], towerEnergy: [0]}), false);
});

test('invaders only, allies and empty rooms are winnable', () => {
	assert.equal(isWinnable({enemies: [creep('Invader', ['attack', 50])]}), true);
	assert.equal(isWinnable({enemies: [creep('friend', ['attack', 50])]}), true);
	assert.equal(isWinnable({}), true);
});
