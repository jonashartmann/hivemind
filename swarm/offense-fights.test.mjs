import assert from 'node:assert/strict';
import test from 'node:test';
import findOffenseFight from '../src/utils/offense-fights.ts';

globalThis.EVENT_ATTACK = 1;
globalThis.EVENT_ATTACK_CONTROLLER = 3;

const objects = {
	mine: {my: true, owner: {username: 'me'}},
	foe: {my: false, owner: {username: 'foe'}},
	tower: {my: false, owner: {username: 'foe'}, structureType: 'tower'},
	ally: {my: false, owner: {username: 'ally'}},
	invader: {my: false, owner: {username: 'Invader'}},
	keeper: {my: false, owner: {username: 'Source Keeper'}},
	wall: {structureType: 'constructedWall'},
	controller: {my: false, structureType: 'controller'},
};
const owned = {owner: {username: 'foe'}};
const reserved = {reservation: {username: 'foe'}};
const ignored = new Set(['ally', 'Invader', 'Source Keeper']);

const attack = (objectId, targetId) => ({event: 1, objectId, data: {targetId}});
const find = (events, controller = reserved) => findOffenseFight(events, id => objects[id], controller, name => ignored.has(name));
const fight = {strength: 1, players: ['foe']};

test('no attack events: null', () => {
	assert.equal(find([]), null);
	assert.equal(find([{event: 5, objectId: 'mine', data: {targetId: 'foe'}}]), null);
});

test('attacks in either direction count', () => {
	assert.deepEqual(find([attack('mine', 'foe')]), fight);
	assert.deepEqual(find([attack('foe', 'mine')]), fight);
	assert.deepEqual(find([attack('tower', 'mine')], owned), fight);
});

test('strength counts distinct own creeps', () => {
	assert.deepEqual(find([attack('mine', 'foe'), attack('foe', 'mine')]), fight);
});

test('ignored opponents: null', () => {
	for (const other of ['ally', 'invader', 'keeper']) {
		assert.equal(find([attack('mine', other), attack(other, 'mine')]), null, other);
	}
});

test('unowned structures count against a room owner only', () => {
	assert.deepEqual(find([attack('mine', 'wall')], owned), fight);
	assert.equal(find([attack('mine', 'wall')], reserved), null);
});

test('attacking a foreign controller counts', () => {
	const event = {event: 3, objectId: 'mine'};
	assert.deepEqual(find([event], owned), fight);
	assert.deepEqual(find([event], reserved), fight);
});

test('unresolvable sides: null', () => {
	assert.equal(find([attack('mine', 'gone'), attack('gone', 'mine'), {event: 3, objectId: 'gone'}], owned), null);
});
