import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

Object.assign(globalThis, {
	ATTACK: 'attack',
	RANGED_ATTACK: 'ranged_attack',
	HEAL: 'heal',
	RANGED_ATTACK_POWER: 10,
	FIND_STRUCTURES: 'structures',
	SYSTEM_USERNAME: 'Screeps',
	Memory: {},
	_: {
		filter: (list, predicate) => list.filter(predicate),
		each: (object, iteratee) => Object.entries(object).every(([key, value]) => iteratee(value, key) !== false),
	},
});

const hivemind = {
	settings: {get: () => ['W1N1']},
	relations: {isAlly: () => false},
};
let combatManager;

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports.default;
}

const CombatManager = load('../src/creep/combat-manager.ts', {hivemind: {default: hivemind}});
const BrawlerRole = load('../src/role/brawler.ts', {
	hivemind: {default: hivemind},
	'utils/container': {default: {get: () => combatManager}},
	'utils/serialization': {decodePosition: () => ({roomName: 'W9N9'})},
});

const creepWith = (name, username, ...parts) => ({
	name,
	owner: {username},
	getActiveBodyparts: type => parts.filter(part => part === type).length,
	isDangerous: () => parts.some(part => part !== 'work'),
});

const worker = creepWith('worker', 'player', 'work');
const claimer = creepWith('claimer', 'player', 'claim');
const healer = creepWith('healer', 'player', 'heal');
const melee = creepWith('melee', 'player', 'attack');
const ranged = creepWith('ranged', 'player', 'ranged_attack');
const invader = creepWith('invader', 'Invader', 'work');
const tower = {name: 'tower', hits: 1, owner: {username: 'player'}};
const road = {name: 'road', hits: 1};
const core = {name: 'core', hits: 1, owner: {username: 'Invader'}};
const creeps = [worker, claimer, healer, melee, ranged, invader];
const structures = [tower, road, core];

// A ranged creep with everything listed at range 1.
function attacker(roomName, enemies, nearbyStructures = []) {
	const calls = [];
	const enemyCreeps = {};
	for (const enemy of enemies) (enemyCreeps[enemy.owner.username] ||= []).push(enemy);

	return {
		calls,
		room: {name: roomName, isMine: () => false, enemyCreeps},
		pos: {getRangeTo: () => 1, findInRange: () => nearbyStructures},
		getActiveBodyparts: type => (type === 'ranged_attack' ? 1 : 0),
		rangedAttack: () => calls.push('rangedAttack'),
		rangedMassAttack: () => calls.push('rangedMassAttack'),
	};
}

const targetNames = roomName => new CombatManager()
	.getNearbyTargets(attacker(roomName, creeps, structures))
	.map(target => target.name)
	.sort();

test('only armed creeps and invaders are targets in avoided rooms', () => {
	assert.deepEqual(targetNames('W1N1'), ['core', 'invader', 'melee', 'ranged']);
});

test('everything is a target in other rooms', () => {
	assert.deepEqual(targetNames('W2N2'), [...creeps, ...structures].map(target => target.name).sort());
});

for (const [roomName, attack] of [['W1N1', 'rangedAttack'], ['W2N2', 'rangedMassAttack']]) {
	test(`uses ${attack} against two armed creeps in ${roomName}`, () => {
		const manager = new CombatManager();
		manager.getMostValuableTarget = (creep, targets) => targets[0];
		const creep = attacker(roomName, [melee, ranged]);
		manager.manageCombatActions(creep);
		assert.deepEqual(creep.calls, [attack]);
	});
}

for (const enemy of [claimer, melee]) {
	for (const [roomName, move] of [['W1N1', 'interRoomTravel'], ['W2N2', 'performKitingMovement']]) {
		test(`brawler uses ${move} in ${roomName} with a ${enemy.name} present`, () => {
			const creep = attacker(roomName, [enemy]);
			creep.memory = {target: 'W9N9'};
			creep.pos.roomName = roomName;
			creep.isPartOfTrain = () => false;
			creep.interRoomTravel = () => creep.calls.push('interRoomTravel');
			combatManager = {
				performKitingMovement: () => creep.calls.push('performKitingMovement'),
				getMostValuableTarget: () => null,
			};
			new BrawlerRole().performMilitaryMove(creep);
			assert.deepEqual(creep.calls, [move]);
		});
	}
}
