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
		size: list => list.length,
		each: (object, iteratee) => Object.entries(object).every(([key, value]) => iteratee(value, key) !== false),
	},
});

const hivemind = {
	settings: {get: () => ['W1N1']},
	relations: {isAlly: () => false, isNpc: userName => userName === 'Invader'},
	segmentMemory: {isReady: () => true},
};
let combatManager;

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

// `boss` owns an RCL 8 room, we only have RCL 6.
Object.assign(globalThis, {Game: {time: 100, myRooms: [{controller: {level: 6}}], operationsByType: {mining: {}}, creepsByRole: {}}});
const rooms = {boss: ['W5N5'], player: ['W6N6'], rival: ['W6N6']};
Memory.strongerPlayers = {rival: 1};
const playerIntel = {get: userName => ({getAllOwnedRooms: () => rooms[userName] ?? []})};
const provocation = load('../../src/utils/provocation.ts', {
	hivemind: {default: hivemind},
	'utils/cache': {default: {inHeap: (key, maxAge, generate) => generate()}},
	'utils/container': {default: {get: () => playerIntel}},
	'utils/account': {getUsername: () => 'me'},
	'room-intel': {getRoomIntel: roomName => ({getRcl: () => (roomName === 'W5N5' ? 8 : 6)})},
});

const {default: CombatManager} = load('../../src/creep/combat-manager.ts', {
	hivemind: {default: hivemind},
	'utils/provocation': provocation,
});
const {default: BrawlerRole} = load('../../src/role/brawler.ts', {
	hivemind: {default: hivemind},
	'utils/provocation': provocation,
	'utils/container': {default: {get: () => combatManager}},
	'utils/serialization': {decodePosition: () => ({roomName: 'W9N9'})},
});

const creepWith = (name, username, ...parts) => ({
	name,
	owner: {username},
	body: parts.map(type => ({type})),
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
function attacker(roomName, enemies, nearbyStructures = [], isMine = false) {
	const calls = [];
	const enemyCreeps = {};
	for (const enemy of enemies) (enemyCreeps[enemy.owner.username] ||= []).push(enemy);

	return {
		calls,
		room: {name: roomName, isMine: () => isMine, enemyCreeps},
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

const bossWorker = creepWith('bossWorker', 'boss', 'work');
const bossClaimer = creepWith('bossClaimer', 'boss', 'claim');
const bossMelee = creepWith('bossMelee', 'boss', 'attack');
const bossTower = {name: 'bossTower', hits: 1, owner: {username: 'boss'}};
const boosted = creepWith('boosted', 'newcomer', 'work');
boosted.body[0].boost = 'UH';

const names = creep => new CombatManager().getNearbyTargets(creep).map(target => target.name).sort();

test('nothing of stronger players is a target outside our rooms', () => {
	const creep = attacker('W2N2', [bossWorker, bossClaimer, bossMelee, boosted, worker], [bossTower]);
	assert.deepEqual(names(creep), ['worker']);
});

// Unknown, remembered and higher-RCL player.
for (const userName of ['stranger', 'rival', 'boss']) {
	const theirs = [creepWith('theirWorker', userName, 'work'), creepWith('theirMelee', userName, 'attack')];
	const theirTower = {name: 'theirTower', hits: 1, owner: {username: userName}};

	for (const roomName of ['W1N1', 'W2N2']) {
		test(`nothing of ${userName} is a target in ${roomName}`, () => {
			assert.deepEqual(names(attacker(roomName, theirs, [theirTower])), []);
		});
	}

	test(`everything of ${userName} is a target in our rooms`, () => {
		assert.deepEqual(names(attacker('W2N2', theirs, [theirTower], true)), ['theirMelee', 'theirTower', 'theirWorker']);
	});
}

test('only invaders are targets while segment memory is not ready', () => {
	hivemind.segmentMemory.isReady = () => false;
	assert.deepEqual(names(attacker('W2N2', [invader, worker, melee, bossWorker], structures)), ['core', 'invader', 'road']);
	hivemind.segmentMemory.isReady = () => true;
});

test('everything of stronger players is a target in our rooms', () => {
	const creep = attacker('W2N2', [bossWorker, bossMelee, boosted], [bossTower], true);
	assert.deepEqual(names(creep), ['boosted', 'bossMelee', 'bossTower', 'bossWorker']);
});

test('no mass attack while a stronger player is in range', () => {
	const manager = new CombatManager();
	manager.getMostValuableTarget = (creep, targets) => targets[0];
	const creep = attacker('W2N2', [melee, ranged, bossWorker]);
	manager.manageCombatActions(creep);
	assert.deepEqual(creep.calls, ['rangedAttack']);
});

for (const [isMine, move] of [[false, 'interRoomTravel'], [true, 'performKitingMovement']]) {
	test(`brawler uses ${move} with a stronger player present, own room: ${isMine}`, () => {
		const creep = attacker('W2N2', [bossMelee], [], isMine);
		creep.memory = {target: 'W9N9'};
		creep.pos.roomName = 'W2N2';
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

const {default: BrawlerSpawnRole} = load('../../src/spawn-role/brawler.ts', {
	'utils/serialization': {encodePosition: position => position.roomName},
	'utils/cache': {default: {fromHeap: () => undefined}},
	'utils/provocation': {isReservedByStrongerPlayer: () => false},
});

for (const [strongPlayer, count] of [[true, 0], [false, 1]]) {
	test(`${count} remote defense spawn options with strongPlayer: ${strongPlayer}`, () => {
		globalThis.RoomPosition = class {
			constructor(x, y, roomName) {
				this.roomName = roomName;
			}
		};
		Memory.rooms = {W3N3: {enemies: {strongPlayer, expires: 200}}};
		Game.operationsByType.mining['mine:W4N4'] = {
			isUnderAttack: () => true,
			hasInvaderCore: () => false,
			isPathBlocked: () => false,
			isProfitable: () => true,
			getTotalEnemyData: () => ({}),
			getDefenseTarget: () => ({roomName: 'W4N4'}),
			getRoomsOnPath: () => ['W3N3', 'W4N4'],
		};
		const spawnRole = new BrawlerSpawnRole();
		spawnRole.isActivelyUsedSource = () => true;
		spawnRole.getDefenseCreepSize = () => 1;
		const options = [];
		spawnRole.getRemoteDefenseSpawnOptions({
			memory: {},
			getRemoteHarvestSourcePositions: () => [{roomName: 'W4N4'}],
			getEffectiveAvailableEnergy: () => 10_000,
		}, options);
		assert.equal(options.length, count);
	});
}
