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
