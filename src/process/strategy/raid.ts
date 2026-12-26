/* global CONTROLLER_DOWNGRADE */

import Process from 'process/process';
import hivemind from 'hivemind';
import settings from 'settings-manager';
import {getRoomIntel} from 'room-intel';
import RoomStatus from 'room/room-status';
import container from 'utils/container';
import {isOwnedByStrongerPlayer} from 'utils/provocation';

const MAX_DISTANCE = 5;
const MAX_INTEL_AGE = 20_000;
const DISTANCE_PENALTY = 5;
const INACTIVE_BONUS = 15;
// Owners whose downgrade timer is below this share of the maximum look inactive.
const INACTIVE_DOWNGRADE_RATIO = 0.5;

declare global {
	interface StrategyMemory {
		raidTargets?: Array<{roomName: string; score: number}>;
	}
}

export default class RaidProcess extends Process {
	roomStatus: RoomStatus;

	constructor(parameters: ProcessParameters) {
		super(parameters);
		this.roomStatus = container.get('RoomStatus');
	}

	run() {
		if (!settings.get('allowRaiding')) return;

		const targets: Array<{roomName: string; score: number}> = [];
		for (const roomName of this.roomStatus.getAllKnownRooms()) {
			const score = scoreRaidTarget(roomName);
			if (score !== null) targets.push({roomName, score});
		}

		targets.sort((a, b) => b.score - a.score);
		Memory.strategy.raidTargets = targets.slice(0, 10);

		const top3 = targets.slice(0, 3);
		for (const t of top3) {
			hivemind.log('strategy').info('Raid candidate:', t.roomName, 'score:', t.score);
		}
	}
}

export function scoreRaidTarget(roomName: string): number | null {
	if (Game.map.getRoomStatus(roomName).status !== 'normal') return null;

	const intel = getRoomIntel(roomName);
	if (!intel.isOwned()) return null;

	const owner = intel.getOwner();
	if (hivemind.relations.isAlly(owner) || isOwnedByStrongerPlayer(roomName)) return null;
	if (settings.get('avoidedRooms').includes(roomName)) return null;

	const distance = container.get('RoomStatus').getDistanceToOrigin(roomName);
	if (distance > MAX_DISTANCE) return null;

	const rcl = intel.getRcl();
	if (rcl > 4) return null;

	const towerCount = intel.getTowerCount();
	if (towerCount === null || towerCount > 2) return null;

	if (intel.getSafeModeEnd() > Game.time) return null;

	const ageInTicks = intel.getAge();
	if (ageInTicks > MAX_INTEL_AGE) return null;

	const isInactive = intel.getTicksToDowngrade() < CONTROLLER_DOWNGRADE[rcl] * INACTIVE_DOWNGRADE_RATIO;

	return ((5 - rcl) * 10) - (towerCount * 15) - Math.floor(ageInTicks / 1000)
		- (distance * DISTANCE_PENALTY) + (isInactive ? INACTIVE_BONUS : 0);
}
