/* global PWR_OPERATE_SPAWN POWER_INFO */

import container from 'utils/container';
import cpuBudget from 'utils/cpu-budget';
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
			// Net energy per CPU of dropped rooms, and the tick they were dropped.
			returns?: Record<string, {value: number; time: number}>;
		};
	}
}

// Ticks after which a stored return is forgotten, so the room gets another chance.
const RETURN_MEMORY_TICKS = 20_000;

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
		const returns = memory.remoteHarvesting.returns;
		for (const roomName in returns) {
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			if (Game.time - returns[roomName].time > RETURN_MEMORY_TICKS) delete returns[roomName];
		}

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
		const roomCost = cpuBudget.getRoomCpuCost();
		const reserved = cpuBudget.getReservedCpu();
		let newCount = count;
		if (count < availableHarvestRoomCount && bucket >= 9500 && cpuBudget.fitsRemoteRoom(cpu + reserved, roomCost)) {
			newCount = count + 1;
			memory.lastIncrease = Game.time;
		}
		else if (
			(bucket <= cpuBudget.lowBucket && Game.cpu.bucket <= bucket)
			// Make way for a new own room. A cut takes 2000 ticks to show in the average.
			|| (reserved > 0 && !cpuBudget.fitsShare(cpu + reserved) && Game.time - memory.lastCheck >= 2000)
		) {
			// Start from the rooms in use, so the first cut has an effect.
			newCount = Math.max(0, Math.min(count, availableHarvestRoomCount) - 1);
		}

		if (newCount === count) return;

		memory.currentCount = newCount;
		memory.lastCheck = Game.time;
		hivemind.log('strategy').info('Remote mining rooms:', count, '->', newCount, 'of', availableHarvestRoomCount, '- bucket', bucket.toFixed(0), 'CPU', cpu.toFixed(2), 'room cost', roomCost.toFixed(2), 'reserved', reserved.toFixed(2));
	}

	/**
	 * Creates or terminates remote mining operations based on selected rooms.
	 */
	manageOperations() {
		const memory = Memory.strategy;
		const prioritizer = container.get('RemoteMinePrioritizer');
		const log = (action: string, roomName: string) => {
			const {value, source} = prioritizer.getRoomValue(roomName);
			hivemind.log('strategy').info(action, 'remote mining', roomName, '- value', value.toFixed(2), source);
		};

		// Create operations for selected rooms.
		for (const roomName of memory.remoteHarvesting.rooms) {
			if (!Game.operationsByType.mining['mine:' + roomName]) {
				log('Starting', roomName);
				const operation = new RemoteMiningOperation('mine:' + roomName);
				operation.setRoom(roomName);
			}
		}

		// Stop operations for rooms that are no longer selected.
		_.each(Game.operationsByType.mining, op => {
			const roomName = op.getRoom();
			if (memory.remoteHarvesting.rooms.includes(roomName)) return;

			log('Stopping', roomName);
			const value = prioritizer.getMeasuredReturn(roomName);
			if (value !== null) {
				if (!memory.remoteHarvesting.returns) memory.remoteHarvesting.returns = {};
				memory.remoteHarvesting.returns[roomName] = {value, time: Game.time};
			}

			op.terminate();
		});
	}
}
