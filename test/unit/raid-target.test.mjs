import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

Object.assign(globalThis, {
	STRUCTURE_TOWER: 'tower',
	FIND_SOURCES: 'sources',
	FIND_CONSTRUCTION_SITES: 'allSites',
	FIND_DEPOSITS: 'deposits',
	FIND_MY_CONSTRUCTION_SITES: 'sites',
	STRUCTURE_CONTROLLER: 'controller',
	STRUCTURE_INVADER_CORE: 'invaderCore',
	STRUCTURE_KEEPER_LAIR: 'keeperLair',
	STRUCTURE_PORTAL: 'portal',
	STRUCTURE_POWER_BANK: 'powerBank',
	TERRAIN_MASK_WALL: 1,
	TERRAIN_MASK_SWAMP: 2,
	Room: {Terrain: class {
		get() {
			return 0;
		}
	}},
	CONTROLLER_DOWNGRADE:{1: 20_000, 2: 10_000, 3: 20_000, 4: 40_000, 5: 80_000},
	STRUCTURE_SPAWN: 'spawn',
	HEAL: 'heal',
	HEAL_POWER: 12,
	RANGED_HEAL_POWER: 4,
	TOWER_POWER_ATTACK: 600,
	RoomPosition: class {
		constructor(x, y, roomName) {
			Object.assign(this, {x, y, roomName});
		}
	},
	Memory: {rooms: {}, strategy: {}},
	Game: {
		time: 100_000,
		cpu: {bucket: 10_000, limit: 20},
		rooms: {},
		myRooms: [],
		map: {
			getRoomStatus: roomName => ({status: ['novice', 'respawn'].includes(roomName) ? roomName : 'normal'}),
			describeExits: () => ({}),
		},
	},
	_: {
		map: (list, iteratee) => list.map(item => iteratee(item)),
		groupBy: () => ({}),
		first: list => list?.[0],
	},
});

const settings = {allowRaiding: false, avoidedRooms: ['avoided'], roomIntelCacheDuration: 0};
const segments = new Map();
const hivemind = {
	settings: {get: key => settings[key]},
	relations: {isAlly: userName => userName === 'friend', isNpc: () => false},
	segmentMemory: {
		isReady: () => true,
		has: key => segments.has(key),
		set: (key, value) => segments.set(key, value),
		get: key => segments.get(key),
	},
	hasIntervalPassed: () => true,
	log: () => ({debug() {}, info: (...args) => logged.push(args.join(' '))}),
};
const logged = [];

function ownRoom(name, {body = ['heal', 'heal'], enemyStrength = 0, safeMode, spawns = 1, energy = 50_000} = {}) {
	return {
		name,
		body,
		controller: {level: 6, safeMode},
		defense: {getEnemyStrength: () => enemyStrength},
		structuresByType: {spawn: Array.from({length: spawns}, () => ({}))},
		storage: {},
		getEffectiveAvailableEnergy: () => energy,
	};
}

Game.myRooms = [ownRoom('base')];

let cpuAverage = 10;
// Paths by `spawnRoom>target`: length and rooms in between. Missing means incomplete.
let paths = {};
const navMesh = {
	findPath(start, end) {
		const path = paths[start.roomName + '>' + end.roomName];
		if (!path) return {incomplete: true};

		return {incomplete: false, length: path.length, path: [start.roomName, ...path.via ?? [], end.roomName].map(roomName => ({roomName}))};
	},
};

const distances = {far: 3, distant: 6};
const knownRooms = [];
const roomStatus = {
	hasRoom: () => false,
	getDistanceToOrigin: roomName => distances[roomName] ?? 1,
	getAllKnownRooms: () => knownRooms,
};
// `boss` owns an RCL 8 room, we only have RCL 6. `stranger` has no known rooms.
const ownedRooms = {player: ['home'], friend: ['home'], boss: ['boss-home']};
const playerIntel = {get: userName => ({getAllOwnedRooms: () => ownedRooms[userName] ?? []})};
const container = {get: key => ({RoomStatus: roomStatus, NavMesh: navMesh}[key] ?? playerIntel)};

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	const allStubs = {
		hivemind: {default: hivemind},
		'settings-manager': {default: hivemind.settings},
		'utils/container': {default: container},
		'utils/account': {getUsername: () => 'me'},
		'utils/cache': {default: {inHeap: (key, maxAge, generate) => generate()}},
		...stubs,
	};
	new Function('require', 'module', 'exports', outputText)(name => allStubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

const roomIntel = load('../../src/room-intel.ts', {
	'utils/nav-mesh': {default: class {
		generateForRoom() {}
	}},
	'utils/cost-matrix': {markBuildings() {}},
	'utils/packrat': {packCoordList: () => ''},
});
const provocation = load('../../src/utils/provocation.ts', {'room-intel': roomIntel});
const {default: RaidProcess, scoreRaidTarget, planRaid} = load('../../src/process/strategy/raid.ts', {
	'room-intel': roomIntel,
	'utils/provocation': provocation,
	'room-defense': {ENEMY_STRENGTH_NORMAL: 2},
	'utils/stats': {default: {getStat: () => cpuAverage}},
	'spawn-role/squad': {default: class {
		getBlinkyCreepBody(room) {
			return room.body;
		}
	}},
});

function scan(roomName, {owner = 'player', level = 3, towers = 0, safeMode, ticksToDowngrade = 20_000} = {}) {
	Game.rooms[roomName] = {
		name: roomName,
		controller: {owner: {username: owner}, level, safeMode, ticksToDowngrade},
		structuresByType: {tower: Array.from({length: towers}, (value, i) => ({id: 'tower' + i, pos: {x: i, y: 1}}))},
		minerals: [],
		find: () => [],
	};
	roomIntel.getRoomIntel(roomName).gatherIntel();
}

scan('home', {level: 4});
scan('boss-home', {level: 8});

function score(roomName, options) {
	scan(roomName, options);
	return scoreRaidTarget(roomName);
}

test('a room of a weaker player is a target', () => {
	assert.equal(score('target'), 15);
});

for (const [name, roomName, options] of [
	['an ally', 'target', {owner: 'friend'}],
	['a stronger player', 'target', {owner: 'boss'}],
	['a player without known RCL', 'target', {owner: 'stranger'}],
	['a novice room', 'novice'],
	['a respawn room', 'respawn'],
	['an avoided room', 'avoided'],
	['a room at distance 6', 'distant'],
	['an RCL 5 room', 'target', {level: 5}],
	['3 towers', 'target', {towers: 3}],
	['active safe mode', 'target', {safeMode: 100}],
]) {
	test('no target: ' + name, () => {
		assert.equal(score(roomName, options), null);
	});
}

test('no target: unknown tower count', () => {
	scan('old-format');
	delete segments.get('intel:old-format').structures.tower;
	assert.equal(scoreRaidTarget('old-format'), null);
});

test('no target: old intel', () => {
	scan('stale');
	Game.time += 20_001;
	assert.equal(scoreRaidTarget('stale'), null);
});

test('towers and distance lower the score, an inactive owner raises it', () => {
	assert.ok(score('target', {towers: 1}) < score('target'));
	assert.ok(score('far') < score('target'));
	assert.ok(score('target', {ticksToDowngrade: 5000}) > score('target'));
});

test('a later scan updates the tower list', () => {
	for (const towers of [0, 1, 0]) {
		Game.time++;
		scan('rebuilt', {towers});
		assert.equal(roomIntel.getRoomIntel('rebuilt').getTowerCount(), towers);
	}
});

test('old intel of an active owner does not get the inactive bonus', () => {
	const fresh = score('active');
	Game.time += 10_000;
	assert.equal(scoreRaidTarget('active'), fresh - 10);
});

test('raid targets and plan are only written while raiding is allowed', () => {
	scan('target');
	knownRooms.push('target');
	paths = {'base>target': {length: 60}};
	logged.length = 0;
	new RaidProcess({}).run();
	assert.deepEqual(Memory.strategy, {});
	assert.deepEqual(logged, []);

	settings.allowRaiding = true;
	Memory.squads = {};
	new RaidProcess({}).run();
	assert.deepEqual(Memory.strategy.raidTargets, [{roomName: 'target', score: 15}]);
	assert.deepEqual(Memory.squads, {});
});

test('an unchanged plan is logged once', () => {
	const plans = () => logged.filter(line => /^(Raid plan|No raid):/.test(line));
	delete Memory.strategy.raidPlan;
	logged.length = 0;
	new RaidProcess({}).run();
	new RaidProcess({}).run();
	assert.deepEqual(plans(), ['Raid plan: target score: 15 spawn room: base units: 3 body: heal,heal path length: 60']);

	paths = {};
	new RaidProcess({}).run();
	new RaidProcess({}).run();
	assert.deepEqual(plans().slice(1), ['No raid: target: no complete path']);
});

function plan({rooms = [ownRoom('base')], targets = ['target'], via, towers = 0, expand, cpu = 10, bucket = 10_000} = {}) {
	scan('target', {towers});
	Game.myRooms = rooms;
	Memory.strategy = {expand};
	cpuAverage = cpu;
	Game.cpu.bucket = bucket;
	if (via) paths['base>target'] = {length: 60, via};
	return planRaid(targets.map(roomName => ({roomName, score: 0})));
}

test('a weak neighbour is raided from the nearest suitable room', () => {
	paths = {'base>target': {length: 90}, 'near>target': {length: 40}, 'poor>target': {length: 10}};
	const result = plan({rooms: [ownRoom('base'), ownRoom('near'), ownRoom('poor', {energy: 100})]});
	assert.deepEqual(result, {roomName: 'target', score: 0, spawnRoom: 'near', unitCount: 3, body: ['heal', 'heal'], pathLength: 40});
});

for (const [name, options, reason] of [
	['own room under attack', {rooms: [ownRoom('base'), ownRoom('other', {enemyStrength: 2})]}, 'own room under attack'],
	['own safe mode active', {rooms: [ownRoom('base', {safeMode: 100})]}, 'own safe mode active'],
	['expansion running', {expand: {currentTarget: {roomName: 'new'}}}, 'expansion running'],
	['CPU too high', {cpu: 17}, 'average CPU too high'],
	['CPU unknown', {cpu: null}, 'average CPU unknown'],
	['low bucket', {bucket: 7999}, 'bucket too low'],
	['no spawn', {rooms: [ownRoom('base', {spawns: 0})]}, 'no room with a spawn, a storage and enough energy'],
	['not enough energy', {rooms: [ownRoom('base', {energy: 39_999})]}, 'no room with a spawn, a storage and enough energy'],
	['no complete path', {rooms: [ownRoom('cut-off')]}, 'target: no complete path'],
	['path through another player\'s room', {via: ['boss-home']}, 'target: path through a blocked room'],
	['more tower damage than healing', {towers: 1}, 'target: more tower damage than healing'],
]) {
	test('no raid plan: ' + name, () => {
		paths = {'base>target': {length: 60}};
		assert.deepEqual(plan(options), {reason});
	});
}

test('enough healing makes up for a tower', () => {
	paths = {'base>target': {length: 60}};
	const rooms = [ownRoom('base', {body: Array.from({length: 30}, () => 'heal')})];
	assert.equal(plan({rooms, towers: 1}).spawnRoom, 'base');
});

test('the next target is used if the best one is not possible', () => {
	scan('second');
	paths = {'base>second': {length: 60}};
	assert.equal(plan({targets: ['target', 'second']}).roomName, 'second');
});
