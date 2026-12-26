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
	Memory: {rooms: {}, strategy: {}},
	Game: {
		time: 100_000,
		cpu: {bucket: 10_000},
		rooms: {},
		myRooms: [{controller: {level: 6}}],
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
	log: () => ({debug() {}, info() {}}),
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
const container = {get: key => (key === 'RoomStatus' ? roomStatus : playerIntel)};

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
const {default: RaidProcess, scoreRaidTarget} = load('../../src/process/strategy/raid.ts', {
	'room-intel': roomIntel,
	'utils/provocation': provocation,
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

test('raid targets are only written while raiding is allowed', () => {
	scan('target');
	knownRooms.push('target');
	new RaidProcess({}).run();
	assert.equal(Memory.strategy.raidTargets, undefined);

	settings.allowRaiding = true;
	new RaidProcess({}).run();
	assert.deepEqual(Memory.strategy.raidTargets, [{roomName: 'target', score: 15}]);
});
