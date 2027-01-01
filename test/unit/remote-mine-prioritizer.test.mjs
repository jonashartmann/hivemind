import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// The source uses bare imports and parameter properties, so Node cannot import it directly.
const source = readFileSync(new URL('../../src/empire/remote-mine-prioritizer.ts', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}});

let roomFilter = null;
let strongReservation = null;
const stubs = {
	'settings-manager': {default: {get: () => roomFilter}},
	'room-intel': {getRoomIntel: () => ({isSourceKeeperRoom: () => false})},
	'utils/provocation': {isReservedByStrongerPlayer: roomName => roomName === strongReservation},
};
const module = {exports: {}};
new Function('require', 'module', 'exports', outputText)(name => stubs[name], module, module.exports);
const RemoteMinePrioritizer = module.exports.default;

globalThis._ = {
	sortBy: (list, iteratee) => [...list].sort((a, b) => iteratee(a) - iteratee(b)),
	filter: (object, predicate) => Object.values(object).filter(predicate),
	find: (object, predicate) => Object.values(object).find(predicate),
	size: object => Object.keys(object).length,
};

// One RCL 4 room with one spawn: 4 remote mining slots.
const home = {name: 'W1N1', controller: {level: 4}, isMine: () => true};
globalThis.Game = {
	rooms: {W1N1: home},
	myRooms: [home],
	spawns: {Spawn1: {pos: {roomName: 'W1N1'}, isOperational: () => true}},
	powerCreeps: {},
	operationsByType: {mining: {}},
};
globalThis.Memory = {strategy: {}};
globalThis.RESOURCE_ENERGY = 'energy';

// Candidates in descending priority.
const priorities = {A: 5, B: 4, C: 3, D: 2, E: 1};
const prioritizer = new RemoteMinePrioritizer({
	getAllKnownRooms: () => Object.keys(priorities),
	getHarvestPriority: roomName => priorities[roomName],
	getOrigin: () => 'W1N1',
}, {getAllSquads: () => ({})});

const cases = [
	['a rejected room does not use a slot', roomName => roomName !== 'A', ['B', 'C', 'D', 'E'], 4],
	['without a filter the best rooms fill all slots', null, ['A', 'B', 'C', 'D'], 4],
	['rejected rooms are not counted in maxRooms', roomName => roomName !== 'A' && roomName !== 'B', ['C', 'D', 'E'], 3],
];

for (const [name, filter, rooms, maxRooms] of cases) {
	test(name, () => {
		roomFilter = filter;
		assert.deepEqual(prioritizer.getRoomsToMine(20), {rooms, maxRooms});
	});
}

test('a room reserved by a stronger player does not use a slot', () => {
	roomFilter = null;
	strongReservation = 'A';
	assert.deepEqual(prioritizer.getRoomsToMine(20), {rooms: ['B', 'C', 'D', 'E'], maxRooms: 4});
	strongReservation = null;
});

test('a room with harvest priority 0 does not use a slot', () => {
	roomFilter = null;
	priorities.A = 0;
	assert.deepEqual(prioritizer.getRoomsToMine(20), {rooms: ['B', 'C', 'D', 'E'], maxRooms: 4});
	priorities.A = 5;
});

// Rooms in selection order, for the given operations and memory. Operations give
// their net energy per CPU and are old enough to be measured, unless in `young`.
const select = (roomPriorities, {inUse = [], measured = {}, young = {}, stored = {}}, maxAmount) => {
	const operation = (age, energy) => ({getAge: () => age, getStat: type => (type === 'cpu' ? 1 : energy)});
	roomFilter = null;
	Game.operationsByType.mining = Object.fromEntries([
		...Object.entries(measured).map(([roomName, energy]) => [`mine:${roomName}`, operation(3000, energy)]),
		...Object.entries(young).map(([roomName, energy]) => [`mine:${roomName}`, operation(2999, energy)]),
	]);
	const returns = Object.fromEntries(Object.entries(stored).map(([roomName, value]) => [roomName, {value, time: 0}]));
	Memory.strategy = {remoteHarvesting: {rooms: inUse, returns}};

	return new RemoteMinePrioritizer({
		getAllKnownRooms: () => Object.keys(roomPriorities),
		getHarvestPriority: roomName => roomPriorities[roomName],
		getOrigin: () => 'W1N1',
	}, {getAllSquads: () => ({})}).getRoomsToMine(maxAmount).rooms;
};

const four = {A: 5, B: 4, C: 3, D: 2};
const all = ['A', 'B', 'C', 'D'];

test('a cut drops the room with the lowest return, even with the best priority', () => {
	const measured = {A: 1, B: 5, C: 6, D: 7};
	assert.deepEqual(select(four, {inUse: all, measured}, 3), ['D', 'C', 'B']);
});

test('all available rooms are mined, whatever their return', () => {
	const measured = {A: -5, B: -1, C: 0, D: 2};
	assert.deepEqual(select(four, {measured}, 4).sort(), all);
	assert.deepEqual(select(four, {measured}, 20).sort(), all);
});

test('growing adds the unused room with the highest value', () => {
	// B has a higher priority than C, but its stored return is below C's estimate.
	assert.deepEqual(select(four, {inUse: ['A'], measured: {A: 5}, stored: {B: 1}}, 2), ['A', 'C']);
	assert.deepEqual(select(four, {inUse: ['A'], measured: {A: 5}, stored: {B: 1, D: 6}}, 2), ['A', 'D']);
});

test('a young operation is not judged by its own numbers', () => {
	const state = {inUse: all, young: {A: -100}, measured: {B: 1, C: 6, D: 7}};
	assert.deepEqual(select(four, state, 3).sort(), ['A', 'C', 'D']);
});

test('an unused room has to be clearly better to replace one in use', () => {
	const state = {inUse: ['A', 'B'], measured: {A: 20, B: 10}};
	const three = {A: 5, B: 4, C: 3};
	assert.deepEqual(select(three, {...state, stored: {C: 14}}, 2), ['A', 'B']);
	assert.deepEqual(select(three, {...state, stored: {C: 16}}, 2), ['A', 'C']);
});

test('a room in use goes before an unused one with the same negative return', () => {
	assert.deepEqual(select({A: 5, B: 4}, {inUse: ['B'], measured: {B: -2}, stored: {A: -2}}, 1), ['B']);
});

test('with only negative known returns, unmeasured rooms go first by priority', () => {
	const state = {inUse: ['A'], measured: {A: -1}, stored: {B: -1}};
	assert.deepEqual(select({A: 5, B: 4, C: 2, D: 3}, state, 4), ['D', 'C', 'A', 'B']);
});
