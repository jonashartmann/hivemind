import assert from 'node:assert/strict';
import test from 'node:test';
import {parseRoom, roomName, pickTile, hasController} from './pick-spawn.mjs';

test('room names round-trip across the map centre', () => {
	for (const n of ['W0N0', 'E0S0', 'W12N3', 'E7S21']) assert.equal(roomName(parseRoom(n)), n);
	assert.deepEqual(parseRoom('W0N0'), {x: -1, y: -1});
});

test('spawn tile avoids walls and keeps distance from targets', () => {
	const t = [...'0'.repeat(2500)];
	for (let y = 0; y < 50; y++) for (let x = 0; x < 25; x++) t[(y * 50) + x] = '1'; // left half wall
	const tile = pickTile(t.join(''), [{x: 30, y: 10}, {x: 30, y: 40}, {x: 40, y: 25}]);
	assert.ok(tile.x >= 26, 'not next to the wall');
	for (const s of [{x: 30, y: 10}, {x: 30, y: 40}, {x: 40, y: 25}]) assert.ok(Math.max(Math.abs(s.x - tile.x), Math.abs(s.y - tile.y)) >= 3);
	assert.equal(pickTile('1'.repeat(2500), [{x: 25, y: 25}]), null);
});

test('highways and sector centres have no controller', () => {
	assert.equal(hasController('W20S53'), false);
	assert.equal(hasController('W25S55'), false);
	assert.equal(hasController('W24S56'), false);
	assert.equal(hasController('W22S52'), true);
	assert.equal(hasController('E3N7'), true);
});
