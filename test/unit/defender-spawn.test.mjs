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
	STRUCTURE_SPAWN: 'spawn',
	STRUCTURE_KEEPER_LAIR: 'keeperLair',
	_: {
		filter: (list, predicate) => Object.values(list ?? {}).filter(predicate),
		find: (list, predicate) => Object.values(list ?? {}).find(predicate),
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

// Room intel of adjacent rooms, by room name.
let intel = {};
const RoomDefense = load('../../src/room-defense.ts', {});
const SpawnRole = load('../../src/spawn-role/room-defense.ts', {
	'spawn-role/spawn-role': {default: class {
		cacheEmptySpawnOptionsFor(room, ttl, callback) {
			return callback();
		}
	}},
	'room-defense': {ENEMY_STRENGTH_NORMAL: 2},
	'room-intel': {getRoomIntel: roomName => ({
		isClaimed: () => Boolean(intel[roomName]?.claimed),
		getStructures: () => intel[roomName]?.lairs ?? {},
	})},
	hivemind: {default: {segmentMemory: {isReady: () => true}, settings: {get: () => ['W0N9']}}},
});

const brawler = singleRoom => ({memory: {singleRoom}});
const ownRoom = (name, {spawns = 1, safeMode} = {}) => ({name, controller: {safeMode}, myStructuresByType: {spawn: Array.from({length: spawns}, () => ({}))}});

// Returns the spawn options in a room under attack.
function options({level = 4, winnable = false, sealed = false, charges = 1, cooldown, safeMode, upgradeBlocked, otherRooms = [ownRoom('W2N2')], exits = {}, enemies = {}, brawlers = [], builders = [], energy = 0}) {
	const room = {
		name: 'W1N1',
		controller: {level, safeMode, safeModeAvailable: charges, safeModeCooldown: cooldown, upgradeBlocked},
		memory: {enemies: {safe: false}},
		creepsByRole: {brawler: brawlers},
		getEffectiveAvailableEnergy: () => energy,
	};
	room.defense = Object.assign(Object.create(RoomDefense.prototype), {
		room,
		roomName: room.name,
		getEnemyStrength: () => 4,
		isFightWinnable: () => winnable,
		isWallIntact: () => sealed,
	});
	globalThis.Game = {myRooms: [room, ...otherRooms], creepsByRole: {'builder.remote': builders}, map: {describeExits: () => exits}};
	globalThis.Memory = {rooms: enemies};

	return new SpawnRole().getSpawnOptions(room);
}

const spawn = parameters => options(parameters).map(option => option.creepRole);

test('no defenders for an unwinnable fight if safe mode is available', () => {
	for (const level of [3, 4]) assert.deepEqual(spawn({level, energy: 20_000}), []);
});

test('unwinnable without usable safe mode: no defenders, builders are saved', () => {
	const unusable = [{cooldown: 1000}, {cooldown: 1000, sealed: true}, {charges: 0}, {upgradeBlocked: 100}, {otherRooms: [ownRoom('W2N2', {safeMode: 100})]}];
	for (const parameters of unusable) {
		for (const level of [3, 4]) assert.deepEqual(spawn({level, energy: 20_000, ...parameters}), ['builder.remote']);
	}
});

test('at most 2 saved builders per room are alive', () => {
	const saved = savedFrom => ({memory: {savedFrom}});
	assert.deepEqual(spawn({charges: 0, builders: [saved('W1N1'), saved('W3N3'), saved()]}), ['builder.remote']);
	assert.deepEqual(spawn({charges: 0, builders: [saved('W1N1'), saved('W1N1')]}), []);
});

test('saved builders go to another room of ours, one without a spawn first', () => {
	const otherRooms = [ownRoom('W2N2'), ownRoom('W3N3', {spawns: 0})];
	const [option] = options({charges: 0, otherRooms, exits: {1: 'W1N2'}});
	assert.equal(option.priority, 5);
	assert.deepEqual(new SpawnRole().getCreepMemory({name: 'W1N1'}, option), {
		role: 'builder.remote',
		targetRoom: 'W3N3',
		shelterRoom: undefined,
		savedFrom: 'W1N1',
	});

	const enemies = {W3N3: {enemies: {safe: false}}};
	assert.equal(options({charges: 0, otherRooms, enemies})[0].targetRoom, 'W2N2');
});

test('without another safe room of ours, saved builders wait in an adjacent room', () => {
	intel = {claimed: {claimed: true}, keepers: {lairs: {a: {}}}};
	const exits = {1: 'claimed', 3: 'W0N9', 5: 'keepers', 7: 'hostile'};
	const enemies = {hostile: {enemies: {safe: false}}, W2N2: {enemies: {safe: false}}};

	const [option] = options({charges: 0, exits: {...exits, 9: 'free'}, enemies});
	assert.equal(option.targetRoom, 'W1N1');
	assert.equal(option.shelterRoom, 'free');

	assert.deepEqual(spawn({charges: 0, exits, enemies}), []);
});

test('active safe mode: no defenders for an unwinnable fight', () => {
	for (const level of [3, 4]) {
		assert.deepEqual(spawn({level, safeMode: 5000, cooldown: 35_000}), []);
		assert.deepEqual(spawn({level, safeMode: 200, cooldown: 30_200}), ['builder.remote']);
		assert.deepEqual(spawn({level, winnable: true, safeMode: 200, cooldown: 30_200}), ['brawler']);
	}
});

test('winnable fight: brawler if unsealed, guardian if sealed', () => {
	for (const cooldown of [undefined, 1000]) {
		assert.deepEqual(spawn({winnable: true, cooldown}), ['brawler']);
		assert.deepEqual(spawn({winnable: true, sealed: true, cooldown}), ['guardian']);
	}
});

test('unsealed: at most 2 home brawlers, remote ones do not count', () => {
	const home = brawler('W1N1');
	const remote = brawler('W3N3');
	assert.deepEqual(spawn({winnable: true, brawlers: [home, home]}), []);
	assert.deepEqual(spawn({winnable: true, brawlers: [home, remote, remote]}), ['brawler']);
});
