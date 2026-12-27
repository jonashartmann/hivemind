/* global PathFinder STRUCTURE_KEEPER_LAIR STRUCTURE_INVADER_CORE WORK
BODYPART_COST DISMANTLE_POWER CREEP_LIFE_TIME SOURCE_ENERGY_NEUTRAL_CAPACITY
ENERGY_REGEN_TIME */

import cache from 'utils/cache';
import getDismantlerBody from 'creep/dismantler-body';
import hivemind from 'hivemind';
import {encodePosition} from 'utils/serialization';
import {getRoomIntel} from 'room-intel';
import {handleMapArea} from 'utils/map';
import {packPosList, unpackPosList} from 'utils/packrat';

// Ticks within which dismantling obstacles on a path has to pay off.
const CLEARING_PAYOFF_TICKS = 10_000;

declare global {
	type RemotePathMemory = {
		generated: number;
		path: string;
	};
}

export default class RemotePathManager {
	getPathFor(sourcePosition: RoomPosition): RoomPosition[] | null {
		if (!hivemind.segmentMemory.isReady()) return null;

		const key = 'remotePath:' + encodePosition(sourcePosition);
		if (!hivemind.segmentMemory.has(key)) {
			hivemind.segmentMemory.set(key, {});
		}

		const memory: RemotePathMemory = hivemind.segmentMemory.get(key);
		if (memory.generated && !hivemind.hasIntervalPassed(5000, memory.generated)) {
			if (!memory.path) return null;

			return unpackPosList(memory.path);
		}

		const availableSourceRooms = _.filter(Game.myRooms, r => Game.map.getRoomLinearDistance(sourcePosition.roomName, r.name) <= hivemind.settings.get('maxRemoteMineRoomDistance'));
		const sortedByDist = _.sortBy(availableSourceRooms, r => Game.map.getRoomLinearDistance(sourcePosition.roomName, r.name));

		let minPath;
		let minPathLength = hivemind.settings.get('maxRemoteMinePathLength') + 50;
		for (const room of sortedByDist) {
			// Disregard rooms that are too far away to reach quickly.
			const cannotFindShorterPath = Game.map.getRoomLinearDistance(sourcePosition.roomName, room.name) > Math.ceil(minPathLength / 50);
			if (minPathLength < hivemind.settings.get('maxRemoteMinePathLength') && cannotFindShorterPath) continue;
			if (!room.roomPlanner) continue;

			const storagePos = room.roomPlanner.getLocations('storage')[0];
			if (!storagePos) continue;

			const path = this.findPath(sourcePosition, storagePos, room);
			if (!path || path.length >= minPathLength) continue;

			minPath = path;
			minPathLength = path.length;
		}

		// @todo Register this path so we know which rooms it touches.
		memory.generated = Game.time;
		memory.path = minPath ? packPosList(minPath) : null;

		return minPath;
	}

	/**
	 * Makes the next lookup search again if the path for a source is old.
	 *
	 * Meant for blocked paths. A missing path is not retried early.
	 */
	expirePath(sourceLocation: string) {
		const memory: RemotePathMemory = hivemind.segmentMemory.get('remotePath:' + sourceLocation);
		if (memory?.path && hivemind.hasIntervalPassed(1000, memory.generated)) memory.generated = 0;
	}

	/**
	 * Searches a path from a source to a room's storage.
	 *
	 * The path only leads through obstacles if dismantling them pays off.
	 */
	findPath(sourcePosition: RoomPosition, storagePos: RoomPosition, room: Room): RoomPosition[] | null {
		const search = (blockAll: boolean) => {
			const result = PathFinder.search(sourcePosition, {pos: storagePos, range: 1}, {
				plainCost: 2,
				swampCost: (room.storage || room.terminal) ? 3 : 10,
				maxOps: 10_000, // The default 2000 can be too little even at a distance of only 2 rooms.
				roomCallback: roomName => this.getRemotePathCostMatrix(roomName, sourcePosition.roomName === roomName, blockAll),
				heuristicWeight: 1,
			});

			return !result || result.incomplete ? null : result.path;
		};

		// Dismantlers are never sent to source keeper rooms.
		if (!getRoomIntel(sourcePosition.roomName).isSourceKeeperRoom()) {
			const path = search(false);
			if (!path || this.isWorthClearing(path, room)) return path;
		}

		return search(true);
	}

	/**
	 * Checks if a source earns more than dismantling all obstacles on its path costs.
	 */
	isWorthClearing(path: RoomPosition[], room: Room): boolean {
		let hits = 0;
		for (const pos of path) {
			if (Game.rooms[pos.roomName]?.isMine()) continue;

			const blocker = getRoomIntel(pos.roomName).getBlocker(pos.x, pos.y);
			if (blocker && !blocker.reason) hits += blocker.hits;
		}

		if (hits === 0) return true;

		const body = getDismantlerBody(room.energyCapacityAvailable);
		const workParts = body.filter(part => part === WORK).length;
		if (workParts === 0) return false;

		const clearingTicks = hits / (workParts * DISMANTLE_POWER);
		const dismantlers = Math.ceil(clearingTicks / (CREEP_LIFE_TIME - path.length));
		const bodyCost = _.sum(body, part => BODYPART_COST[part]);

		return SOURCE_ENERGY_NEUTRAL_CAPACITY / ENERGY_REGEN_TIME * (CLEARING_PAYOFF_TICKS - clearingTicks) > dismantlers * bodyCost;
	}

	getRemotePathCostMatrix(roomName: string, isTargetRoom: boolean, blockAll: boolean): CostMatrix | false {
		const roomIntel = getRoomIntel(roomName);
		const key = ['remotePathManagerCostMatrix', roomName, isTargetRoom, blockAll, roomIntel.getLastScan(), roomIntel.getLastMarkEnd()].join(':');

		return cache.inHeap(key, 1000, () => {
			// Don't path through rooms owned by other players.
			if (roomIntel.isOwned()) return false;

			// Initialize a cost matrix for this room.
			const isMyRoom = Game.rooms[roomName] && Game.rooms[roomName].isMine();
			const matrix = isMyRoom ? Game.rooms[roomName].roomPlanner.getNavigationMatrix().clone() : new PathFinder.CostMatrix();

			// @todo Set to 1 for each road used by _other_ active remote mining paths in this room.
			// This should lead to paths converging to reuse road sections where possible.
			// For now, we just use road locations from intel as a guide.
			const roads = roomIntel.getRoadCoords();
			for (const road of roads) {
				if (matrix.get(road.x, road.y) === 0) matrix.set(road.x, road.y, 1);
			}

			if (!isMyRoom) {
				for (const {x, y} of roomIntel.getObstacleCoords()) {
					matrix.set(x, y, this.getObstacleCost(roomName, x, y, blockAll));
				}
			}

			if (!isTargetRoom && _.size(roomIntel.getStructures(STRUCTURE_KEEPER_LAIR)) > 0) {
				// Disallow areas around source keeper sources.
				_.each(roomIntel.getSourcePositions(), sourceInfo => {
					handleMapArea(sourceInfo.x, sourceInfo.y, (x, y) => {
						matrix.set(x, y, 255);
					}, 4);
				});

				// Disallow areas around source keeper sources.
				const sourcePositions = roomIntel.getSourcePositions();
				for (const sourceInfo of sourcePositions) {
					handleMapArea(sourceInfo.x, sourceInfo.y, (x, y) => {
						matrix.set(x, y, 255);
					}, 4);
				}

				// Disallow areas around source keeper minerals.
				const mineralPositions = roomIntel.getMineralPositions();
				for (const mineralInfo of mineralPositions) {
					handleMapArea(mineralInfo.x, mineralInfo.y, (x, y) => {
						matrix.set(x, y, 255);
					}, 4);
				}
			}

			return matrix;
		});
	}

	/**
	 * Gets the path cost of an obstacle tile in a room that is not ours.
	 */
	getObstacleCost(roomName: string, x: number, y: number, blockAll: boolean): number {
		const roomIntel = getRoomIntel(roomName);
		const blocker = roomIntel.getBlocker(x, y);

		// Without a record it's one of our construction sites, which gets removed
		// once we see it. Unless the intel is too old to have records at all.
		if (!blocker) return roomIntel.hasBlockerIntel() ? 20 : 255;

		// Invader cores are temporary and don't count as blocking.
		if (blocker.type === STRUCTURE_INVADER_CORE) return 50;
		if (blocker.reason || blockAll) return 255;

		return Math.min(200, 20 + (blocker.hits / 5000));
	}
}
