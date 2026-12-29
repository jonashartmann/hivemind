/* global PWR_OPERATE_SPAWN POWER_INFO */

import container from 'utils/container';
import hivemind from 'hivemind';
import Process from 'process/process';
import RemoteMiningOperation from 'operation/remote-mining';
import settings from 'settings-manager';
import stats from 'utils/stats';

declare global {
	interface StrategyMemory {
		remoteHarvesting?: {
			currentCount: number;
			// Tick of the last change of currentCount by CPU and bucket usage.
			lastCheck: number;
			lastIncrease?: number;
			rooms: string[];
			available?: number;
		};
	}
}

export default class RemoteMiningProcess extends Process {
	/**
	 * Manages which and how many rooms may be remotely mined.
	 * @constructor
	 *
	 * @param {object} parameters
	 *   Options on how to run this process.
	 */
	constructor(parameters: ProcessParameters) {
		super(parameters);

		if (!Memory.strategy) {
			Memory.strategy = {};
		}

		if (!Memory.strategy.remoteHarvesting) {
			Memory.strategy.remoteHarvesting = {
				currentCount: 20,
				lastCheck: Game.time,
				rooms: [],
			};
		}
	}

	/**
	 * Determines optimal number of remote mining rooms based on CPU and expansion
	 * plans.
	 */
	run() {
		const memory = Memory.strategy;
		const assignment = container.get('RemoteMinePrioritizer').getRoomsToMine(memory.remoteHarvesting.currentCount);
		memory.remoteHarvesting.rooms = assignment.rooms;

		this.adjustRemoteMiningCount(assignment.maxRooms);
		this.manageOperations();

		// @todo Reduce remote harvesting if we want to expand.
	}

	/**
	 * Adjusts remote harvesting room count to free CPU and bucket.
	 *
	 * @param {number} availableHarvestRoomCount
	 *   Maximum number of harvest rooms that might be used.
	 */
	adjustRemoteMiningCount(availableHarvestRoomCount: number) {
		const memory: StrategyMemory['remoteHarvesting'] = Memory.strategy.remoteHarvesting;
		memory.available = availableHarvestRoomCount;

		if (Game.myRooms.length === 1 && Game.cpu.limit >= 20) {
			// Early game, make sure to remote mine as much as possible for a
			// quick start.
			memory.currentCount = 20;
			return;
		}

		// Reduce count if we are over the available maximum.
		const availableHarvestRoomCountWithBuffer = availableHarvestRoomCount + 3;
		if (memory.currentCount > availableHarvestRoomCountWithBuffer) {
			Game.notify(`⚒ reduced remote mining count from ${memory.currentCount} to ${availableHarvestRoomCountWithBuffer} because that is the maximum number of available rooms.`);
			memory.currentCount = availableHarvestRoomCountWithBuffer;
		}

		// Not hivemind.hasIntervalPassed: its throttling would block cuts while the bucket is empty.
		if (Game.time - memory.lastCheck < 1000) return;

		const bucket: number = stats.getStat('bucket', 1000);
		const cpu: number = stats.getStat('cpu_total', 1000);
		if (bucket === null || cpu === null) return;

		const count = memory.currentCount;
		const roomCost = this.getRoomCpuCost();
		// The room added last may not show in the average yet.
		const addedRooms = Game.time - (memory.lastIncrease ?? Number.NEGATIVE_INFINITY) < 2000 ? 2 : 1;
		let newCount = count;
		if (count < availableHarvestRoomCount && bucket >= 9500 && cpu + (addedRooms * roomCost) <= 0.9 * Game.cpu.limit) {
			newCount = count + 1;
			memory.lastIncrease = Game.time;
		}
		else if (bucket <= 8000 && Game.cpu.bucket <= bucket) {
			// Start from the rooms in use, so the first cut has an effect.
			newCount = Math.max(0, Math.min(count, availableHarvestRoomCount) - 1);
		}

		if (newCount === count) return;

		memory.currentCount = newCount;
		memory.lastCheck = Game.time;
		hivemind.log('strategy').info('Remote mining rooms:', count, '->', newCount, 'of', availableHarvestRoomCount, '- bucket', bucket.toFixed(0), 'CPU', cpu.toFixed(2), 'room cost', roomCost.toFixed(2));
	}

	/**
	 * Estimates the CPU one more remote mining room will use.
	 */
	getRoomCpuCost(): number {
		const operations = Object.values(Game.operationsByType.mining ?? {});
		// Young operations have not paid for all their creeps and travel yet.
		const established = operations.filter(operation => operation.getAge() >= 1000);
		if (established.length === 0) return Math.max(0, ...operations.map(operation => operation.getStat('cpu')));

		return _.sum(established, operation => operation.getStat('cpu')) / established.length;
	}

	/**
	 * Creates or terminates remote mining operations based on selected rooms.
	 */
	manageOperations() {
		const memory = Memory.strategy;

		// Create operations for selected rooms.
		for (const roomName of memory.remoteHarvesting.rooms) {
			if (!Game.operationsByType.mining['mine:' + roomName]) {
				const operation = new RemoteMiningOperation('mine:' + roomName);
				operation.setRoom(roomName);
			}
		}

		// Stop operations for rooms that are no longer selected.
		_.each(Game.operationsByType.mining, op => {
			if (!memory.remoteHarvesting.rooms.includes(op.getRoom())) {
				op.terminate();
			}
		});
	}
}
