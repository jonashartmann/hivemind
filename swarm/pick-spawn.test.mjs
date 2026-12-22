import assert from 'node:assert/strict';
import test from 'node:test';
import {parseRoom, roomName, pickTile, hasController, exitCenters, roomCenter} from './pick-spawn.mjs';

test('room names round-trip across the map centre', () => {
	for (const n of ['W0N0', 'E0S0', 'W12N3', 'E7S21']) assert.equal(roomName(parseRoom(n)), n);
	assert.deepEqual(parseRoom('W0N0'), {x: -1, y: -1});
});

test('room centre follows Hivemind and the spawn sits 3 tiles off it', () => {
	const t = [...'0'.repeat(2500)];
	for (let i = 0; i < 50; i++) for (const [x, y] of [[i, 0], [i, 49], [0, i], [49, i]]) t[(y * 50) + x] = '1'; // walled edges
	for (let x = 20; x <= 29; x++) t[(0 * 50) + x] = '0'; // one exit, north, x 20-29
	const terrain = t.join('');
	assert.deepEqual(exitCenters(terrain), [{x: 25, y: 0}]);
	const objects = {controller: {x: 25, y: 40}, sources: [{x: 10, y: 30}, {x: 40, y: 30}], minerals: [{x: 25, y: 20}]};
	assert.deepEqual(roomCenter(terrain, objects), {x: 25, y: 24}); // average of 5 points is 25,24
	const tile = pickTile(terrain, objects);
	assert.equal(Math.max(Math.abs(tile.x - 25), Math.abs(tile.y - 24)), 3);
	assert.equal(tile.y, 27, 'on the side towards the controller and sources');
	assert.equal(pickTile('1'.repeat(2500), objects), null);
});

test('highways and sector centres have no controller', () => {
	assert.equal(hasController('W20S53'), false);
	assert.equal(hasController('W25S55'), false);
	assert.equal(hasController('W24S56'), false);
	assert.equal(hasController('W22S52'), true);
	assert.equal(hasController('E3N7'), true);
});
