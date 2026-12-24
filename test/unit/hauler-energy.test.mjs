import assert from 'node:assert/strict';
import test from 'node:test';
import {getHaulerEnergyLimit} from '../../src/utils/hauler-energy.ts';

test('limits hauler energy, lower when short of haulers', () => {
	assert.equal(getHaulerEnergyLimit(1100, 783, false), 990);
	assert.equal(getHaulerEnergyLimit(1100, 783, true), 783);
	assert.equal(getHaulerEnergyLimit(1100, 332, true), 550);
});
