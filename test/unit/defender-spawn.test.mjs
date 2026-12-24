import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

Object.assign(globalThis, {
	// Used by constants at module level.
	ATTACK: 'attack',
	RANGED_ATTACK: 'ranged_attack',
	HEAL: 'heal',
	CLAIM: 'claim',
	WORK: 'work',
	ATTACK_POWER: 30,
	RANGED_ATTACK_POWER: 10,
	HEAL_POWER: 12,
	DISMANTLE_POWER: 50,
	_: {
		filter: (list, predicate) => Object.values(list ?? {}).filter(predicate),
		size: list => Object.keys(list ?? {}).length,
	},
});

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports.default;
}

const RoomDefense = load('../../src/room-defense.ts', {});
const SpawnRole = load('../../src/spawn-role/room-defense.ts', {
	'spawn-role/spawn-role': {default: class {
		cacheEmptySpawnOptionsFor(room, ttl, callback) {
			return callback();
		}
	}},
	'room-defense': {ENEMY_STRENGTH_NORMAL: 2},
});

const brawler = singleRoom => ({memory: {singleRoom}});

// Returns the roles of the defenders to spawn in a room under attack.
function spawn({level = 4, winnable = false, sealed = false, charges = 1, cooldown, safeMode, upgradeBlocked, otherSafeMode, brawlers = []}) {
	const room = {
		name: 'W1N1',
		controller: {level, safeMode, safeModeAvailable: charges, safeModeCooldown: cooldown, upgradeBlocked},
		memory: {enemies: {safe: false}},
		creepsByRole: {brawler: brawlers},
		getEffectiveAvailableEnergy: () => 0,
	};
	room.defense = Object.assign(Object.create(RoomDefense.prototype), {
		room,
		roomName: room.name,
		getEnemyStrength: () => 4,
		isFightWinnable: () => winnable,
		isWallIntact: () => sealed,
	});
	globalThis.Game = {myRooms: [room, {name: 'W2N2', controller: {safeMode: otherSafeMode}}]};

	return new SpawnRole().getSpawnOptions(room).map(option => option.creepRole);
}

test('no defenders for an unwinnable fight if safe mode is available', () => {
	for (const level of [3, 4]) assert.deepEqual(spawn({level}), []);
});

test('unwinnable, safe mode on cooldown: defenders depend on the ramparts', () => {
	assert.deepEqual(spawn({cooldown: 1000}), ['brawler']);
	assert.deepEqual(spawn({cooldown: 1000, sealed: true}), ['guardian']);
});

test('safe mode that cannot be activated does not stop defenders', () => {
	assert.deepEqual(spawn({charges: 0}), ['brawler']);
	assert.deepEqual(spawn({upgradeBlocked: 100}), ['brawler']);
	assert.deepEqual(spawn({otherSafeMode: 100}), ['brawler']);
});

test('active safe mode: defenders only shortly before it ends', () => {
	for (const level of [3, 4]) {
		assert.deepEqual(spawn({level, safeMode: 5000, cooldown: 35_000}), []);
		assert.deepEqual(spawn({level, safeMode: 200, cooldown: 30_200}), ['brawler']);
	}
});

test('winnable fight: brawler if unsealed, guardian if sealed', () => {
	assert.deepEqual(spawn({winnable: true}), ['brawler']);
	assert.deepEqual(spawn({winnable: true, sealed: true}), ['guardian']);
});

test('unsealed: at most 2 home brawlers, remote ones do not count', () => {
	const home = brawler('W1N1');
	const remote = brawler('W3N3');
	assert.deepEqual(spawn({winnable: true, brawlers: [home, home]}), []);
	assert.deepEqual(spawn({winnable: true, brawlers: [home, remote, remote]}), ['brawler']);
});
