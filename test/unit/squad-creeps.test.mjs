import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

class RoomPosition {
	constructor(x, y, roomName) {
		Object.assign(this, {x, y, roomName});
	}

	getRangeTo(target) {
		const pos = target.pos ?? target;
		return Math.max(Math.abs(this.x - pos.x), Math.abs(this.y - pos.y));
	}
}

Object.assign(globalThis, {
	RoomPosition,
	ATTACK: 'attack',
	RANGED_ATTACK: 'ranged_attack',
	RANGED_ATTACK_POWER: 10,
	HEAL: 'heal',
	CREEP_LIFE_TIME: 1500,
	FIND_STRUCTURES: 'structures',
	STRUCTURE_SPAWN: 'spawn',
	STRUCTURE_TOWER: 'tower',
	STRUCTURE_CONTAINER: 'container',
	STRUCTURE_ROAD: 'road',
	STRUCTURE_INVADER_CORE: 'invaderCore',
	SYSTEM_USERNAME: 'Screeps',
	Memory: {strategy: {}},
	// Squad targets decode to W2N2, which is our room.
	Game: {rooms: {W2N2: {isMine: () => true}}},
	_: {
		map: (list, iteratee) => list.map(item => iteratee(item)),
		filter: (list, predicate) => list.filter(item => predicate(item)),
		each: (object, iteratee) => Object.entries(object ?? {}).every(([key, value]) => iteratee(value, key) !== false),
	},
});

const hivemind = {
	settings: {get: () => []},
	relations: {isAlly: userName => userName === 'me'},
};

function load(path, stubs) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	const allStubs = {
		hivemind: {default: hivemind},
		'utils/provocation': {mustNotProvoke: () => false, isProtectedStructure: () => false},
		...stubs,
	};
	new Function('require', 'module', 'exports', outputText)(name => allStubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports;
}

let squadTarget;
let squadPosition = null;
const squad = {
	getOrders: () => (squadTarget ? [{target: squadTarget}] : []),
	getSpawn: () => 'W1N1',
	getTarget: () => squadPosition,
};

const {default: BrawlerRole} = load('../../src/role/brawler.ts', {
	'utils/map': load('../../src/utils/map.ts', {}),
	'utils/container': {default: {get: key => (key === 'SquadManager' ? {getSquad: () => squad} : {
		getMostValuableTarget: () => null,
		performKitingMovement() {},
	})}},
	'utils/serialization': {decodePosition: () => new RoomPosition(25, 25, 'W2N2')},
	'utils/creep-progress': load('../../src/utils/creep-progress.ts', {}),
});
const {default: CombatManager} = load('../../src/creep/combat-manager.ts', {
	utilities: {default: load('../../src/utilities.ts', {}).default},
});

const spawn = {structureType: 'spawn', pos: new RoomPosition(45, 25, 'W1N1')};

/** Runs one tick of movement and returns every movement target. */
function move({enemies = [], target, squadName = 'raid'} = {}) {
	squadTarget = target;
	const moves = [];
	const creep = {
		memory: {squadName},
		ticksToLive: 500,
		room: {name: 'W1N1', isMine: () => false,enemyCreeps: enemies.length > 0 ? {player: enemies} : {}},
		pos: Object.assign(new RoomPosition(40, 25, 'W1N1'), {
			findClosestByRange: list => (Array.isArray(list) ? list[0] : spawn),
		}),
		isPartOfTrain: () => false,
		getActiveBodyparts: () => 1,
		interRoomTravel(position) {
			moves.push(position);
			return true;
		},
		whenInRange: (range, position) => moves.push(position),
	};
	new BrawlerRole().performMilitaryMove(creep);
	return moves;
}

test('a waiting squad creep keeps moving to a spawn far from the room centre', () => {
	assert.deepEqual(move(), [spawn]);
});

test('a waiting squad creep still fights dangerous enemies', () => {
	const enemy = {owner: {username: 'player'}, isDangerous: () => true};
	assert.equal(move({enemies: [enemy]}).at(-1), enemy);
});

test('a squad creep with a target travels there', () => {
	assert.deepEqual(move({target: 'W2N2'}), [new RoomPosition(25, 25, 'W2N2')]);
});

const dangerous = {owner: {username: 'player'}, isDangerous: () => true};

test('a retreating raid creep keeps travelling past dangerous enemies', () => {
	assert.deepEqual(move({enemies: [dangerous], target: 'W2N2'}), [new RoomPosition(25, 25, 'W2N2')]);
});

test('an expansion squad creep in the same situation still fights', () => {
	// The stubbed kiting does not move, so no travel means it stayed to fight.
	assert.deepEqual(move({enemies: [dangerous], target: 'W2N2', squadName: 'expand'}), []);
});

for (const [name, position, range] of [
	['a room centre', new RoomPosition(25, 25, 'W3N3'), 21],
	['a controller', new RoomPosition(10, 30, 'W3N3'), 0],
]) {
	test(`a squad creep with ${name} as target waits within range ${range}`, () => {
		squadTarget = null;
		squadPosition = position;
		const waits = [];
		const creep = {
			heapMemory: {},
			memory: {squadName: 'expand'},
			room: {name: 'W3N3', isMine: () => false},
			pos: new RoomPosition(40, 25, 'W3N3'),
			isPartOfTrain: () => false,
			getActiveBodyparts: () => 1,
			whenInRange: (waitRange, pos) => waits.push([waitRange, pos]),
		};
		new BrawlerRole().performMilitaryMove(creep);
		squadPosition = null;

		assert.deepEqual(waits, [[range, position]]);
	});
}

test('a squad creep which gave up stays where it is, without being recycled', () => {
	squadTarget = 'W3N3';
	squadPosition = new RoomPosition(25, 25, 'W2N2');
	const moves = [];
	const creep = {
		heapMemory: {_givenUp: {room: 'W2N2', until: 500}},
		memory: {squadName: 'expand'},
		room: {name: 'W1N1', isMine: () => false, enemyCreeps: {}},
		pos: new RoomPosition(40, 25, 'W1N1'),
		isPartOfTrain: () => false,
		getActiveBodyparts: () => 1,
		interRoomTravel: () => false,
		whenInRange: (range, pos) => moves.push(pos),
	};
	globalThis.Game.time = 100;
	const role = new BrawlerRole();
	role.performRecycle = () => moves.push('recycle');
	role.performMilitaryMove(creep);
	squadPosition = null;

	assert.deepEqual(moves, []);
});

test('enemy spawns are shot before containers and roads', () => {
	const structure = structureType => ({structureType, hits: 100, hitsMax: 100});
	const targets = ['road', 'container', 'spawn'].map(type => structure(type));
	assert.equal(new CombatManager().getMostValuableTarget({}, targets), targets[2]);
});
