/* global Creep PowerCreep RoomVisual RoomPosition LOOK_CREEPS OK
LOOK_CONSTRUCTION_SITES ERR_NO_PATH LOOK_STRUCTURES LOOK_POWER_CREEPS */

import cache from 'utils/cache';
import container from 'utils/container';
import hivemind from 'hivemind';
import NavMesh from 'utils/nav-mesh';
import settings from 'settings-manager';
import utilities from 'utilities';
import {countTravel, giveUpTravel, hasGivenUp, retryTravel} from 'utils/creep-progress';
import {encodePosition, decodePosition, serializePositionPath, deserializePositionPath} from 'utils/serialization';
import {handleMapArea, isRoomCenter, ROOM_CENTER_RANGE} from 'utils/map';
import type {GetPathOptions} from 'utilities';

declare global {
	interface Creep {
		moveToRange: (target: RoomObject | RoomPosition, range: number, options?: GoToOptions) => boolean;
		whenInRange: (range: number, target: RoomObject | RoomPosition, callback: () => void, options?: GoToOptions) => void;
		setCachedPath: (path: Array<string | number>, reverse?: boolean, distance?: number) => void;
		getCachedPath: () => RoomPosition[] | null;
		hasCachedPath: () => boolean;
		clearCachedPath: () => void;
		hasArrived: () => boolean;
		followCachedPath: (fromGoTo?: boolean) => void;
		getOntoCachedPath: (fromGoTo?: boolean) => boolean;
		manageBlockingCreeps: () => void;
		incrementCachedPathPosition: () => void;
		moveAroundObstacles: () => boolean;
		canMoveOnto: (position: RoomPosition) => boolean;
		goTo: (target: RoomObject | RoomPosition, options?: GoToOptions) => boolean;
		calculateGoToPath: (target: RoomPosition, options?: GoToOptions) => boolean;
		calculatePath: (target: RoomPosition, options?: GoToOptions) => RoomPosition[];
		chase: (target: RoomPosition, range: number) => boolean;
		moveToRoom: (roomName: string, allowDanger?: boolean) => boolean;
		calculateRoomPath: (roomName: string, allowDanger?: boolean) => string[] | null;
		isInRoom: () => boolean;
		interRoomTravel: (targetPos: RoomPosition, allowDanger?: boolean) => boolean;
		moveUsingNavMesh: (targetPos: RoomPosition, options?: GoToOptions) => OK | ERR_NO_PATH;
		getNavMeshMoveTarget: () => string | null;
		stopNavMeshMove: () => void;
	}

	interface PowerCreep {
		moveToRange: (target: RoomObject | RoomPosition, range: number, options?: GoToOptions) => boolean;
		whenInRange: (range: number, target: RoomObject | RoomPosition, callback: () => void, options?: GoToOptions) => void;
		setCachedPath: (path: Array<string | number>, reverse?: boolean, distance?: number) => void;
		getCachedPath: () => RoomPosition[];
		hasCachedPath: () => boolean;
		clearCachedPath: () => void;
		hasArrived: () => boolean;
		followCachedPath: (fromGoTo?: boolean) => void;
		getOntoCachedPath: (fromGoTo?: boolean) => boolean;
		manageBlockingCreeps: () => void;
		incrementCachedPathPosition: () => void;
		moveAroundObstacles: () => boolean;
		canMoveOnto: (position: RoomPosition) => boolean;
		goTo: (target: RoomObject | RoomPosition, options?: GoToOptions) => boolean;
		calculateGoToPath: (target: RoomPosition, options?: GoToOptions) => boolean;
		calculatePath: (target: RoomPosition, options?: GoToOptions) => RoomPosition[];
		moveToRoom: (roomName: string, allowDanger?: boolean) => boolean;
		calculateRoomPath: (roomName: string, allowDanger?: boolean) => string[] | null;
		isInRoom: () => boolean;
		interRoomTravel: (targetPos: RoomPosition, allowDanger?: boolean) => boolean;
		moveUsingNavMesh: (targetPos: RoomPosition, options?: GoToOptions) => OK | ERR_NO_PATH;
		getNavMeshMoveTarget: () => string | null;
		stopNavMeshMove: () => void;
	}

	interface CachedPath {
		path: Array<string | number>;
		position: number;
		arrived?: boolean;
		lastPositions?: Record<number, string>;
		forceGoTo?: number;
	}

	// Path of a direct walk, see walkTo().
	interface DirectWalk {
		target: string;
		path: RoomPosition[];
		lastPos: RoomPosition;
		stuck: number;
	}

	interface CreepMemory {
		cachedPath?: CachedPath;
		go?: {
			lastAccess: number;
			target?: string;
		};
	}

	interface PowerCreepMemory {
		cachedPath?: CachedPath;
		go?: {
			lastAccess: number;
			target?: string;
		};
	}

	interface PathDelay {
		count: number;
		time: number;
		until: number;
	}

	interface PathSearch {
		time: number;
		target: string;
		ops: number;
		incomplete: boolean;
	}

	interface CreepHeapMemory {
		// Failed path search we're backing off from.
		_pathFailure?: PathDelay & {target: string};
		// Failed route searches between rooms, by target.
		_meshFailures?: Map<string, PathDelay>;
		_routeFailures?: Map<string, PathDelay>;
		// Delay before a stuck creep may search again after an expensive repath.
		_repathDelay?: PathDelay;
		_lastSearch?: PathSearch;
		_walk?: DirectWalk;
		_decodedCachedPath?: RoomPosition[];
		_moveBlocked?: boolean;
		_stuckDetection?: [RoomPosition, number];
		_mtrTarget?: string;
		_mtrNextRoom?: string;
		moveWithoutNavMesh?: boolean;
		// Nav mesh path target.
		_nmpt?: string;
		// Nav mesh path index.
		_nmpi?: number;
		// Nav mesh path.
		_nmp?: {
			path?: string[];
			incomplete: boolean;
		};
	}

	interface PowerCreepHeapMemory {
		cachedPath?: CachedPath;
		_pathFailure?: PathDelay & {target: string};
		_meshFailures?: Map<string, PathDelay>;
		_routeFailures?: Map<string, PathDelay>;
		_repathDelay?: PathDelay;
		_lastSearch?: PathSearch;
		_walk?: DirectWalk;
		_decodedCachedPath?: RoomPosition[];
		_moveBlocked?: boolean;
		_stuckDetection?: [RoomPosition, number];
		_mtrTarget?: string;
		_mtrNextRoom?: string;
		moveWithoutNavMesh?: boolean;
		_nmpt?: string;
		_nmp?: {
			path?: string[];
			incomplete: boolean;
		};
		_nmpi?: number;
	}
}

type GoToOptions = {
	range?: number;
	maxRooms?: number;
	allowDanger?: boolean;
	avoidNearbyCreeps?: boolean;
};

const EXPENSIVE_REPATH_OPS = 3000;
const BACK_OFF_MAX_OPS = 500;

/**
 * Counts up a delay of 5, 10, 20, 40, 80 and at most 100 ticks.
 */
function nextDelay(previous?: PathDelay): PathDelay {
	const time: number = Game.time;
	const count = previous && time - previous.time <= 200 ? previous.count + 1 : 1;

	return {count, time, until: time + Math.min(100, 5 * (2 ** (count - 1)))};
}

function isBackingOff(failures: Map<string, PathDelay> | undefined, target: string): boolean {
	return Game.time < failures?.get(target)?.until;
}

/**
 * Updates the failed route searches after searching for a target.
 */
function rememberRouteSearch(target: string, found: boolean, failures = new Map<string, PathDelay>()) {
	for (const [key, failure] of failures) {
		if (Game.time - failure.time > 200) failures.delete(key);
	}

	if (found) failures.delete(target);
	else failures.set(target, nextDelay(failures.get(target)));

	return failures;
}

/**
 * Failed searches are expensive, so don't repeat them every tick.
 *
 * @return {number|undefined}
 *   0 if the position may not be searched right now, a reduced `maxOps` while
 *   backing off from another position, undefined for a normal search.
 */
function getSearchOps(creep: Creep | PowerCreep, targetPos: string): number | undefined {
	const failure = creep.heapMemory._pathFailure;
	if (!failure || Game.time >= failure.until) return undefined;

	return failure.target === targetPos ? 0 : BACK_OFF_MAX_OPS;
}

/**
 * Starts or ends the back-off depending on a search's result.
 */
function recordSearch(creep: Creep | PowerCreep, targetPos: string, failed: boolean) {
	const failure = creep.heapMemory._pathFailure;
	if (!failed) {
		if (failure?.target === targetPos) delete creep.heapMemory._pathFailure;
	}
	else if (!failure || Game.time >= failure.until) {
		creep.heapMemory._pathFailure = {target: targetPos, ...nextDelay(failure)};
	}
}

/**
 * Moves creep within a certain range of a target.
 *
 * @param {RoomObject} target
 *   The target to move towards.
 * @param {number} range
 *   The requested distance toward the target.
 *
 * @return {boolean}
 *   Whether the movement succeeded.
 */
function moveToRange(this: Creep | PowerCreep, target: RoomObject, range: number, options?: GoToOptions): boolean {
	if (!options) options = {};
	options.range = range;
	return this.goTo(target, options);
}

Creep.prototype.moveToRange = moveToRange;

/**
 * Ensures that the creep is in range before performing an operation.
 */
Creep.prototype.whenInRange = function (this: Creep | PowerCreep, range, target, callback, options?: GoToOptions) {
	if (target instanceof RoomObject) {
		target = target.pos;
	}

	container.get('TrafficManager').setPreferredArea(this, target, range);

	const visual = this.room.visual;
	if (visual && !settings.get('disableRoomVisuals') && this.pos.getRangeTo(target) <= range) {
		const color = getVisualizationColor(this);
		visual.rect(
			target.x - range - 0.4,
			target.y - range - 0.4,
			(2 * range) + 0.8,
			(2 * range) + 0.8,
			{
				fill: 'transparent',
				stroke: color,
				lineStyle: 'dashed',
				strokeWidth: 0.2,
			},
		);
	}

	if (this.pos.getRangeTo(target) > range) {
		this.moveToRange(target, range, options);
		return;
	}

	callback();
};

/**
 * Saves a cached path in a creeps memory for use.
 *
 * @param {string[]} path
 *   An array of encoded room positions the path consists of.
 * @param {boolean} reverse
 *   If set, the path is traversed in the opposite direction.
 * @param {number} distance
 *   How close to the end of the path the creep is supposed to travel.
 */
Creep.prototype.setCachedPath = function (this: Creep | PowerCreep, path, reverse, distance) {
	path = _.clone(path);
	if (reverse || distance) {
		const originalPath = deserializePositionPath(path);
		if (reverse) {
			originalPath.reverse();
		}

		if (distance) {
			for (let i = 0; i < distance; i++) {
				originalPath.pop();
			}
		}

		path = serializePositionPath(originalPath);
	}

	delete this.heapMemory._decodedCachedPath;
	this.memory.cachedPath = {
		path,
		position: null,
	};
};

/**
 * Gets the current cached path for a creep.
 *
 * @return {RoomPosition[]}
 *   The creep's cached path as a list of room positions.
 */
Creep.prototype.getCachedPath = function (this: Creep | PowerCreep) {
	if (!this.hasCachedPath()) return null;

	if (
		!this.heapMemory._decodedCachedPath
		|| (
			typeof this.memory.cachedPath.path[0] === 'string'
			&& !decodePosition(this.memory.cachedPath.path[0]).isEqualTo(this.heapMemory._decodedCachedPath[0])
		)
	) {
		this.heapMemory._decodedCachedPath = deserializePositionPath(this.memory.cachedPath.path);
	}

	return this.heapMemory._decodedCachedPath;
};

/**
 * Checks if a creep has a path stored.
 *
 * @return {boolean}
 *   True if the creep has a cached path.
 */
Creep.prototype.hasCachedPath = function (this: Creep | PowerCreep) {
	return typeof this.memory.cachedPath !== 'undefined';
};

/**
 * Clears a creep's stored path.
 */
Creep.prototype.clearCachedPath = function (this: Creep | PowerCreep) {
	delete this.memory.cachedPath;
	delete this.heapMemory._decodedCachedPath;
};

/**
 * Checks if a creep has finished traversing it's stored path.
 *
 * @return {boolean}
 *   True if the creep has arrived.
 */
Creep.prototype.hasArrived = function (this: Creep | PowerCreep) {
	return this.hasCachedPath() && this.memory.cachedPath.arrived;
};

/**
 * Makes a creep follow it's cached path until the end.
 * @todo Sometimes we get stuck on a cicle of "getonit" and "Skip: 1".
 */
// eslint-disable-next-line complexity
Creep.prototype.followCachedPath = function (this: Creep | PowerCreep, fromGoTo) {
	drawCreepMovement(this);

	container.get('TrafficManager').setMoving(this);
	this.heapMemory._moveBlocked = false;
	if (!this.memory.cachedPath || !this.memory.cachedPath.path || _.size(this.memory.cachedPath.path) === 0) {
		this.clearCachedPath();
		hivemind.log('creeps', this.room.name).error(this.name, 'Trying to follow non-existing path');
		return;
	}

	const path = this.getCachedPath();

	if (this.memory.cachedPath.forceGoTo) {
		const pos = path[this.memory.cachedPath.forceGoTo];

		if (this.pos.getRangeTo(pos) > 0) {
			updateStuckDetection(this);

			if (this.pos.getRangeTo(pos) === 1) {
				this.move(this.pos.getDirectionTo(pos));

				// Due to push-behavior we sometimes try to move onto another creep.
				// That creep needs to be pushed away.
				const creep = pos.lookFor(LOOK_CREEPS)[0];
				if (creep) container.get('TrafficManager').setBlockingCreep(this, creep);
				const powerCreep = pos.lookFor(LOOK_POWER_CREEPS)[0];
				if (powerCreep) container.get('TrafficManager').setBlockingCreep(this, powerCreep);
				return;
			}	

			const path = this.calculatePath(pos, {range: 1, avoidNearbyCreeps: this.heapMemory._stuckDetection[1] > 2});
			if (!path || path.length === 0) {
				this.say('no way!');
				return;
			}

			if (settings.get('visualizeCreepMovement') && !settings.get('disableRoomVisuals')) {
				this.room.visual.poly(path, {
					fill: 'transparent',
					stroke: '#f00',
					lineStyle: 'dashed',
					strokeWidth: 0.2,
					opacity: 0.1,
				});
			}

			this.say(`S:${pos.x}x${pos.y}`);

			if (path[0].roomName === this.pos.roomName) {
				this.move(this.pos.getDirectionTo(path[0]));

				// Due to push-behavior we sometimes try to move onto another creep.
				// That creep needs to be pushed away.
				const creep = path[0].lookFor(LOOK_CREEPS)[0];
				if (creep) container.get('TrafficManager').setBlockingCreep(this, creep);
				const powerCreep = path[0].lookFor(LOOK_POWER_CREEPS)[0];
				if (powerCreep) container.get('TrafficManager').setBlockingCreep(this, powerCreep);
			}
			else {
				this.moveTo(path[0]);
			}

			return;
		}

		this.memory.cachedPath.position = this.memory.cachedPath.forceGoTo;
		delete this.memory.cachedPath.forceGoTo;
	}
	else if (!this.memory.cachedPath.position && this.getOntoCachedPath(fromGoTo)) return;

	// Make sure we don't have a string on our hands...
	this.memory.cachedPath.position = Number(this.memory.cachedPath.position);

	this.incrementCachedPathPosition();
	if (this.memory.cachedPath.arrived) return;

	if (this.moveAroundObstacles()) return;

	// Check if we've arrived at the end of our path.
	if (this.memory.cachedPath.position >= path.length - 1) {
		this.memory.cachedPath.arrived = true;
		return;
	}

	// Move towards next position.
	const next = path[this.memory.cachedPath.position + 1];
	if (next.roomName !== this.pos.roomName) {
		// Something went wrong, we must have gone off the path.
		delete this.memory.cachedPath.position;
		return;
	}

	this.move(this.pos.getDirectionTo(next));
	this.manageBlockingCreeps();
};

/**
 * Moves a creep onto its cached path if possible.
 *
 * @return {boolean}
 *   True if we're currently trying to move onto the path, false if we
 *   reached it.
 */
Creep.prototype.getOntoCachedPath = function (this: Creep | PowerCreep, fromGoTo) {
	const target = this.pos.findClosestByRange(this.getCachedPath(), {
		filter: (pos: RoomPosition) => {
			// Try to move to a position on the path that is in the current room.
			if (pos.roomName !== this.room.name) return false;
			// Don't move onto exit tiles when looking to find our path.
			if (pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49) return false;

			// Only try to get on positions not blocked by other creeps.
			return this.canMoveOnto(pos);
		},
	});

	if (!target) {
		// We're not in the correct room to move on this path. Kind of sucks, but try to get there using the default pathfinder anyway.
		// @todo Actually, we might be in the right room, but there are creeps on all parts of the path.
		// goTo() walks to its real target instead, so don't search twice.
		if (fromGoTo) this.heapMemory._moveBlocked = true;
		else getToPathRoom(this);
		return true;
	}

	// Try to get to the closest part of the path.
	if (this.pos.x === target.x && this.pos.y === target.y) {
		// We've arrived on the path, time to get moving along it!
		const path = this.getCachedPath();
		for (const [i, element] of path.entries()) {
			if (this.pos.x === element.x && this.pos.y === element.y && this.pos.roomName === element.roomName) {
				this.memory.cachedPath.position = i;
				break;
			}
		}
	}
	else {
		updateStuckDetection(this);

		const path = this.calculatePath(target);
		if (!path || path.length === 0) {
			this.say('no way!');
			return true;
		}

		if (settings.get('visualizeCreepMovement') && !settings.get('disableRoomVisuals')) {
			this.room.visual.poly(path, {
				fill: 'transparent',
				stroke: '#fff',
				lineStyle: 'dashed',
				strokeWidth: 0.1,
				opacity: 0.5,
			});
		}

		this.say('getonit');

		if (path[0].roomName === this.pos.roomName) {
			this.move(this.pos.getDirectionTo(path[0]));

			const creep = path[0].lookFor(LOOK_CREEPS)[0];
			if (creep) container.get('TrafficManager').setBlockingCreep(this, creep);
			const powerCreep = path[0].lookFor(LOOK_POWER_CREEPS)[0];
			if (powerCreep) container.get('TrafficManager').setBlockingCreep(this, powerCreep);
		}
		else {
			this.moveTo(path[0]);
		}

		return true;
	}

	return false;
};

function getToPathRoom(creep: Creep | PowerCreep): void {
	if (creep.pos.roomName === creep.getCachedPath()[0].roomName) {
		creep.say('Blocked');

		const path = creep.calculatePath(creep.getCachedPath()[0]);
		if (!path || path.length === 0) {
			creep.say('no way!');
			return;
		}

		if (path[0].roomName === creep.pos.roomName) {
			creep.move(creep.pos.getDirectionTo(path[0]));

			const otherCreep = path[0].lookFor(LOOK_CREEPS)[0];
			if (otherCreep) container.get('TrafficManager').setBlockingCreep(creep, otherCreep);

			const powerCreep = path[0].lookFor(LOOK_POWER_CREEPS)[0];
			if (powerCreep) container.get('TrafficManager').setBlockingCreep(creep, powerCreep);
		}
		else {
			creep.moveTo(path[0]);
		}
	}
	else {
		creep.say('Searching');
		if (!walkTo(creep, creep.getCachedPath()[0])) creep.say('no way!');
	}

	creep.heapMemory._moveBlocked = true;
}

/**
 * Walks directly to a position. The path is kept, also across room borders, and
 * only searched again for a new target, or if we left it or got stuck.
 *
 * @return {boolean}
 *   False if there is no path, or we may not search for one right now.
 */
function walkTo(creep: Creep | PowerCreep, target: RoomPosition, options: GoToOptions = {}): boolean {
	const targetPos = encodePosition(target);
	let walk: DirectWalk = creep.heapMemory._walk;
	let index: number = walk?.target === targetPos ? walk.path.findIndex(pos => pos.isEqualTo(creep.pos)) : -1;
	// The end of a partial path is not worth staying on.
	const isOnPath = index >= 0 && (index < walk.path.length - 1 || creep.pos.getRangeTo(target) <= (options.range || 0));
	if (isOnPath) countStuckTicks(creep, walk);

	const isStuck = isOnPath && walk.stuck >= 3 && !(Game.time < creep.heapMemory._repathDelay?.until);
	if (!isOnPath || isStuck) {
		const path = creep.calculatePath(target, {...options, avoidNearbyCreeps: isStuck});
		const search = creep.heapMemory._lastSearch;
		if (path && !(isStuck && search.incomplete)) {
			if (isStuck && search.ops >= EXPENSIVE_REPATH_OPS) creep.heapMemory._repathDelay = nextDelay(creep.heapMemory._repathDelay);
			walk = {target: targetPos, path: [creep.pos, ...path], lastPos: creep.pos, stuck: 0};
			creep.heapMemory._walk = walk;
			index = 0;
		}
		else if (isOnPath) {
			// A failed repath keeps the old path.
			walk.stuck = 0;
		}
		else {
			return false;
		}
	}

	const next = walk.path[index + 1];
	// On an exit tile, standing still takes us into the next room.
	if (next && next.roomName === creep.pos.roomName) moveOneStep(creep, next);

	return true;
}

function countStuckTicks(creep: Creep | PowerCreep, walk: DirectWalk) {
	if (!walk.lastPos.isEqualTo(creep.pos)) walk.stuck = 0;
	else if (!('fatigue' in creep) || !creep.fatigue) walk.stuck++;
	walk.lastPos = creep.pos;
}

/**
 * Moves to an adjacent position and asks creeps in the way to make room.
 */
function moveOneStep(creep: Creep | PowerCreep, position: RoomPosition) {
	creep.move(creep.pos.getDirectionTo(position));

	const otherCreep = position.lookFor(LOOK_CREEPS)[0];
	if (otherCreep) container.get('TrafficManager').setBlockingCreep(creep, otherCreep);

	const powerCreep = position.lookFor(LOOK_POWER_CREEPS)[0];
	if (powerCreep) container.get('TrafficManager').setBlockingCreep(creep, powerCreep);
}

function updateStuckDetection(creep: Creep | PowerCreep) {
	if (!creep.heapMemory._stuckDetection || new RoomPosition(creep.heapMemory._stuckDetection[0].x, creep.heapMemory._stuckDetection[0].y, creep.heapMemory._stuckDetection[0].roomName).getRangeTo(creep.pos) > 0) {
		creep.heapMemory._stuckDetection = [creep.pos, 0];
	}

	if (!('fatigue' in creep) || !creep.fatigue) {
		creep.heapMemory._stuckDetection[1]++;
	}

	creep.room.visual.text(creep.heapMemory._stuckDetection[1].toString(), creep.pos);
}

Creep.prototype.manageBlockingCreeps = function (this: Creep | PowerCreep) {
	const path = this.getCachedPath();
	if (typeof this.memory.cachedPath.position === 'undefined' || this.memory.cachedPath.position === null) {
		for (const pos of path) {
			// @todo Look for the _furthest_ position that is in range 1.
			if (pos.getRangeTo(this.pos) > 1) continue;

			const creep = pos.lookFor(LOOK_CREEPS)[0];
			if (creep) {
				container.get('TrafficManager').setBlockingCreep(this, creep);
				return;
			}

			const powerCreep = pos.lookFor(LOOK_POWER_CREEPS)[0];
			if (powerCreep) {
				container.get('TrafficManager').setBlockingCreep(this, powerCreep);
				return;
			}
		}

		return;
	}

	let pos = path[this.memory.cachedPath.position];
	if (!pos || pos.roomName !== this.pos.roomName) return;
	if (this.pos.x !== pos.x || this.pos.y !== pos.y) {
		// Push away creep on current target tile.
		const creep = pos.lookFor(LOOK_CREEPS)[0];
		if (creep) container.get('TrafficManager').setBlockingCreep(this, creep);
		const powerCreep = pos.lookFor(LOOK_POWER_CREEPS)[0];
		if (powerCreep) container.get('TrafficManager').setBlockingCreep(this, powerCreep);
		return;
	}

	pos = path[this.memory.cachedPath.position + 1];
	if (!pos || pos.roomName !== this.pos.roomName) return;
	if (this.pos.x !== pos.x || this.pos.y !== pos.y) {
		// Push away creep on next target tile.
		const creep = pos.lookFor(LOOK_CREEPS)[0];
		if (creep) container.get('TrafficManager').setBlockingCreep(this, creep);
		const powerCreep = pos.lookFor(LOOK_POWER_CREEPS)[0];
		if (powerCreep) container.get('TrafficManager').setBlockingCreep(this, powerCreep);
	}
};

/**
 * Checks if movement last tick brought us on the next position of our path.
 */
Creep.prototype.incrementCachedPathPosition = function (this: Creep | PowerCreep) {
	// Check if we've already moved onto the next position.
	const path = this.getCachedPath();
	const next = path[this.memory.cachedPath.position + 1];
	if (!next) {
		// Out of range, so we're probably at the end of the path.
		this.memory.cachedPath.arrived = true;
		return;
	}

	if (next.x === this.pos.x && next.y === this.pos.y) {
		this.memory.cachedPath.position++;
		return;
	}

	if (next.roomName !== this.pos.roomName) {
		// We just changed rooms.
		const afterNext = path[this.memory.cachedPath.position + 2];
		if (afterNext && afterNext.roomName === this.pos.roomName && afterNext.getRangeTo(this.pos) <= 1) {
			this.memory.cachedPath.position += 2;
		}
		else if (!afterNext) {
			delete this.memory.cachedPath.forceGoTo;
			delete this.memory.cachedPath.lastPositions;
		}
	}
};

/**
 * Checks if we've been blocked for a while and tries to move around the blockade.
 *
 * @return {boolean}
 *   True if we're currently moving around an obstacle.
 */
Creep.prototype.moveAroundObstacles = function (this: Creep | PowerCreep) {
	const REMEMBER_POSITION_COUNT = 5;

	// Record recent positions the creep has been on.
	// @todo Using Game.time here is unwise in case the creep is being throttled.
	// @todo Push and slice an array instead.
	if (!this.memory.cachedPath.lastPositions) {
		this.memory.cachedPath.lastPositions = {};
	}

	if (!('fatigue' in this) || this.fatigue === 0) {
		// If we're not fatigued, we're kind of stuck.
		this.memory.cachedPath.lastPositions[Game.time % REMEMBER_POSITION_COUNT] = encodePosition(this.pos);
	}

	// Go around obstacles if necessary.
	if (this.memory.cachedPath.forceGoTo) return false;

	// Check if we've moved at all during the previous ticks.
	let stuck = false;
	if (_.size(this.memory.cachedPath.lastPositions) > REMEMBER_POSITION_COUNT / 2) {
		let last = null;
		stuck = true;
		_.each(this.memory.cachedPath.lastPositions, position => {
			if (!last) last = position;
			if (last !== position) {
				// We have been on 2 different positions recently.
				stuck = false;
				return false;
			}

			return null;
		});
	}

	if (!stuck) return false;

	// If a creep is blocking the next spot, tell it to move over if possible.
	this.manageBlockingCreeps();

	// Try to find next free tile on the path.
	let i = this.memory.cachedPath.position + 1;

	const path = this.getCachedPath();
	while (i < path.length) {
		const pos = path[i];
		if (pos.roomName !== this.pos.roomName) {
			// Skip past exit tile in next room.
			i++;
			break;
		}

		if (this.canMoveOnto(pos)) break;

		i++;
	}

	if (i >= path.length) {
		// No free spots until end of path. Let normal pathfinder take over.
		this.memory.cachedPath.arrived = true;
		return true;
	}

	this.memory.cachedPath.forceGoTo = i;
	delete this.memory.cachedPath.lastPositions;

	return false;
};

/**
 * Checks if a creep could occupy the given position.
 *
 * @param {RoomPosition} position
 *   The position to check.
 *
 * @return {boolean}
 *   True if the creep could occupy this position.
 */
Creep.prototype.canMoveOnto = function (this: Creep | PowerCreep, position) {
	const creeps = position.lookFor(LOOK_CREEPS);
	if (creeps.length > 0 && creeps[0].id !== this.id && !isMovingCreep(creeps[0])) return false;

	const powerCreeps = position.lookFor(LOOK_POWER_CREEPS);
	if (powerCreeps.length > 0 && powerCreeps[0].id !== this.id && !isMovingCreep(powerCreeps[0])) return false;

	const structures = position.lookFor(LOOK_STRUCTURES);
	for (const structure of structures) {
		if (!structure.isWalkable()) return false;
	}

	const sites = position.lookFor(LOOK_CONSTRUCTION_SITES);
	for (const site of sites) {
		if (!site.isWalkable()) return false;
	}

	return true;
};

function isMovingCreep(creep: Creep | PowerCreep): boolean {
	if (!creep.my) return false;

	return container.get('TrafficManager').hasAlternatePosition(creep);
}

function drawCreepMovement(creep: Creep | PowerCreep) {
	if (!RoomVisual) return;
	if (!settings.get('visualizeCreepMovement')) return;
	if (settings.get('disableRoomVisuals')) return;

	const target = creep.memory.go?.target ? decodePosition(creep.memory.go.target) : null;

	const color = getVisualizationColor(creep);
	const pathPosition = creep.memory.cachedPath?.position || creep.memory.cachedPath?.forceGoTo;
	if (!pathPosition && target && !settings.get('disableRoomVisuals')) {
		creep.room.visual.line(creep.pos, target, {
			color,
			width: 0.05,
			opacity: 0.5,
		});
		return;
	}

	const path = creep.getCachedPath();

	const steps: RoomPosition[] = [];
	for (let i = pathPosition; i < path.length; i++) {
		const pos = path[i];
		if (pos.roomName !== creep.pos.roomName) break;

		steps.push(pos);
	}

	creep.room.visual.poly(steps, {
		fill: 'transparent',
		stroke: color,
		lineStyle: 'dashed',
		strokeWidth: 0.15,
		opacity: 0.3,
	});

	if (!target) return;

	const lineStartPos = steps.length > 0 ? steps.pop() : creep.pos;
	if (lineStartPos.roomName !== target.roomName) return;

	creep.room.visual.line(lineStartPos, target, {
		color,
		width: 0.15,
		opacity: 0.3,
	});
}

function getVisualizationColor(creep: Creep | PowerCreep) {
	const hue: number = cache.inHeap('creepColor:' + creep.name, 10_000, oldValue => oldValue?.data ?? Math.floor(Math.random() * 360));
	return `hsl(${hue}, 50%, 50%)`;
}

/**
 * Moves a creep using cached paths while moving around obstacles.
 *
 * @param {RoomPosition|RoomObject} target
 *   The target to move towards.
 * @param {object} options
 *   Further optional options for pathfinding consisting of:
 *   - range: How close to the target we need to move.
 *   - maxRooms: Maximum number of rooms for finding a path.
 *
 * @return {boolean}
 *   True if movement is possible and ongoing.
 */
Creep.prototype.goTo = function (this: Creep | PowerCreep, target: RoomObject | RoomPosition, options: GoToOptions) {
	if (!target) return false;
	if (!options) options = {};

	container.get('TrafficManager').setMoving(this);
	if (!this.memory.go || Game.time - this.memory.go.lastAccess > 10) {
		// Reset pathfinder memory.
		this.memory.go = {
			lastAccess: Game.time,
		};
	}

	if (target instanceof RoomObject) {
		target = target.pos;
	}

	const range = options.range || 0;
	this._movementGoal = {pos: target, range};
	const targetPos = encodePosition(target);
	const hasPathToTarget = this.memory.go.target === targetPos && this.hasCachedPath();
	const needsRepath = (this.heapMemory._stuckDetection?.[1] || 0) >= 2
		&& !(Game.time < this.heapMemory._repathDelay?.until);
	if (!hasPathToTarget || needsRepath) {
		if (needsRepath) options.avoidNearbyCreeps = true;
		// A failed repath keeps the old path, but never one to another target.
		if (!this.calculateGoToPath(target, options) && !hasPathToTarget) {
			this.clearCachedPath();
			return false;
		}
	}

	this.memory.go.lastAccess = Game.time;

	if (this.hasArrived()) {
		this.clearCachedPath();

		// The partial path to an unreachable target is used up.
		const failure = this.heapMemory._pathFailure;
		if (failure?.target === targetPos && Game.time < failure.until && this.pos.getRangeTo(target) > range) return false;
	}
	else {
		this.followCachedPath(true);

		if (this.heapMemory._moveBlocked) {
			// Seems like we can't move on the target space for some reason right now.
			// This should be rare, so we walk directly to the target for the rest of the way.
			// @todo Fix
			if (this.pos.getRangeTo(target) > range) {
				if (!walkTo(this, target, options)) return false;
			}
			else if (this.pos.roomName === target.roomName) {
				return false;
			}
		}
	}

	return true;
};

/**
 * Calculates and caches the exact path a creep is supposed to take.
 *
 * @param {RoomPosition} target
 *   The target to move towards.
 * @param {object} options
 *   Further options for pathfinding.
 *   @see Creep.prototype.goTo()
 *
 * @return {boolean}
 *   True if a path was successfully generated.
 */
Creep.prototype.calculateGoToPath = function (this: Creep | PowerCreep, target, options) {
	const targetPos = encodePosition(target);
	const isRepath = this.memory.go.target === targetPos && this.hasCachedPath();
	this.memory.go.target = targetPos;

	const path = this.calculatePath(target, options);
	if (!path) return false;

	if (isRepath) {
		const search = this.heapMemory._lastSearch;
		if (search.incomplete) return false;
		if (search.ops >= EXPENSIVE_REPATH_OPS) this.heapMemory._repathDelay = nextDelay(this.heapMemory._repathDelay);
	}

	this.setCachedPath(serializePositionPath([this.pos, ...path]));
	delete this.heapMemory._stuckDetection;
	return true;
};

Creep.prototype.calculatePath = function (this: Creep | PowerCreep, target: RoomPosition, options?: GoToOptions): RoomPosition[] {
	if (!options) options = {};

	const pfOptions: GetPathOptions = {};
	if (this.memory.singleRoom) {
		if (this.pos.roomName === this.memory.singleRoom) {
			pfOptions.maxRooms = 1;
		}

		pfOptions.singleRoom = this.memory.singleRoom;
	}

	pfOptions.maxRooms = options.maxRooms ?? pfOptions.maxRooms;
	pfOptions.allowDanger = options.allowDanger;
	pfOptions.avoidNearbyCreeps = options.avoidNearbyCreeps;

	// Always allow pathfinding in current room.
	pfOptions.whiteListRooms = [this.pos.roomName];

	const targetPos = encodePosition(target);
	const maxOps = getSearchOps(this, targetPos);
	if (maxOps === 0) return null;
	if (maxOps) pfOptions.maxOps = maxOps;

	// Calculate a path to take.
	const result = utilities.getPath(this.pos, {
		pos: target,
		range: options.range || 0,
	}, false, pfOptions);

	if (!result) return null;

	this.heapMemory._lastSearch = {time: Game.time, target: targetPos, ops: result.ops, incomplete: result.incomplete};
	recordSearch(this, targetPos, result.incomplete);
	if (!result.incomplete) return result.path;

	hivemind.log('creeps', this.room.name).error('No path from', this.pos, 'to', target, 'found!', result.ops, 'ops,', this.heapMemory._pathFailure.count, 'failures');

	return result.path.length > 0 ? result.path : null;
};

/**
 * Moves one step towards a target in this room, around live obstacles. Unlike
 * calculatePath(), no cached cost matrix is used, so destroyed walls don't block.
 *
 * @param {RoomPosition} target
 *   The position to move towards.
 * @param {number} range
 *   How close to get, as for moveTo().
 *
 * @return {boolean}
 *   Whether the target can be reached.
 */
Creep.prototype.chase = function (this: Creep, target: RoomPosition, range: number): boolean {
	const targetPos = encodePosition(target);
	const maxOps = getSearchOps(this, targetPos);
	if (maxOps === 0) return false;
	// Like moveTo(), don't waste a search while we can't move anyway.
	if (this.fatigue) return true;

	const path = this.pos.findPathTo(target, {
		ignoreDestructibleStructures: false,
		maxRooms: 1,
		range,
		...(maxOps && {maxOps}),
	});
	const last = path[path.length - 1];
	const end = last ? new RoomPosition(last.x, last.y, this.pos.roomName) : this.pos;
	const isReachable = end.getRangeTo(target) <= Math.max(1, range);
	recordSearch(this, targetPos, !isReachable);
	if (path.length > 0) this.move(path[0].direction);

	return isReachable;
};

/**
 * Makes this creep move to a certain room.
 *
 * @param {string} roomName
 *   Name of the room to try and move to.
 * @param {boolean} allowDanger
 *   If true, creep may move through unsafe rooms.
 *
 * @return {boolean}
 *   True if movement is possible and ongoing.
 */
Creep.prototype.moveToRoom = function (this: Creep | PowerCreep, roomName, allowDanger) {
	// Make sure we recalculate path if target changes.
	if (this.heapMemory._mtrTarget !== roomName) {
		delete this.heapMemory._mtrNextRoom;
		this.heapMemory._mtrTarget = roomName;
	}

	// Check which room to go to next.
	if (!this.heapMemory._mtrNextRoom || (this.pos.roomName === this.heapMemory._mtrNextRoom && this.isInRoom())) {
		if (isBackingOff(this.heapMemory._routeFailures, roomName)) return false;

		const path = this.calculateRoomPath(roomName, allowDanger);
		// An empty path means we're already there, which is no failure.
		this.heapMemory._routeFailures = rememberRouteSearch(roomName, Boolean(path), this.heapMemory._routeFailures);
		if (_.size(path) < 1) {
			// There is no valid path.
			return false;
		}

		this.heapMemory._mtrNextRoom = path[0];
	}

	// Move to next room.
	const target = new RoomPosition(25, 25, this.heapMemory._mtrNextRoom);
	if (this.pos.getRangeTo(target) > ROOM_CENTER_RANGE) {
		return this.moveToRange(target, ROOM_CENTER_RANGE, {allowDanger});
	}

	return true;
};

/**
 * Generates a list of rooms the creep needs to travel through to get to the target room.
 *
 * @param {string} roomName
 *   Name of the target room for finding a path.
 * @param {boolean} allowDanger
 *   If true, creep may move through unsafe rooms.
 *
 * @return {string[]|null}
 *   An array of room names, not including the current room, or null if no path
 *   could be found.
 */
Creep.prototype.calculateRoomPath = function (this: Creep | PowerCreep, roomName, allowDanger) {
	return this.room.calculateRoomPath(roomName, {allowDanger});
};

Creep.prototype.isInRoom = function (this: Creep | PowerCreep): boolean {
	return this.pos.x > 2 && this.pos.x < 47 && this.pos.y > 2 && this.pos.y < 47;
};

Creep.prototype.interRoomTravel = function (this: Creep | PowerCreep, targetPos, allowDanger = false): boolean {
	const isInTargetRoom = this.pos.roomName === targetPos.roomName;
	if (!isInTargetRoom || (!this.isInRoom() && this.getNavMeshMoveTarget())) {
		if (hasGivenUp(this, targetPos.roomName)) return false;

		if (countTravel(this, targetPos.roomName) && !findOtherRoute(this, targetPos, allowDanger)) {
			giveUpTravel(this, targetPos);
			forgetWay(this);
			return false;
		}

		if (this.heapMemory.moveWithoutNavMesh) {
			if (!this.moveToRoom(targetPos.roomName, allowDanger)) {
				delete this.heapMemory.moveWithoutNavMesh;
				return false;
			}

			return true;
		}

		if (this.moveUsingNavMesh(targetPos, {allowDanger}) !== OK) {
			hivemind.log('creeps').debug(this.name, 'can\'t move from', this.pos.roomName, 'to', targetPos.roomName);
			hivemind.log('creeps').debug(this.name, 'path:', JSON.stringify(this.heapMemory._nmp));

			// No use trying without nav mesh if that just failed.
			if (isBackingOff(this.heapMemory._routeFailures, targetPos.roomName)) return false;

			// Try moving to target room without using nav mesh.
			this.heapMemory.moveWithoutNavMesh = true;
		}

		return true;
	}

	delete this.heapMemory._travel;
	this.stopNavMeshMove();
	return false;
};

/**
 * Forgets the current way to another room, so that it is searched again.
 */
function forgetWay(creep: Creep | PowerCreep) {
	creep.stopNavMeshMove();
	creep.clearCachedPath();
	delete creep.heapMemory._mtrTarget;
	delete creep.heapMemory._mtrNextRoom;
	delete creep.memory.go;
}

/**
 * Looks for a nav mesh route without the exit the creep failed at, once per trip.
 */
function findOtherRoute(creep: Creep | PowerCreep, targetPos: RoomPosition, allowDanger: boolean): boolean {
	const path = creep.heapMemory._nmp?.path;
	if (!path || creep.heapMemory._travel.retried) return false;

	// The end of the route is the target, not an exit.
	const index = creep.heapMemory._nmpi;
	retryTravel(creep, path[index === path.length - 1 ? index - 1 : index]);
	forgetWay(creep);
	creep.heapMemory._meshFailures?.delete(encodePosition(targetPos));
	initNavMemory(creep, targetPos, {allowDanger});

	return Boolean(creep.heapMemory._nmp.path);
}

Creep.prototype.moveUsingNavMesh = function (this: Creep | PowerCreep, targetPos, options: GoToOptions) {
	if (!hivemind.segmentMemory.isReady()) return OK;

	if (!options) options = {};

	initNavMemory(this, targetPos, options);

	if (!this.heapMemory._nmp.path) {
		if (this.moveToRoom(targetPos.roomName, options.allowDanger)) return OK;

		return ERR_NO_PATH;
	}

	const nextPos = decodePosition(this.heapMemory._nmp.path[this.heapMemory._nmpi]);

	// Bugfix for weird cases where travelling through a portal didn't work,
	// leading to extremely far move requests.
	if (this.heapMemory._nmpi > 0 && Game.map.getRoomLinearDistance(nextPos.roomName, this.pos.roomName) > 3) {
		const previousPosition = decodePosition(this.heapMemory._nmp.path[this.heapMemory._nmpi - 1]);
		if (Game.map.getRoomLinearDistance(previousPosition.roomName, this.pos.roomName) <= 3) {
			this.heapMemory._nmpi--;
			return OK;
		}
	}

	const nextRange = getWaypointRange(this, this.heapMemory._nmpi, nextPos);
	if (this.pos.roomName !== nextPos.roomName || this.pos.getRangeTo(nextPos) > nextRange) {
		const moveResult = this.moveToRange(nextPos, nextRange, options);
		if (!moveResult) {
			// Couldn't get to next path target.
			// @todo Recalculate route?
			return ERR_NO_PATH;
		}
	}

	if (Game.rooms[nextPos.roomName]) {
		const portal = _.find(nextPos.lookFor(LOOK_STRUCTURES), s => s.structureType === STRUCTURE_PORTAL) as StructurePortal;
		if (portal) {
			// Step onto portals.
			let portalUsed = false;
			handleMapArea(this.pos.x, this.pos.y, (x, y) => {
				if (x === this.pos.x && y === this.pos.y) return null;

				const portalHere = _.find(this.room.lookForAt(LOOK_STRUCTURES, x, y), s => s.structureType === STRUCTURE_PORTAL) as StructurePortal;
				if (portalHere && portalHere.destination instanceof RoomPosition && portal.destination instanceof RoomPosition && portalHere.destination.roomName === portal.destination.roomName && this.move(this.pos.getDirectionTo(x, y)) === OK) {
					this.heapMemory._nmpi++;
					portalUsed = true;
					return false;
				}

				return null;
			});

			if (portalUsed) return OK;
		}
	}

	// If we reach a waypoint, increment path index.
	if (this.pos.getRangeTo(nextPos) <= 1 && this.heapMemory._nmpi < this.heapMemory._nmp.path.length - 1) {
		if (_.some(nextPos.lookFor(LOOK_STRUCTURES), s => s.structureType === STRUCTURE_PORTAL)) {
			// Step onto portals.
			if (this.move(this.pos.getDirectionTo(nextPos)) === OK) {
				this.heapMemory._nmpi++;
			}

			return OK;
		}

		const newPos = decodePosition(this.heapMemory._nmp.path[this.heapMemory._nmpi + 1]);
		const moveResult = this.moveToRange(newPos, getWaypointRange(this, (this.heapMemory._nmpi as number) + 1, newPos), options);
		if (moveResult) {
			this.heapMemory._nmpi++;
		}
		else {
			// Couldn't get to next path target.
			// @todo Recalculate route?
			return ERR_NO_PATH;
		}
	}

	return OK;
};

// Only the end of the route can be a room center, all other points are exits.
function getWaypointRange(creep: Creep | PowerCreep, index: number, position: RoomPosition): number {
	return index === creep.heapMemory._nmp.path.length - 1 && isRoomCenter(position) ? ROOM_CENTER_RANGE : 1;
}

function initNavMemory(creep: Creep | PowerCreep, targetPos: RoomPosition, options: GoToOptions) {
	// If we already have a path to the target, don't recalculate it.
	const pos = encodePosition(targetPos);
	if (creep.heapMemory._nmpt && creep.heapMemory._nmp && !creep.heapMemory._nmp.incomplete && creep.heapMemory._nmpt === pos) return;

	delete creep.heapMemory.moveWithoutNavMesh;
	creep.heapMemory._nmpt = pos;
	creep.heapMemory._nmpi = 0;
	if (isBackingOff(creep.heapMemory._meshFailures, pos)) {
		creep.heapMemory._nmp = {incomplete: true, path: null};
		return;
	}

	const mesh = new NavMesh();
	const avoid = creep.heapMemory._travel?.avoid;
	const path = mesh.findPath(creep.pos, isRoomCenter(targetPos) ? targetPos.roomName : targetPos, {...options, avoidExit: avoid ? decodePosition(avoid) : undefined});
	creep.heapMemory._meshFailures = rememberRouteSearch(pos, !path.incomplete, creep.heapMemory._meshFailures);
	creep.heapMemory._nmp = {
		incomplete: path.incomplete,
		path: path.path ? _.map(path.path, encodePosition) : null,
	};
}

Creep.prototype.getNavMeshMoveTarget = function (this: Creep | PowerCreep) {
	return this.heapMemory._nmpt;
};

Creep.prototype.stopNavMeshMove = function (this: Creep | PowerCreep) {
	delete this.heapMemory._nmpt;
	delete this.heapMemory._nmp;
	delete this.heapMemory._nmpi;
	delete this.heapMemory.moveWithoutNavMesh;
};

PowerCreep.prototype.moveToRange = Creep.prototype.moveToRange;
PowerCreep.prototype.whenInRange = Creep.prototype.whenInRange;
PowerCreep.prototype.setCachedPath = Creep.prototype.setCachedPath;
PowerCreep.prototype.getCachedPath = Creep.prototype.getCachedPath;
PowerCreep.prototype.hasCachedPath = Creep.prototype.hasCachedPath;
PowerCreep.prototype.clearCachedPath = Creep.prototype.clearCachedPath;
PowerCreep.prototype.hasArrived = Creep.prototype.hasArrived;
PowerCreep.prototype.followCachedPath = Creep.prototype.followCachedPath;
PowerCreep.prototype.getOntoCachedPath = Creep.prototype.getOntoCachedPath;
PowerCreep.prototype.incrementCachedPathPosition = Creep.prototype.incrementCachedPathPosition;
PowerCreep.prototype.moveAroundObstacles = Creep.prototype.moveAroundObstacles;
PowerCreep.prototype.canMoveOnto = Creep.prototype.canMoveOnto;
PowerCreep.prototype.goTo = Creep.prototype.goTo;
PowerCreep.prototype.calculateGoToPath = Creep.prototype.calculateGoToPath;
PowerCreep.prototype.calculatePath = Creep.prototype.calculatePath;
PowerCreep.prototype.moveToRoom = Creep.prototype.moveToRoom;
PowerCreep.prototype.calculateRoomPath = Creep.prototype.calculateRoomPath;
PowerCreep.prototype.manageBlockingCreeps = Creep.prototype.manageBlockingCreeps;
PowerCreep.prototype.isInRoom = Creep.prototype.isInRoom;
PowerCreep.prototype.moveUsingNavMesh = Creep.prototype.moveUsingNavMesh;
PowerCreep.prototype.getNavMeshMoveTarget = Creep.prototype.getNavMeshMoveTarget;
PowerCreep.prototype.stopNavMeshMove = Creep.prototype.stopNavMeshMove;

