import assert from 'node:assert/strict';
import test from 'node:test';
import {applyEventLogToEnemies} from '../src/process/rooms/intel-eventlog.js';

const NOW = 1000;

function makeEnemies(overrides = {}) {
	return {parts: {}, lastSeen: 0, safe: true, damage: 0, heal: 0, ...overrides};
}

test('stays safe when event log is empty', () => {
	const enemies = makeEnemies();
	applyEventLogToEnemies(enemies, [], () => null, () => false, NOW);
	assert.equal(enemies.safe, true);
});

test('marks unsafe when EVENT_ATTACK from hostile creep', () => {
	const hostileCreep = {body: [], my: false, owner: {username: 'Enemy'}};
	const eventLog = [{event: 1, objectId: 'creep1', data: {targetId: 'x', damage: 100, attackType: 1}}];
	const enemies = makeEnemies();
	applyEventLogToEnemies(enemies, eventLog, id => id === 'creep1' ? hostileCreep : null, () => false, NOW);
	assert.equal(enemies.safe, false);
	assert.equal(enemies.expires, NOW + 10);
});

test('marks unsafe when EVENT_ATTACK_CONTROLLER from hostile', () => {
	const hostileCreep = {body: [], my: false, owner: {username: 'Enemy'}};
	const eventLog = [{event: 3, objectId: 'creep2', data: null}];
	const enemies = makeEnemies();
	applyEventLogToEnemies(enemies, eventLog, id => id === 'creep2' ? hostileCreep : null, () => false, NOW);
	assert.equal(enemies.safe, false);
});

test('ignores EVENT_ATTACK from allied creep', () => {
	const allyCreep = {body: [], my: false, owner: {username: 'Ally'}};
	const eventLog = [{event: 1, objectId: 'creep3', data: {targetId: 'x', damage: 10, attackType: 1}}];
	const enemies = makeEnemies();
	applyEventLogToEnemies(enemies, eventLog, id => id === 'creep3' ? allyCreep : null, username => username === 'Ally', NOW);
	assert.equal(enemies.safe, true);
});

test('ignores EVENT_ATTACK from Source Keeper', () => {
	const keeper = {body: [], my: false, owner: {username: 'Source Keeper'}};
	const eventLog = [{event: 1, objectId: 'sk', data: {targetId: 'x', damage: 10, attackType: 1}}];
	const enemies = makeEnemies();
	applyEventLogToEnemies(enemies, eventLog, () => keeper, () => false, NOW);
	assert.equal(enemies.safe, true);
});

test('ignores EVENT_ATTACK from hostile tower', () => {
	const tower = {my: false, owner: {username: 'Enemy'}};
	const eventLog = [{event: 1, objectId: 'tower', data: {targetId: 'x', damage: 600, attackType: 2}}];
	const enemies = makeEnemies();
	applyEventLogToEnemies(enemies, eventLog, () => tower, () => false, NOW);
	assert.equal(enemies.safe, true);
});

test('skips event log scan when already unsafe', () => {
	let called = false;
	const enemies = makeEnemies({safe: false, expires: NOW + 5});
	applyEventLogToEnemies(enemies, [{event: 1, objectId: 'x', data: null}], () => { called = true; return null; }, () => false, NOW);
	assert.equal(called, false);
	assert.equal(enemies.expires, NOW + 5); // unchanged
});
