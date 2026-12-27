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
	TOWER_ENERGY_COST: 10,
	RESOURCE_ENERGY: 'energy',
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
		sum: (list, iteratee) => list.reduce((total, item) => total + iteratee(item), 0),
	},
});

const settings = {allowRaiding: false, raidDryRun: true,avoidedRooms: ['avoided'], roomIntelCacheDuration: 0};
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
let squadManager;
const container = {get: key => ({RoomStatus: roomStatus, NavMesh: navMesh, SquadManager: squadManager}[key] ?? playerIntel)};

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
const {default: Squad} = load('../../src/squad.ts', {'utils/serialization': {encodePosition: pos => pos.roomName}});
const {default: SquadManager} = load('../../src/manager.squad.ts', {'utils/cache': {default: {inObject: (object, key, maxAge, generate) => generate()}}});
squadManager = new SquadManager(Squad);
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
		// Skips the blocker intel, raiding does not use it.
		isMine: () => true,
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

const notifications = [];
Game.notify = message => notifications.push(message);
Game.map.getRoomLinearDistance = (from, to) => (to === 'near' ? 1 : 5);

function raidCreep(name, {roomName = 'base', spawning = false, ticksToLive = 1000, heal = 48, damage = 60, health = 2000} = {}) {
	return {
		name,
		spawning,
		ticksToLive,
		pos: {roomName},
		body: [],
		getHealCapacity: () => heal,
		getDamageCapacity: () => damage,
		getEffectiveHealth: () => health,
	};
}

function setCreeps(...creeps) {
	Game.creepsBySquad = {raid: {blinky: Object.fromEntries(creeps.map(creep => [creep.name, creep]))}};
}

function squadCreeps(options) {
	return ['a', 'b', 'c'].map(name => raidCreep(name, options));
}

const run = () => new RaidProcess({}).run();

/** Resets the world and starts gathering a raid on `target`. */
function gather() {
	Object.assign(settings, {allowRaiding: true, raidDryRun: false});
	Object.assign(Game, {time: Game.time + 1, myRooms: [ownRoom('base')]});
	Game.cpu.bucket = 10_000;
	cpuAverage = 10;
	Memory.strategy = {};
	Memory.squads = {};
	paths = {'base>target': {length: 60}};
	knownRooms.splice(0, knownRooms.length, 'target');
	scan('target');
	setCreeps();
	notifications.length = 0;
	run();
	assert.equal(Memory.strategy.raid?.phase, 'gather');
}

/** Gathers and launches, then moves the squad into the target room. */
function launch() {
	gather();
	setCreeps(...squadCreeps());
	run();
	assert.equal(Memory.strategy.raid.phase, 'raid');
	setCreeps(...squadCreeps({roomName: 'target'}));
	Object.assign(Game.rooms.target, {enemyCreeps: {}, isMine: () => false});
	Game.rooms.target.structuresByType.spawn = [{}];
}

test('a dry run does not create a squad', () => {
	gather();
	Memory.strategy = {};
	Memory.squads = {};
	settings.raidDryRun = true;
	logged.length = 0;
	run();
	assert.ok(logged.some(line => line.startsWith('Raid plan:')));
	assert.deepEqual(Memory.squads, {});
	assert.equal(Memory.strategy.raid, undefined);
});

test('a raid squad gathers without a target', () => {
	gather();
	assert.deepEqual(Memory.squads.raid, {composition: {blinky: 3}, spawnRoom: 'base'});
	assert.equal(Memory.strategy.raid.target, 'target');
});

test('no launch while a unit is missing, spawning or away', () => {
	gather();
	for (const creeps of [
		squadCreeps().slice(1),
		[...squadCreeps().slice(1), raidCreep('a', {spawning: true})],
		[...squadCreeps().slice(1), raidCreep('a', {roomName: 'other'})],
	]) {
		setCreeps(...creeps);
		run();
		assert.equal(Memory.strategy.raid.phase, 'gather');
	}
});

test('a low bucket or low spawn room energy does not disband a gathering squad', () => {
	gather();
	setCreeps(...squadCreeps());
	Game.cpu.bucket = 100;
	Game.myRooms = [ownRoom('base', {energy: 100})];
	run();
	assert.equal(Memory.strategy.raid.phase, 'gather');
	assert.equal(Memory.squads.raid.composition.blinky, 3);
});

test('launching sets the target and stops spawning', () => {
	launch();
	assert.deepEqual(Memory.squads.raid, {composition: {}, spawnRoom: null, targetPos: 'target'});
	assert.equal(notifications.length, 1);
});

for (const [reason, change] of [
	['settings changed', () => (settings.raidDryRun = true)],
	['settings changed', () => (settings.allowRaiding = false)],
	['target no longer possible', () => scan('target', {safeMode: 100})],
	['no complete path', () => (paths = {})],
	['more tower damage than healing', () => scan('target', {towers: 1})],
	['own room under attack', () => Game.myRooms.push(ownRoom('other', {enemyStrength: 2}))],
	['own safe mode active', () => Game.myRooms.push(ownRoom('other', {safeMode: 100}))],
	['expansion running', () => (Memory.strategy.expand = {currentTarget: {roomName: 'new'}})],
	['spawn room lost', () => (Game.myRooms = [])],
	['gathering took too long', () => (Game.time += 1500)],
]) {
	test('gathering is abandoned: ' + reason, () => {
		gather();
		Game.time++;
		change();
		run();
		assert.equal(Memory.strategy.raid, undefined);
		assert.equal(Memory.squads.raid.spawnRoom, null);
		assert.deepEqual(Memory.squads.raid.composition, {});
		assert.equal(Memory.strategy.raidCooldowns.target, Game.time + 20_000);
		assert.ok(notifications[0].includes('Retreat reason: ' + reason), notifications[0]);
	});
}

const room = () => Game.rooms.target;

for (const [reason, change] of [
	['settings changed', () => (settings.allowRaiding = false)],
	['settings changed', () => (settings.raidDryRun = true)],
	['own room under attack', () => Game.myRooms.push(ownRoom('other', {enemyStrength: 2}))],
	['own safe mode active', () => Game.myRooms.push(ownRoom('other', {safeMode: 100}))],
	['half of the squad lost', () => setCreeps(raidCreep('a', {roomName: 'target'}))],
	['safe mode in target room', () => (room().controller.safeMode = 100)],
	['target has no owner', () => delete room().controller.owner],
	['target belongs to us or an ally', () => (room().controller.my = true)],
	['target belongs to us or an ally', () => (room().controller.owner.username = 'friend')],
	['target owner must not be provoked', () => (room().controller.owner.username = 'boss')],
	['more tower damage than healing', () => (room().structuresByType.tower = [{store: {energy: 10}}])],
	['losing the fight', () => (room().enemyCreeps = {player: [raidCreep('enemy', {damage: 600, health: 5000})]})],
]) {
	test('the squad retreats: ' + reason, () => {
		launch();
		change();
		run();
		assert.equal(Memory.strategy.raid.phase, 'retreat');
		assert.equal(Memory.strategy.raid.reason, reason);
		assert.equal(Memory.squads.raid.targetPos, 'base');
	});
}

test('the squad stays for empty towers, weak enemies and creeps dying of old age', () => {
	launch();
	room().structuresByType.tower = [{store: {energy: 9}}];
	room().enemyCreeps = {player: [raidCreep('enemy', {damage: 200, health: 100})]};
	setCreeps(raidCreep('a', {roomName: 'target', ticksToLive: 1}), ...squadCreeps({roomName: 'target'}).slice(1));
	run();
	Game.time++;
	setCreeps(...squadCreeps({roomName: 'target'}).slice(1));
	run();
	assert.equal(Memory.strategy.raid.phase, 'raid');
	assert.equal(Memory.strategy.raid.lost, 0);
});

test('a retreat goes to the nearest own room and ends once everyone is home', () => {
	launch();
	settings.allowRaiding = false;
	Game.myRooms = [ownRoom('far'), ownRoom('near')];
	run();
	assert.equal(Memory.squads.raid.targetPos, 'near');

	settings.allowRaiding = true;
	run();
	assert.equal(Memory.strategy.raid.phase, 'retreat');

	setCreeps(...squadCreeps({roomName: 'near'}));
	run();
	assert.equal(Memory.strategy.raid, undefined);
	assert.equal(Memory.squads.raid.targetPos, undefined);
});

test('destroyed spawns are reported once the squad has expired', () => {
	launch();
	room().structuresByType.spawn = [];
	run();
	Game.time += 1000;
	setCreeps();
	run();
	assert.equal(Memory.strategy.raid, undefined);
	assert.ok(notifications[1].includes('destroyed: yes') && notifications[1].includes('lost: 0'), notifications[1]);
});

test('only one raid runs, and a target on cooldown is skipped', () => {
	gather();
	const {start} = Memory.strategy.raid;
	Game.time++;
	run();
	assert.equal(Memory.strategy.raid.start, start);

	Memory.strategy = {raidCooldowns: {target: Game.time + 1, old: Game.time}};
	Memory.squads = {};
	run();
	assert.equal(Memory.strategy.raid, undefined);
	assert.deepEqual(Memory.strategy.raidCooldowns, {target: Game.time + 1});

	Memory.strategy = {};
	Memory.squads = {raid: {composition: {}}};
	run();
	assert.equal(Memory.strategy.raid, undefined);
});
