/* global STRUCTURE_TOWER */

import Process from 'process/process';
import hivemind from 'hivemind';
import settings from 'settings-manager';
import {getRoomIntel} from 'room-intel';
import RoomStatus from 'room/room-status';
import container from 'utils/container';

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
	if (hivemind.relations.isAlly(owner)) return null;

	const rcl = intel.getRcl();
	if (rcl > 4) return null;

	const towerCount = Object.keys(intel.getStructures(STRUCTURE_TOWER)).length;
	if (towerCount > 2) return null;

	const ageInTicks = intel.getAge();
	return ((5 - rcl) * 10) - (towerCount * 15) - Math.floor(ageInTicks / 1000);
}
