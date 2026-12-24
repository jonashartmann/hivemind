import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

class Structure {}

const constants = ['STRUCTURE_FACTORY', 'STRUCTURE_LAB', 'STRUCTURE_NUKER', 'STRUCTURE_POWER_SPAWN', 'STRUCTURE_SPAWN', 'STRUCTURE_STORAGE', 'STRUCTURE_TERMINAL', 'STRUCTURE_RAMPART', 'RANGED_ATTACK', 'FIND_MY_CONSTRUCTION_SITES'];
Object.assign(globalThis, Object.fromEntries(constants.map(name => [name, name])), {
	OK: 0,
	ERR_BUSY: -4,
	Structure,
	_: {
		filter: (list, predicate) => Object.values(list ?? {}).filter(predicate),
		sum: (list, iteratee) => list.reduce((total, item) => total + iteratee(item), 0),
		compact: list => list.filter(Boolean),
	},
});

const source = readFileSync(new URL('../../src/process/rooms/owned/defense.ts', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
const stubs = {
	hivemind: {default: {relations: {isAlly: name => name === 'friend'}}},
	'process/process': {default: class {}},
	'room-defense': {ENEMY_STRENGTH_NONE: 0, ENEMY_STRENGTH_NORMAL: 2},
};
const module = {exports: {}};
new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {}, module, module.exports);
const DefenseProcess = module.exports.default;

const pos = x => ({x, getRangeTo(other) {
	return Math.abs(this.x - other.x);
}});
const structure = (structureType, x, extra) => Object.assign(new Structure(), {structureType, pos: pos(x), ...extra});

// The spawn is at x = 0, storage and controller are far to either side.
function run({enemy = 8, username = 'player', charges = 2, winnable = false, sealed = false, rampartHits, result = 0, level = 4}) {
	const calls = {activate: 0, unclaim: 0, notify: []};
	const creep = {
		owner: {username},
		pos: pos(enemy),
		isDangerous: () => true,
		getActiveBodyparts: () => 0,
		getDamageCapacity: () => 100,
	};
	const spawn = structure('STRUCTURE_SPAWN', 0);
	const room = {
		name: 'W1N1',
		controller: structure('controller', 40, {
			level,
			safeModeAvailable: charges,
			activateSafeMode() {
				calls.activate++;
				return result;
			},
		}),
		storage: structure('STRUCTURE_STORAGE', -30),
		enemyCreeps: {[username]: [creep]},
		myStructures: [spawn],
		myStructuresByType: {
			STRUCTURE_SPAWN: [spawn],
			// Right next to the enemy.
			STRUCTURE_RAMPART: rampartHits ? [structure('STRUCTURE_RAMPART', enemy - 1, {hits: rampartHits})] : [],
		},
		roomPlanner: {isPlannedLocation: (position, type) => type === 'rampart'},
		defense: {getEnemyStrength: () => 2, isWallIntact: () => sealed, isFightWinnable: () => winnable},
		visual: {text() {}},
		find: () => [],
	};
	const safeModed = {name: 'W2N2', controller: {safeMode: 100, level: 3, unclaim: () => calls.unclaim++}};
	globalThis.Game = {myRooms: [room, safeModed], notify: text => calls.notify.push(text)};

	const defense = new DefenseProcess({});
	defense.room = room;
	defense.manageSafeMode();
	return calls;
}

test('unsealed: activates early at 8 tiles from the spawn', () => {
	const calls = run({});
	assert.equal(calls.activate, 1);
	assert.match(calls.notify[0], /early trigger/);
});

test('unsealed: ignores enemies far from the core', () => {
	assert.equal(run({enemy: 15}).activate, 0);
});

test('the last charge is left to the fallback', () => {
	assert.equal(run({charges: 1}).activate, 0);
	const calls = run({charges: 1, enemy: 2});
	assert.equal(calls.activate, 1);
	assert.match(calls.notify[0], /fallback/);
});

test('sealed: waits while the attacked rampart holds 10 ticks', () => {
	assert.equal(run({sealed: true, rampartHits: 1000}).activate, 0);
});

test('sealed: activates when the attacked rampart is about to fall', () => {
	assert.equal(run({sealed: true, rampartHits: 999}).activate, 1);
});

test('no early trigger for winnable fights or Invaders', () => {
	assert.equal(run({winnable: true}).activate, 0);
	assert.equal(run({username: 'Invader'}).activate, 0);
});

test('fallback stops a CLAIM creep before it reaches the controller', () => {
	// The controller is at x = 40.
	assert.equal(run({winnable: true, enemy: 38}).activate, 1);
});

test('early trigger never unclaims a room', () => {
	const calls = run({result: -4, level: 6});
	assert.equal(calls.activate, 1);
	assert.equal(calls.unclaim, 0);
	// The fallback still does.
	assert.equal(run({result: -4, level: 6, enemy: 2}).unclaim, 1);
});
