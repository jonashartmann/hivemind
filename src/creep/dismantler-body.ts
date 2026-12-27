/* global WORK */

import BodyBuilder, {MOVEMENT_MODE_ROAD} from 'creep/body-builder';

/**
 * Gets the biggest dismantler body that costs at most the given energy.
 */
export default function getDismantlerBody(energyLimit: number): BodyPartConstant[] {
	return (new BodyBuilder())
		.setWeights({[WORK]: 1})
		.setMovementMode(MOVEMENT_MODE_ROAD)
		.setEnergyLimit(energyLimit)
		.build();
}
