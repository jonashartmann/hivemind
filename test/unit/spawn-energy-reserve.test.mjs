import assert from 'node:assert/strict';
import test from 'node:test';
import {needsSpawnEnergyReserve} from '../../src/utils/spawn-energy-reserve.ts';

const room = overrides => ({
	controller: {level: 4},
	energyAvailable: 300,
	energyCapacityAvailable: 1300,
	creepsByRole: {transporter: {a: {}}},
	...overrides,
});

test('reserves energy at RCL 4 without storage while spawn needs energy', () => {
	assert.equal(needsSpawnEnergyReserve(room()), true);
});

test('does not reserve energy otherwise', () => {
	for (const overrides of [
		{controller: {level: 3}},
		{storage: {}},
		{terminal: {}},
		{energyAvailable: 1300},
		{creepsByRole: {}},
		{creepsByRole: undefined},
	]) {
		assert.equal(needsSpawnEnergyReserve(room(overrides)), false, JSON.stringify(overrides));
	}
});
