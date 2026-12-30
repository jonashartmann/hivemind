/* global RoomPosition SOURCE_ENERGY_CAPACITY CARRY_CAPACITY
SOURCE_ENERGY_NEUTRAL_CAPACITY ENERGY_REGEN_TIME CONTROLLER_RESERVE_MAX
HARVEST_POWER LOOK_STRUCTURES LOOK_CONSTRUCTION_SITES STRUCTURE_CONTAINER
STRUCTURE_INVADER_CORE */

// @todo Only spawn claimers when the target room is reserved by an enemy, no need to start with harvesters.

import cache from 'utils/cache';
import hivemind from 'hivemind';
import Operation from 'operation/operation';
import PathManager from 'empire/remote-path-manager';
import {decodePosition, encodePosition} from 'utils/serialization';
import {getCostMatrix} from 'utils/cost-matrix';
import {getRoomIntel} from 'room-intel';
import {getUsername} from 'utils/account';
import {isProtectedRoom} from 'utils/safe-room';
import {packPosList, unpackPosList} from 'utils/packrat';

declare global {
	interface RemoteMiningOperationMemory extends OperationMemory {
		type: 'mining';
		status: Record<string, {
			containerId?: Id<StructureContainer>;
			// Blocked tiles, their total hits, and dismantlers spawned since the
			// hits last went down.
			dismantling?: {
				tiles: string[];
				hits: number;
				count: number;
			};
		}>;
	}
}

type BlockedTile = {
	pos: RoomPosition;
	type?: StructureConstant;
	hits?: number;
	reason?: string;
	// Ticks since the room was scanned, if we can't see it.
	age?: number;
};

// Dismantlers to spawn without progress before giving up on an obstacle.
const MAX_DISMANTLERS_WITHOUT_PROGRESS = 2;
// Ticks until a tile we gave up on is tried again.
const NO_PROGRESS_MARK_TICKS = 20_000;

const energyCache: Record<string, number> = {};
// Last logged blocked tiles per source.
const loggedBlocks: Record<string, string> = {};

/**
 * This kind of operation handles all remote mining.
 *
 * It determines source rooms for spawning and delivering resources.
 */
export default class RemoteMiningOperation extends Operation {
	protected memory: RemoteMiningOperationMemory;
	protected pathManager: PathManager;

	/**
	 * Constructs a new RemoteMiningOperation instance.
	 */
	public constructor(name: string) {
		super(name);
		this.memory.type = 'mining';
		this.pathManager = new PathManager();

		if (!this.memory.status) this.memory.status = {};
	}

	/**
	 * Acts on this operation being terminated.
	 *
	 * @todo Remove construction sites for this operation.
	 */
	onTerminate() {}

	/**
	 * Gets a list of active source positions keyed by room name.
	 */
	getMiningLocationsByRoom() {
		if (!hivemind.segmentMemory.isReady()) return {};

		return cache.inHeap('sourceRooms:' + this.name, 1000, () => {
			const result: Record<string, string[]> = {};
			const paths = this.getPaths();

			_.each(paths, (info, sourceLocation) => {
				if (!info.accessible) return;
				if (!result[info.sourceRoom]) result[info.sourceRoom] = [];

				result[info.sourceRoom].push(sourceLocation);
			});

			return result;
		});
	}

	/**
	 * Gets the position of all sources in the room.
	 */
	getSourcePositions(): RoomPosition[] {
		if (!hivemind.segmentMemory.isReady()) return [];

		const roomIntel = getRoomIntel(this.roomName);
		const sourceInfo = roomIntel.getSourcePositions();

		const positions: RoomPosition[] = [];
		for (const source of sourceInfo) {
			positions.push(new RoomPosition(source.x, source.y, this.roomName));
		}

		return positions;
	}

	/**
	 * Gets the room responsible for spawning creeps assigned to the given source.
	 */
	getSourceRoom(sourceLocation: string): string {
		const locations = this.getMiningLocationsByRoom();

		for (const roomName in locations) {
			if (locations[roomName].includes(sourceLocation)) return roomName;
		}

		return null;
	}

	/**
	 * Get best room to spawn claimers for this room.
	 *
	 * @todo Use room with higher rcl or spawn capacity.
	 */
	getClaimerSourceRoom() {
		return _.first(_.keys(this.getMiningLocationsByRoom()));
	}

	/**
	 * Gets the remote paths associated with this operation.
	 */
	getPaths() {
		return cache.inObject(this, 'getPaths', 0, () => {
			if (!hivemind.segmentMemory.isReady()) return {};

			const roomIntel = getRoomIntel(this.roomName);
			const positions = this.getSourcePositions();
			const result: Record<string, {
				accessible: boolean;
				path?: RoomPosition[];
				sourceRoom?: string;
				travelTime?: number;
				requiredCarryParts?: number;
				requiredWorkParts?: number;
			}> = {};
			for (const sourcePos of positions) {
				const sourceLocation = encodePosition(sourcePos);
				if (!this.memory.status[sourceLocation]) this.memory.status[sourceLocation] = {};

				// This has a short caching time since the path manager will do most of
				// the heavy caching. We also want to be able to react in changes
				// to room reservation somewhat quickly.
				const info = cache.inHeap('rmPath:' + sourceLocation, 100, () => {
					const path = this.pathManager.getPathFor(sourcePos);
					if (!path) {
						return {
							accessible: false,
						};
					}

					const sourceRoom = path[path.length - 1].roomName;
					const travelTime = path.length;
					const generatedEnergy = roomIntel.isSourceKeeperRoom()
						? SOURCE_ENERGY_KEEPER_CAPACITY
						: (this.canReserveFrom(sourceRoom) ? SOURCE_ENERGY_CAPACITY : SOURCE_ENERGY_NEUTRAL_CAPACITY);
					const requiredWorkParts = generatedEnergy / ENERGY_REGEN_TIME / HARVEST_POWER;
					const requiredCarryParts = Math.ceil(2 * travelTime * generatedEnergy / ENERGY_REGEN_TIME / CARRY_CAPACITY);
					return {
						accessible: true,
						path: packPosList(path),
						sourceRoom,
						travelTime,
						requiredCarryParts,
						requiredWorkParts,
					};
				});

				if (info.accessible) {
					result[sourceLocation] = {
						accessible: info.accessible,
						path: unpackPosList(info.path),
						sourceRoom: info.sourceRoom,
						travelTime: info.travelTime,
						requiredCarryParts: info.requiredCarryParts,
						requiredWorkParts: info.requiredWorkParts,
					};
				}
				else {
					result[sourceLocation] = {
						accessible: info.accessible,
					};
				}
			}

			return result;
		});
	}

	/**
	 * Checks if the target room is under attack.
	 */
	isUnderAttack(): boolean {
		if (this.hasEnemies(this.roomName)) return true;

		// Check rooms en route as well.
		return cache.inHeap('rmPathSafety:' + this.name, 10, () => {
			const paths = this.getPaths();
			const checkedRooms = {};
			for (const location in paths) {
				const path = paths[location];
				for (const pos of path.path || []) {
					if (pos.roomName === this.roomName) continue;
					if (checkedRooms[pos.roomName]) continue;

					checkedRooms[pos.roomName] = true;
					if (isProtectedRoom(pos.roomName)) continue;

					if (this.hasEnemies(pos.roomName)) return true;
				}
			}

			return false;
		});
	}

	/**
	 * Checks if hostiles were recently seen in a room.
	 */
	hasEnemies(roomName: string): boolean {
		const enemies = Memory.rooms[roomName]?.enemies;

		return enemies && !enemies.safe && enemies.expires > Game.time;
	}

	/**
	 * Gets the position a defender of the given source should move to, if any.
	 */
	getDefenseTarget(sourceLocation: string): RoomPosition | null {
		if (this.hasEnemies(this.roomName) || this.hasInvaderCore()) return decodePosition(sourceLocation);

		// Paths start at the source. Reverse to get the first room on the way there.
		const path = [...(this.getPaths()[sourceLocation]?.path || [])].reverse();
		const threatened = path.find(pos => !isProtectedRoom(pos.roomName) && this.hasEnemies(pos.roomName));
		if (!threatened) return null;

		const tiles = path.filter(pos => pos.roomName === threatened.roomName);

		return tiles[Math.floor(tiles.length / 2)];
	}

	hasInvaderCore(): boolean {
		return Memory.rooms[this.roomName]?.enemies?.hasInvaderCore;
	}

	getTotalEnemyData(): EnemyData {
		const totalEnemyData: EnemyData = {
			parts: {},
			damage: 0,
			heal: 0,
			lastSeen: Game.time,
			safe: false,
			hasInvaderCore: this.hasInvaderCore(),
		};

		for (const roomName of this.getRoomsOnPath()) {
			const roomMemory = Memory.rooms[roomName];
			if (!roomMemory?.enemies || isProtectedRoom(roomName)) continue;
			if (roomMemory.enemies.hasInvaderCore) totalEnemyData.hasInvaderCore = true;
			if (roomMemory.enemies.safe) continue;

			totalEnemyData.damage += roomMemory.enemies.damage;
			totalEnemyData.heal += roomMemory.enemies.heal;
			for (const part in roomMemory.enemies.parts || {}) {
				totalEnemyData.parts[part] = (totalEnemyData.parts[part] || 0) + roomMemory.enemies.parts[part];
			}
		}

		return totalEnemyData;
	}

	estimateRequiredWorkPartsForMaintenance(sourceLocation: string) {
		return cache.inHeap('neededWorkParts:' + sourceLocation, 500, () => {
			let total = 0.7;

			const path = this.getPaths()[sourceLocation];
			for (const position of path.path || []) {
				if (Game.rooms[position.roomName]?.isMine()) continue;

				total += 0.03;
			}

			return Math.ceil(total);
		});
	}

	needsRepairs(sourceLocation: string) {
		return cache.inHeap('needsRepairs:' + sourceLocation, 50, () => {
			const containerPositon = this.getContainerPosition(sourceLocation);
			if (this.getNeededWorkForPosition(containerPositon, STRUCTURE_CONTAINER) > CONTAINER_HITS / 2) return true;

			const path = this.getPaths()[sourceLocation];
			for (const position of path.path || []) {
				if (Game.rooms[position.roomName]?.isMine()) continue;

				// @todo This should depend on whether it's a swamp tile.
				if (this.getNeededWorkForPosition(position, STRUCTURE_ROAD) > ROAD_HITS / 3) return true;
			}

			return false;
		});
	}

	getNeededWork(sourceLocation: string) {
		return cache.inHeap('neededRepairs:' + sourceLocation, 50, () => {
			const containerPositon = this.getContainerPosition(sourceLocation);
			let total = this.getNeededWorkForPosition(containerPositon, STRUCTURE_CONTAINER);

			const path = this.getPaths()[sourceLocation];
			for (const position of path.path || []) {
				if (Game.rooms[position.roomName]?.isMine()) continue;

				total += this.getNeededWorkForPosition(position, STRUCTURE_ROAD);
			}

			return total;
		});
	}

	getNeededWorkForPosition(position: RoomPosition, structureType: BuildableStructureConstant) {
		const room = Game.rooms[position.roomName];
		if (!room) {
			// If we don't have visibility, we treat everything as built.
			return 0;
		}

		const structures = position.lookFor(LOOK_STRUCTURES);
		const structure = _.find(structures, structure => structure.structureType === structureType);
		if (structure) return structure.hitsMax - structure.hits;

		const sites = position.lookFor(LOOK_STRUCTURES);
		const site = _.find(sites, site => site.structureType === structureType);
		if (site) return site.hitsMax * REPAIR_POWER;

		return CONSTRUCTION_COST[structureType] * REPAIR_POWER;
	}

	getRoomsOnPath(sourceLocation?: string): string[] {
		return cache.inHeap('rmPath:' + this.name + ':' + (sourceLocation ?? 'all'), 1000, () => {
			const paths = this.getPaths();
			const result: string[] = [];
			const checkedRooms = {};
			for (const location in paths) {
				if (sourceLocation && location !== sourceLocation) continue;

				const path = paths[location];
				for (const pos of path.path || []) {
					if (checkedRooms[pos.roomName]) continue;

					checkedRooms[pos.roomName] = true;
					result.push(pos.roomName);
				}
			}

			return result;
		});
	}

	canReserveFrom(roomName: string): boolean {
		if (!Game.rooms[roomName] || !Game.rooms[roomName].isMine()) return false;

		const roomIntel = getRoomIntel(this.roomName);
		if (roomIntel.getControllerReservePositionCount() > 1) return Game.rooms[roomName].energyCapacityAvailable >= BODYPART_COST[CLAIM] + BODYPART_COST[MOVE];

		return Game.rooms[roomName].energyCapacityAvailable >= 2 * (BODYPART_COST[CLAIM] + BODYPART_COST[MOVE]);
	}

	/**
	 * Checks if we have an active reservation for the target room.
	 */
	hasReservation(): boolean {
		const room = Game.rooms[this.roomName];
		if (room) return room.controller?.reservation && room.controller.reservation.username === getUsername() && room.controller.reservation.ticksToEnd >= CONTROLLER_RESERVE_MAX * 0.1;

		if (!hivemind.segmentMemory.isReady()) return false;
		const roomIntel = getRoomIntel(this.roomName);
		const reservation = roomIntel.getReservationStatus();
		return reservation && reservation.username === getUsername() && reservation.ticksToEnd >= CONTROLLER_RESERVE_MAX * 0.1;
	}

	/**
	 * Gets the container for the given source, if available.
	 */
	getContainer(sourceLocation: string): StructureContainer | null {
		if (!this.hasContainer(sourceLocation)) return null;
		if (!this.memory.status[sourceLocation]) return null;

		// Will return null if we don't have visibility in the target room.
		return Game.getObjectById<StructureContainer>(this.memory.status[sourceLocation].containerId);
	}

	/**
	 * Checks if a container has already been built near the given source.
	 *
	 * @todo We might have to build another container if the container position
	 * changes at some point.
	 */
	hasContainer(sourceLocation: string): boolean {
		return cache.inObject(this, 'hasContainer:' + sourceLocation, 0, () => {
			if (!this.memory.status[sourceLocation]) return false;

			const paths = this.getPaths();
			if (!paths[sourceLocation] || !paths[sourceLocation].accessible) return false;
	
			if (!Game.rooms[this.roomName]) {
				return Boolean(this.memory.status[sourceLocation].containerId);
			}

			const containerId = this.memory.status[sourceLocation].containerId;
			if (containerId) {
				const container = Game.getObjectById<StructureContainer>(containerId);
				if (!container || container.structureType !== STRUCTURE_CONTAINER) {
					delete this.memory.status[sourceLocation].containerId;
					return false;
				}

				return true;
			}

			const containerPosition = this.getContainerPosition(sourceLocation);
			if (!containerPosition) return false;
			const structures = _.filter(containerPosition.lookFor(LOOK_STRUCTURES), (struct: AnyStructure) => struct.structureType === STRUCTURE_CONTAINER) as StructureContainer[];

			if (structures.length > 0) {
				this.memory.status[sourceLocation].containerId = structures[0].id;
				return true;
			}

			return false;
		});
	}

	/**
	 * Gets the position where the container for a source needs to be built.
	 */
	getContainerPosition(sourceLocation: string): RoomPosition {
		const paths = this.getPaths();
		if (!paths[sourceLocation] || !paths[sourceLocation].accessible) return null;

		return paths[sourceLocation].path[0];
	}

	getEnergyForPickup(sourceLocation: string): number {
		const container = this.getContainer(sourceLocation);
		let total = container?.store?.energy || 0;

		const position = decodePosition(sourceLocation);
		if (!Game.rooms[position.roomName]) return energyCache[sourceLocation] || total;
		for (const resource of position.findInRange(FIND_DROPPED_RESOURCES, 1)) {
			if (resource.resourceType !== RESOURCE_ENERGY) continue;

			total = Number(resource.amount);
		}

		// Keep track of available energy even if we lose visibility of the room.
		energyCache[sourceLocation] = total;
		return total;
	}

	/**
	 * Decides whether haulers need to be spawned for a location.
	 */
	shouldSpawnHaulers(sourceLocation: string): boolean {
		if (this.isUnderAttack()) return false;
		if (!this.hasContainer(sourceLocation)) return false;
		if (this.isPathBlocked(sourceLocation)) return false;

		return true;
	}

	/**
	 * Determines the ideal size of harvesters for a source.
	 */
	getHarvesterSize(sourceLocation: string): number {
		// Make harvester slightly larger if container still needs to be built,
		// since we will spend some ticks building and not harvesting.
		const paths = this.getPaths();
		const multiplier = this.hasContainer(sourceLocation) ? 1 : 1.5;

		return (paths[sourceLocation] && paths[sourceLocation].accessible) ? paths[sourceLocation].requiredWorkParts * multiplier : 0;
	}

	/**
	 * Determines the ideal size of haulers for carrying the output of a source.
	 */
	getHaulerSize(sourceLocation: string): number {
		const paths = this.getPaths();

		if (!paths[sourceLocation]) return 0;
		if (!paths[sourceLocation].accessible) return 0;

		return paths[sourceLocation].requiredCarryParts;
	}

	/**
	 * Determines how many haulers of the given size should be spawned.
	 */
	getHaulerCount(): number {
		// @todo If a round trip is possible before container is full, use a single
		// big hauler.
		return this.hasReservation() ? 2 : 1;
	}

	hasActiveHarvesters(sourceLocation?: string): boolean {
		if (sourceLocation) return _.some(Game.creepsByRole['harvester.remote'], (creep: RemoteHarvesterCreep) => creep.memory.source === sourceLocation);

		for (const pos of this.getSourcePositions()) {
			if (this.hasActiveHarvesters(encodePosition(pos))) return true;
		}

		return false;
	}

	/**
	 * Determines whether the source / room needs a dismantler.
	 */
	needsDismantler(sourceLocation?: string): boolean {
		if (!hivemind.segmentMemory.isReady()) return false;
		if (sourceLocation) return this.getDismantlePositions(sourceLocation).length > 0;

		for (const pos of this.getSourcePositions()) {
			if (this.needsDismantler(encodePosition(pos))) return true;
		}

		return false;
	}

	/**
	 * Determines whether creeps can't get to the source / room.
	 */
	isPathBlocked(sourceLocation?: string): boolean {
		if (sourceLocation) return this.getBlockedTiles(sourceLocation).length > 0;

		return this.getSourcePositions().some(pos => this.isPathBlocked(encodePosition(pos)));
	}

	/**
	 * Gets the positions on the remote path that a dismantler should clear.
	 */
	getDismantlePositions(sourceLocation: string): RoomPosition[] {
		const tiles = this.getBlockedTiles(sourceLocation);

		// Clearing only some of the tiles does not open the path.
		if (tiles.some(tile => tile.reason)) return [];

		return tiles.map(tile => tile.pos);
	}

	/**
	 * Decides whether to send another dismantler, and gives up on obstacles that
	 * don't lose hits.
	 */
	allowsDismantler(sourceLocation: string): boolean {
		const positions = this.getDismantlePositions(sourceLocation);
		const blockers = positions.map(pos => this.getCurrentBlocker(pos));
		// The cached list can be behind: tiles cleared, or just given up on.
		if (blockers.every(blocker => !blocker) || blockers.some(blocker => blocker?.reason)) return false;

		if (!this.memory.status[sourceLocation]) this.memory.status[sourceLocation] = {};
		const status = this.memory.status[sourceLocation];
		const record = status.dismantling;
		const tiles = positions.map(pos => encodePosition(pos));
		const isNewPath = !record || tiles.some(tile => !record.tiles.includes(tile));
		const remembered = isNewPath ? tiles : record.tiles;
		const hits = _.sum(remembered, tile => this.getCurrentBlocker(decodePosition(tile))?.hits ?? 0);

		if (isNewPath || hits <= record.hits * 0.9) {
			status.dismantling = {tiles: remembered, hits, count: 0};
			return true;
		}

		if (record.count < MAX_DISMANTLERS_WITHOUT_PROGRESS) return true;

		// The cached list may not have a rebuilt tile yet, so go by the record.
		const standing = remembered.map(tile => decodePosition(tile)).filter(pos => this.getCurrentBlocker(pos));
		for (const pos of standing) {
			getRoomIntel(pos.roomName).markNoProgress(pos.x, pos.y, Number(Game.time) + NO_PROGRESS_MARK_TICKS);
		}

		delete status.dismantling;
		hivemind.log('strategy', this.roomName).info(
			'Giving up on clearing the path to source', sourceLocation,
			'at', standing.map(pos => encodePosition(pos)).join(', '),
			'after', record.count, 'dismantlers. Hits before:', record.hits, 'now:', hits,
		);

		return false;
	}

	countDismantler(sourceLocation: string) {
		const record = this.memory.status[sourceLocation]?.dismantling;
		if (record) record.count++;
	}

	getCurrentBlocker(pos: RoomPosition) {
		const roomIntel = getRoomIntel(pos.roomName);
		roomIntel.updateBlocker(pos);

		return roomIntel.getBlocker(pos.x, pos.y);
	}

	/**
	 * Gets the obstructed tiles on the remote path.
	 */
	getBlockedTiles(sourceLocation: string): BlockedTile[] {
		if (!hivemind.segmentMemory.isReady()) return [];

		// No dismantlers for SK rooms, they get confused easily...
		const roomIntel = getRoomIntel(this.roomName);
		if (roomIntel.isSourceKeeperRoom()) return [];

		return cache.inHeap('blockedTiles:' + sourceLocation, 100, () => {
			const blockedTiles: BlockedTile[] = [];
			const paths = this.getPaths();
			if (!paths[sourceLocation] || !paths[sourceLocation].accessible) return blockedTiles;

			const path = paths[sourceLocation].path;
			let roomName;
			let matrix;
			// Check path from storage to source.
			for (let i = path.length - 1; i >= 0; i--) {
				const pos = path[i];
				if (pos.roomName !== roomName) {
					// Load cost matrix for the room the path is currently going through.
					roomName = pos.roomName;
					matrix = getCostMatrix(roomName, {
						ignoreMilitary: true,
						allowDanger: true,
					});
				}

				// Don't try to dismantle things in our own rooms.
				if (Game.rooms[roomName]?.isMine()) continue;

				if (matrix.get(pos.x, pos.y) < 100) continue;

				const tile = this.inspectPathTile(pos);
				if (tile) blockedTiles.push(tile);
			}

			this.logBlockedTiles(sourceLocation, blockedTiles);
			if (blockedTiles.length === 0) delete this.memory.status[sourceLocation]?.dismantling;
			// There may be a way around it by now.
			if (blockedTiles.length > 0) this.pathManager.expirePath(sourceLocation);

			return blockedTiles;
		});
	}

	/**
	 * Checks what is in the way on a path tile the cost matrix marks as blocked.
	 *
	 * Invader cores don't count, they are neither blocking nor dismantled.
	 */
	inspectPathTile(pos: RoomPosition): BlockedTile | null {
		const room = Game.rooms[pos.roomName];
		const roomIntel = getRoomIntel(pos.roomName);
		if (!room) {
			const blocker = roomIntel.getBlocker(pos.x, pos.y);
			if (blocker?.type === STRUCTURE_INVADER_CORE) return null;
			// Cleared since the last scan, the cost matrix is just behind.
			if (!blocker && roomIntel.hasBlockerIntel() && !roomIntel.getObstacleCoords().some(({x, y}) => x === pos.x && y === pos.y)) return null;

			return {pos, ...(blocker ?? {reason: 'unknown'}), age: roomIntel.getAge()};
		}

		for (const site of pos.lookFor(LOOK_CONSTRUCTION_SITES)) {
			// Only our own sites can be unwalkable.
			if (site.isWalkable()) continue;

			site.remove();
			hivemind.log('strategy', this.roomName).info('Removing own construction site for', site.structureType, 'blocking a remote path at', encodePosition(pos));
		}

		const blocker = roomIntel.describeBlockers(pos.lookFor(LOOK_STRUCTURES), room);
		// The dismantler may not get to report its last hit.
		if (!blocker) roomIntel.updateBlocker(pos);
		if (!blocker || blocker.type === STRUCTURE_INVADER_CORE) return null;
		if (!blocker.reason && roomIntel.hasNoProgressMark(pos.x, pos.y)) blocker.reason = 'no progress';

		return {pos, ...blocker};
	}

	/**
	 * Logs the blocked tiles of a source whenever they change.
	 */
	logBlockedTiles(sourceLocation: string, tiles: BlockedTile[]) {
		// Hits and intel age change all the time, so they don't count as a change.
		const result = tiles.map(tile => [encodePosition(tile.pos), tile.type, tile.reason].join(' ')).join(',');
		if (result === (loggedBlocks[sourceLocation] ?? '')) return;

		loggedBlocks[sourceLocation] = result;

		const descriptions = tiles.map(tile => [
			encodePosition(tile.pos),
			tile.type ?? 'unknown structure',
			`${tile.hits ?? '?'} hits`,
			tile.reason ? `not clearable: ${tile.reason}` : 'clearable',
			...(tile.age === undefined ? [] : [`intel age ${tile.age}`]),
		].join(', '));
		hivemind.log('strategy', this.roomName).info('Path to source', sourceLocation, tiles.length > 0 ? 'is blocked at ' + descriptions.join('; ') : 'is free again.');
	}

	needsBuilder(sourceLocation: string): boolean {
		if (!hivemind.segmentMemory.isReady()) return false;
		if (!this.hasContainer(sourceLocation)) return true;

		const container = this.getContainer(sourceLocation);
		if (container && container.hits < container.hitsMax / 3) return true;

		return cache.inHeap('needsBuilder:' + sourceLocation, 100, () => {
			const paths = this.getPaths();
			if (!paths[sourceLocation] || !paths[sourceLocation].accessible) return false;

			const path = paths[sourceLocation].path;
			// Check path from storage to source.
			for (let i = path.length - 1; i >= 0; i--) {
				const pos = path[i];
				if (!Game.rooms[pos.roomName] || Game.rooms[pos.roomName].isMine()) continue;

				const road = _.sample(_.filter(pos.lookFor(LOOK_STRUCTURES), s => s.structureType === STRUCTURE_ROAD));
				if (!road || road.hits < road.hitsMax / 5) return true;
			}

			return false;
		});
	}

	isProfitable(): boolean {
		return (this.getStat(RESOURCE_ENERGY) || 0) > 0;
	}

	drawReport(targetPos: string) {
		if (hivemind.settings.get('disableRoomVisuals')) return;

		// @todo Update this report for new hauler pools.
	}
}
