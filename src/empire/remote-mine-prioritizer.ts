import RoomStatus from 'room/room-status';
import settings from 'settings-manager';
import SquadManager from 'manager.squad';
import {getRoomIntel} from 'room-intel';
import {isReservedByStrongerPlayer} from 'utils/provocation';

interface HarvestRoomInfo {
	roomName: string;
	origin: string;
	harvestPriority: number;
}

type SourceRoomAvailability = {
	current: number;
	max: number;
};

type RoomValue = {
	value: number;
	source: 'measured' | 'stored' | 'estimated';
};

// Ticks (two creep lifetimes) before an operation is judged by its own numbers.
// Until then, creeps are paid for that have not delivered yet.
const MIN_MEASURE_AGE = 3000;

// Raises a value by half, also a negative one.
const boost = (value: number) => value + (0.5 * Math.abs(value));

export default class RemoteMinePrioritizer {
	// Known return per harvest priority, for rooms without a known return.
	private estimateFactor = 1;

	constructor(private roomStatus: RoomStatus, private squadManager: SquadManager) {
	}

	getRoomsToMine(maxAmount: number): {rooms: string[]; maxRooms: number} {
		const result: string[] = [];
		const sourceRooms = this.getRemoteMiningSourceRooms();

		// Create ordered list of best harvest rooms.
		// @todo At this point we should carry duplicate for rooms that could have
		// multiple origins.
		const harvestRooms = this.getRemoteHarvestRooms(sourceRooms);
		this.estimateFactor = this.getEstimateFactor(harvestRooms);
		const roomsInUse = Memory.strategy?.remoteHarvesting?.rooms ?? [];
		const byScore = _.sortBy(harvestRooms, (info: HarvestRoomInfo) => {
			const {value, source} = this.getRoomValue(info.roomName);
			let score = source === 'estimated' && this.estimateFactor <= 0 ? info.harvestPriority : value;

			// Rooms that don't have a terminal yet need remotes to get enough
			// energy to upgrade and build one.
			if (!Game.rooms[info.origin]?.terminal) score = boost(score);
			// Don't swap rooms for small differences.
			if (roomsInUse.includes(info.roomName)) score = boost(score);

			return -score;
		});
		// If known rooms lose energy on average, try the unknown ones first.
		const sortedHarvestRooms = this.estimateFactor > 0 ? byScore : _.sortBy(byScore, (info: HarvestRoomInfo) => (
			this.getRoomValue(info.roomName).source === 'estimated' ? 0 : 1
		));

		// Decide which harvest rooms are active.
		let availableHarvestRoomCount = 0;
		for (const info of sortedHarvestRooms) {
			if (sourceRooms[info.origin].current >= sourceRooms[info.origin].max) continue;

			const roomIntel = getRoomIntel(info.roomName);
			if (
				roomIntel.isSourceKeeperRoom()
				&& _.size(roomIntel.getStructures(STRUCTURE_KEEPER_LAIR)) > 0
				&& (Game.rooms[info.origin]?.controller?.level || 0) < 7
			) {
				// Can't harvest source keeper rooms if we can't spawn a strong
				// enough SK killer.
				continue;
			}

			// Disregard rooms the user doesn't want harvested.
			const roomFilter = settings.get('remoteMineRoomFilter');
			if (roomFilter && !roomFilter(info.roomName)) continue;
			if (isReservedByStrongerPlayer(info.roomName)) continue;

			sourceRooms[info.origin].current++;

			if (availableHarvestRoomCount < maxAmount) {
				// Harvest from this room.
				result.push(info.roomName);
			}

			availableHarvestRoomCount++;
		}

		return {
			rooms: result,
			maxRooms: availableHarvestRoomCount,
		};
	}

	/**
	 * Net energy per CPU of a room's mining operation, if it can be told yet.
	 */
	getMeasuredReturn(roomName: string): number | null {
		const operation = Game.operationsByType.mining['mine:' + roomName];
		if (!operation || operation.getAge() < MIN_MEASURE_AGE) return null;

		const cpu = operation.getStat('cpu');
		return cpu > 0 ? operation.getStat(RESOURCE_ENERGY) / cpu : null;
	}

	/**
	 * The measured, stored or else estimated return of a room.
	 */
	getRoomValue(roomName: string): RoomValue {
		const measured = this.getMeasuredReturn(roomName);
		if (measured !== null) return {value: measured, source: 'measured'};

		const stored = Memory.strategy?.remoteHarvesting?.returns?.[roomName];
		if (stored) return {value: stored.value, source: 'stored'};

		return {value: this.roomStatus.getHarvestPriority(roomName) * this.estimateFactor, source: 'estimated'};
	}

	private getEstimateFactor(harvestRooms: HarvestRoomInfo[]): number {
		let returns = 0;
		let priorities = 0;
		for (const info of harvestRooms) {
			const {value, source} = this.getRoomValue(info.roomName);
			if (source === 'estimated') continue;

			returns += value;
			priorities += info.harvestPriority;
		}

		return priorities > 0 ? returns / priorities : 1;
	}

	getRemoteMiningSourceRooms(): Record<string, SourceRoomAvailability> {
		const sourceRooms: Record<string, SourceRoomAvailability> = {};


		// Determine how much remote mining each room can handle.
		for (const room of Game.myRooms) {
			let spawnCount = _.filter(Game.spawns, spawn => spawn.pos.roomName === room.name && spawn.isOperational()).length;
			if (spawnCount === 0) {
				if (room.controller.level > 3 && room.controller.level < 7) {
					// It's possible we're only moving the room's only spawn to a different
					// location. Treat room as having one spawn so we can resume when it
					// has been rebuilt.
					spawnCount = 1;
				}
				else {
					continue;
				}
			}

			// @todo Actually calculate spawn usage for each.
			let spawnCapacity = spawnCount * 5;
			let roomNeeds = 0;
			if (room.controller.level >= 4) roomNeeds++;
			if (room.controller.level >= 6) roomNeeds++;
			roomNeeds += _.filter(this.squadManager.getAllSquads(), squad => squad.getSpawn() === room.name).length;

			// Increase spawn capacity if there's a power creep that can help.
			const powerCreep = _.find(Game.powerCreeps, creep => {
				if (!creep.shard) return false;
				if (creep.shard !== Game.shard.name) return false;
				if (creep.pos.roomName !== room.name) return false;

				return true;
			});
			if (powerCreep) {
				const operateSpawnLevel = (powerCreep.powers[PWR_OPERATE_SPAWN] || {}).level || 0;
				if (operateSpawnLevel > 0) spawnCapacity /= POWER_INFO[PWR_OPERATE_SPAWN].effect[operateSpawnLevel - 1];
			}

			sourceRooms[room.name] = {
				current: 0,
				max: Math.floor(spawnCapacity - roomNeeds),
			};
		}

		return sourceRooms;
	}

	getRemoteHarvestRooms(sourceRooms: Record<string, SourceRoomAvailability>): HarvestRoomInfo[] {
		const harvestRooms: HarvestRoomInfo[] = [];
		for (const roomName of this.roomStatus.getAllKnownRooms()) {
			if (Game.rooms[roomName]?.isMine()) continue;

			// Ignore rooms that are not profitable to harvest from.
			const harvestPriority = this.roomStatus.getHarvestPriority(roomName);
			if (harvestPriority <= 0.1) continue;

			const origin = this.roomStatus.getOrigin(roomName);
			if (!sourceRooms[origin]) continue;

			// @TODO: Include SK room filter here.
			// const roomIntel = getRoomIntel(roomName);
			// if (roomIntel.isSourceKeeperRoom() && _.size(roomIntel.getStructures(STRUCTURE_KEEPER_LAIR)) > 0) return;

			harvestRooms.push({roomName, origin, harvestPriority});
		}

		return harvestRooms;
	}
}
