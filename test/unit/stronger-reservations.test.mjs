import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

Object.assign(globalThis, {
	OK: 0,
	ATTACK: 'attack',
	RoomPosition: class {
		constructor(x, y, roomName) {
			this.roomName = roomName;
		}
	},
	MOVE: 'move',
	CLAIM: 'claim',
	BODYPART_COST: {move: 50, claim: 600},
	CREEP_LIFE_TIME: 1500,
	CREEP_CLAIM_LIFE_TIME: 600,
	CREEP_SPAWN_TIME: 3,
	CONTROLLER_RESERVE_MAX: 5000,
	StructureController: class {},
	Memory: {rooms: {}},
	STRUCTURE_KEEPER_LAIR: 'keeperLair',
	_: {
		filter: (object, predicate) => Object.values(object).filter(predicate),
		sample: list => list[0],
		size: list => list?.length ?? 0,
		sum: (list, iteratee) => list.reduce((total, item) => total + iteratee(item), 0),
	},
});

let memoryReady = true;
let avoidedRooms = [];
const owners = {};
const hivemind = {
	relations: {isAlly: userName => userName === 'friend', isNpc: userName => userName === 'Invader'},
	segmentMemory: {isReady: () => memoryReady},
	settings: {get: () => avoidedRooms},
};

// `boss` owns an RCL 8 room, we only have RCL 6.
globalThis.Game = {time: 100, gcl: {level: 2}, rooms: {}, myRooms: [{controller: {level: 6}}], creepsByRole: {}, cpu: {getUsed: () => 0}};
const ownedRooms = {boss: ['W8N8'], friend: ['W8N8'], me: ['W8N8'], player: ['W6N6'], rival: ['W6N6']};
const reservers = {strong: 'boss', unknown: 'stranger', remembered: 'rival',weak: 'player', invader: 'Invader', ally: 'friend', own: 'me', free: null};
const getRoomIntel = roomName => {
	assert.ok(memoryReady, 'room intel is not available');
	return {
		getRcl: () => (roomName === 'W8N8' ? 8 : 6),
		// No ticks left: the intel is older than the reservation.
		getReservationStatus: () => (reservers[roomName] ? {username: reservers[roomName], ticksToEnd: 0} : null),
		isOwned: () => roomName in owners,
		getOwner: () => owners[roomName],
		isClaimed: () => Boolean(reservers[roomName]),
		getStructures: () => [],
		isClaimable: () => true,
		getControllerReservePositionCount: () => 1,
		getControllerPosition: () => roomName,
	};
};

function load(path, stubs = {}) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	const allStubs = {
		hivemind: {default: hivemind},
		'room-intel': {getRoomIntel},
		'utils/account': {getUsername: () => 'me'},
		...stubs,
	};
	new Function('require', 'module', 'exports', outputText)(name => allStubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

const provocation = load('../../src/utils/provocation.ts', {
	'utils/cache': {default: {inHeap: (key, maxAge, generate) => generate()}},
	'utils/container': {default: {get: () => ({get: userName => ({getAllOwnedRooms: () => ownedRooms[userName] ?? []})})}},
});
const stubs = {'utils/provocation': provocation};
const {default: ClaimerRole} = load('../../src/role/claimer.ts', {...stubs, 'utils/container': {default: {get: () => null}}});
const {default: BrawlerRole} = load('../../src/role/brawler.ts', {...stubs, 'utils/container': {default: {get: () => null}}});
const unreachable = new Set();
const cacheStub = {default: {fromHeap: key => unreachable.has(key)}};
const {default: RemoteMiningSpawnRole} = load('../../src/spawn-role/remote-mining.ts', {
	...stubs,
	'utils/cache': cacheStub,
	'utils/serialization': {encodePosition: position => position},
});
const {default: ExpandProcess} = load('../../src/process/strategy/expand.ts', {
	...stubs,
	'settings-manager': {default: {get: key => (key === 'maxExpansionCpuPerTick' ? 10 : null)}},
});

test('only reservations of stronger players count', () => {
	for (const roomName of Object.keys(reservers)) {
		assert.equal(provocation.isReservedByStrongerPlayer(roomName), ['strong', 'unknown', 'remembered'].includes(roomName), roomName);
	}
});

test('nothing counts while segment memory is not ready', () => {
	memoryReady = false;
	assert.equal(provocation.isReservedByStrongerPlayer('strong'), false);
	memoryReady = true;
});

for (const [roomName, count] of [['strong', 0], ['weak', 1], ['invader', 1]]) {
	test(`${count} claimer spawn options for a room with a ${roomName} reservation`, () => {
		Game.operationsByType = {mining: {['mine:' + roomName]: {getPaths: () => [], getRoomsOnPath: () => [roomName]}}};
		Memory.rooms[roomName] = {};
		const spawnRole = new RemoteMiningSpawnRole();
		spawnRole.getClaimerCreepBody = () => ['claim', 'claim', 'move', 'move'];
		const options = [];
		spawnRole.addClaimerSpawnOptions({energyCapacityAvailable: 1300}, options, {roomName});
		assert.equal(options.length, count);
	});
}

test('an unreachable controller gets no claimer', () => {
	Game.operationsByType = {mining: {'mine:weak': {getPaths: () => [], getRoomsOnPath: () => ['weak']}}};
	Memory.rooms.weak = {};
	const spawnRole = new RemoteMiningSpawnRole();
	spawnRole.getClaimerCreepBody = () => ['claim', 'claim', 'move', 'move'];
	const options = [];
	// The stubbed controller position is the room name.
	unreachable.add('unreachable:weak');
	spawnRole.addClaimerSpawnOptions({energyCapacityAvailable: 1300}, options, {roomName: 'weak'});
	unreachable.clear();

	assert.deepEqual(options, []);
});

function creepFacing(reserver) {
	const calls = [];
	const controller = Object.assign(new StructureController(), {reservation: {username: reserver, ticksToEnd: 100}});
	return {
		calls,
		controller,
		memory: {squadName: 'squad'},
		room: {controller, memory: {}, enemyCreeps: {}, isMine: () => false},
		whenInRange: (range, target, callback) => callback(),
		attackController: () => calls.push('attackController'),
		claimController: () => calls.push('claimController'),
		reserveController: () => calls.push('reserveController'),
	};
}

const attacks = {
	performReserve: creep => new ClaimerRole().performReserve(creep),
	performClaim: creep => new ClaimerRole().performClaim(creep),
	attackMilitaryTarget(creep) {
		const brawler = new BrawlerRole();
		brawler.squadManager = {getSquad: () => ({getTarget: () => ({getRangeTo: () => 0})})};
		brawler.attackMilitaryTarget(creep, creep.controller);
	},
};

for (const [name, attack] of Object.entries(attacks)) {
	for (const [reserver, ready, calls] of [['boss', true, []], ['stranger', true, []], ['rival', true, []],['player', true, ['attackController']], ['player', false, []]]) {
		test(`${name} on a reservation of ${reserver}, memory ready: ${ready}`, () => {
			memoryReady = ready;
			const creep = creepFacing(reserver);
			attack(creep);
			assert.deepEqual(creep.calls, calls);
			memoryReady = true;
		});
	}
}

Memory.strongerPlayers = {rival: 1};

for (const name of ['performClaim', 'attackMilitaryTarget']) {
	for (const [owner, calls] of [['boss', []], ['stranger', []], ['rival', []], ['player', ['attackController']]]) {
		test(`${name} on a controller owned by ${owner}`, () => {
			const creep = creepFacing(null);
			Object.assign(creep.controller, {owner: {username: owner}, reservation: undefined});
			// The brawler stops here if `attackController` succeeds.
			creep.attackController = () => {
				creep.calls.push('attackController');
				return OK;
			};

			attacks[name](creep);
			assert.deepEqual(creep.calls, calls);
		});
	}
}

const {default: BrawlerSpawnRole} = load('../../src/spawn-role/brawler.ts', {
	...stubs,
	'utils/cache': cacheStub,
	'utils/serialization': {encodePosition: position => position.roomName},
});

for (const [path, count] of [[['strong', 'weak'], 0], [['weak'], 1]]) {
	test(`${count} brawler and claimer spawn options with path ${path.join(', ')}`, () => {
		Memory.rooms = {weak: {}};
		Game.operationsByType = {mining: {'mine:weak': {
			isUnderAttack: () => true,
			hasInvaderCore: () => false,
			isPathBlocked: () => false,
			isProfitable: () => true,
			getTotalEnemyData: () => ({}),
			getDefenseTarget: () => ({roomName: 'weak'}),
			getPaths: () => [],
			getRoomsOnPath: () => path,
		}}};

		const brawlerRole = new BrawlerSpawnRole();
		brawlerRole.isActivelyUsedSource = () => true;
		brawlerRole.getDefenseCreepSize = () => 1;
		const brawlerOptions = [];
		brawlerRole.getRemoteDefenseSpawnOptions({
			memory: {},
			getRemoteHarvestSourcePositions: () => [{roomName: 'weak'}],
			getEffectiveAvailableEnergy: () => 10_000,
		}, brawlerOptions);

		const claimerRole = new RemoteMiningSpawnRole();
		claimerRole.getClaimerCreepBody = () => ['claim', 'claim', 'move', 'move'];
		const claimerOptions = [];
		claimerRole.addClaimerSpawnOptions({energyCapacityAvailable: 1300}, claimerOptions, {roomName: 'weak'});

		assert.deepEqual([brawlerOptions.length, claimerOptions.length], [count, count]);
	});
}

const {default: DefenseProcess} = load('../../src/process/rooms/owned/defense.ts');

for (const [userName, winnable, recorded] of [['boss', false, true], ['boss', true, false], ['Invader', false, false], ['friend', false, false]]) {
	test(`attack by ${userName}, winnable: ${winnable}, recorded: ${recorded}`, () => {
		delete Memory.strongerPlayers;
		const process = Object.create(DefenseProcess.prototype);
		process.room = {
			enemyCreeps: {[userName]: [{owner: {username: userName}, isDangerous: () => true}]},
			defense: {isFightWinnable: () => winnable},
		};

		process.rememberStrongerPlayers();
		assert.deepEqual(Memory.strongerPlayers, recorded ? {[userName]: 100} : undefined);
	});
}

test('expansion skips rooms reserved by a stronger player', () => {
	const process = Object.create(ExpandProcess.prototype);
	process.roomStatus = {getPotentialExpansionTargets: () => ['strong', 'weak'], getExpansionScore: roomName => (roomName === 'strong' ? 2 : 1)};
	process.getModifiedExpansionScore = (roomName, score) => score;
	process.findClosestSpawn = () => 'W1N1';
	let target;
	process.startExpansion = info => {
		target = info.roomName;
	};

	process.chooseNewExpansionTarget();
	assert.equal(target, 'weak');
});

for (const [roomName, claimed, failed] of [['strong', undefined, true], ['weak', undefined, false], ['strong', 50, false]]) {
	test(`expansion to a ${roomName} reservation, claimed: ${claimed}, failed: ${failed}`, () => {
		Game.rooms = claimed ? {[roomName]: {controller: {my: true}}} : {};
		const process = Object.create(ExpandProcess.prototype);
		process.memory = {started: 1, claimed, currentTarget: {roomName}};
		assert.equal(process.hasExpansionFailed(), failed);
	});
}

const {default: NavMesh} = load('../../src/utils/nav-mesh.ts', {
	...stubs,
	'utils/serialization': {serializeCoords: () => 0, deserializePosition: (pos, roomName) => ({roomName})},
});

// Exit ids are top 1, right 21, bottom 41 and left 61.
function navRoom(...ids) {
	return {
		exits: ids.map(id => ({id, center: id})),
		paths: Object.fromEntries(ids.map(id => [id, Object.fromEntries([[0, 25], ...ids.map(other => [other, 50])])])),
	};
}

// Finds the rooms on the way from W1N1 to W2N2.
function findRooms(rooms, allowDanger) {
	Memory.rooms = {};
	Memory.nav = {rooms};
	Game.map = {getRoomLinearDistance: () => 1};
	const result = new NavMesh().findPath('W1N1', 'W2N2', {allowDanger});
	assert.equal(result.incomplete, false);
	return result.path.map(position => position.roomName);
}

const twoRoutes = {W1N1: navRoom(1, 61), W1N2: navRoom(41, 61), W2N1: navRoom(21, 1), W2N2: navRoom(41, 21)};
const avoidances = {
	'reserved by a stronger player': roomName => {
		reservers[roomName] = 'boss';
		return () => delete reservers[roomName];
	},
	'in avoidedRooms': roomName => {
		avoidedRooms = [roomName];
		return () => {
			avoidedRooms = [];
		};
	},
};

for (const [name, avoid] of Object.entries(avoidances)) {
	for (const [avoided, other] of [['W1N2', 'W2N1'], ['W2N1', 'W1N2']]) {
		for (const allowDanger of [true, false]) {
			test(`path goes around ${avoided} ${name}, allowDanger: ${allowDanger}`, () => {
				const reset = avoid(avoided);
				assert.deepEqual(findRooms(twoRoutes, allowDanger), ['W1N1', other, 'W2N2']);
				reset();
			});
		}
	}
}

test('path crosses a room reserved by a stronger player if there is no other way', () => {
	reservers.W1N2 = 'boss';
	assert.deepEqual(findRooms({W1N1: twoRoutes.W1N1, W1N2: twoRoutes.W1N2, W2N2: twoRoutes.W2N2}), ['W1N1', 'W1N2', 'W2N2']);
	delete reservers.W1N2;
});

test('cost multiplier for reserved and avoided rooms', () => {
	Memory.rooms = {};
	const navMesh = new NavMesh();
	for (const [roomName, expected] of [['strong', 5], ['weak', 1.5], ['invader', 1], ['free', 1]]) {
		assert.equal(navMesh.calculateCostMultiplier(roomName, false), expected, roomName);
	}

	avoidedRooms = ['strong', 'free'];
	owners.free = 'boss';
	assert.equal(navMesh.calculateCostMultiplier('strong', false), 5);
	assert.equal(navMesh.calculateCostMultiplier('free', false), 5);
	avoidedRooms = [];
	delete owners.free;
});

test('no error while segment memory is not ready', () => {
	memoryReady = false;
	Memory.rooms = {};
	assert.equal(new NavMesh().calculateCostMultiplier('strong', false), 1);
	memoryReady = true;
});
