import {getCostMatrix, getDangerMatrix} from 'utils/cost-matrix';
import {handleMapArea} from 'utils/map';

declare global {
	interface Creep {
		_blockingCreepMovement?: Creep | PowerCreep;
		_hasMoveIntent?: boolean;
		_requestedMoveArea?: {
			pos: RoomPosition;
			range: number;
		};
		_alternatePositions?: RoomPosition[];
		_stepAside?: boolean;
	}

	interface PowerCreep {
		_blockingCreepMovement?: Creep | PowerCreep;
		_hasMoveIntent?: boolean;
		_requestedMoveArea?: {
			pos: RoomPosition;
			range: number;
		};
		_alternatePositions?: RoomPosition[];
	}
}

export default class TrafficManager {
	dangerMatrix: CostMatrix;

	setPreferredArea(creep: Creep | PowerCreep, center: RoomPosition, range: number) {
		creep._requestedMoveArea = {
			pos: center,
			range,
		};
	}

	setAlternatePositions(creep: Creep | PowerCreep, positions: RoomPosition[]) {
		creep._alternatePositions = positions;
	}

	hasAlternatePosition(creep: Creep | PowerCreep) {
		return Boolean(creep._requestedMoveArea) || Boolean(creep._alternatePositions);
	}

	setMoving(creep: Creep | PowerCreep) {
		creep._hasMoveIntent = true;
	}

	/**
	 * Notify a creep that it's blocking another one.
	 *
	 * @param {Creep | PowerCreep} creep The creep being blocked.
	 * @param {Creep | PowerCreep} blockingCreep The creep blocking the path.
	 */
	setBlockingCreep(creep: Creep | PowerCreep, blockingCreep: Creep | PowerCreep) {
		blockingCreep._blockingCreepMovement = creep;
	}

	manageTraffic() {
		const powerCreeps = _.filter(Game.powerCreeps, creep => (creep.ticksToLive || 0) > 0 && creep.shard === Game.shard.name);

		// Rescued creeps go first, so others don't take the free tiles around them.
		const marked = _.filter(Game.creeps, creep => creep._stepAside);
		// Drop their own moves first, so they can push each other.
		for (const creep of marked) {
			creep.cancelOrder('move');
			delete creep._hasMoveIntent;
		}

		// What they asked of others was for the way they gave up, and would keep
		// those from being pushed.
		if (marked.length > 0) {
			for (const creep of [..._.values<Creep>(Game.creeps), ...powerCreeps]) {
				if ((creep._blockingCreepMovement as Creep)?._stepAside) delete creep._blockingCreepMovement;
			}
		}

		for (const creep of marked) {
			// Unless an earlier one has pushed it away already.
			if (!creep._hasMoveIntent) this.stepAside(creep);
		}

		// Move blocking creeps if necessary.
		_.each([..._.values<Creep>(Game.creeps), ...powerCreeps], creep => {
			if (!creep._blockingCreepMovement) return;
			if (creep._hasMoveIntent) return;

			const blockedCreep = creep._blockingCreepMovement;
			if (blockedCreep instanceof Creep && blockedCreep.fatigue) return;

			this.dangerMatrix = getDangerMatrix(creep.room.name);

			if (creep.pos.getRangeTo(blockedCreep) === 1) {
				const alternatePosition = this.getAlternateCreepPosition(creep);
				if (alternatePosition) {
					// Move aside for the other creep.
					creep.move(creep.pos.getDirectionTo(alternatePosition));
					blockedCreep.move(blockedCreep.pos.getDirectionTo(creep.pos));
				}
				else {
					// Swap with blocked creep.
					creep.move(creep.pos.getDirectionTo(blockedCreep.pos));
					blockedCreep.move(blockedCreep.pos.getDirectionTo(creep.pos));
				}
			}
			else {
				blockedCreep.moveTo(creep.pos, {range: 1});
			}

			creep._hasMoveIntent = true;
		});
	}

	/**
	 * Replaces a creep's move with one to a neighbouring tile.
	 */
	stepAside(creep: Creep) {
		if (creep.fatigue) return;

		this.dangerMatrix = getDangerMatrix(creep.room.name);
		this.setPreferredArea(creep, creep.pos, 1);
		delete creep._alternatePositions;
		// Creeps without a place of their own may be pushed one tile.
		for (const other of creep.pos.findInRange(FIND_MY_CREEPS, 1)) {
			if (!this.hasAlternatePosition(other)) this.setPreferredArea(other, other.pos, 1);
		}

		// Keeps pushed creeps from pushing this one back.
		creep._hasMoveIntent = true;
		const position = this.getAlternateCreepPosition(creep);
		if (position) creep.move(creep.pos.getDirectionTo(position));
		else delete creep._hasMoveIntent;
	}

	getAlternateCreepPosition(creep: Creep | PowerCreep): RoomPosition | null {
		if (!creep._requestedMoveArea && !creep._alternatePositions) return null;

		let alternatePosition: RoomPosition;
		const costMatrix = getCostMatrix(creep.room.name, {
			singleRoom: Boolean(creep.memory.singleRoom),
		});

		// @todo Prefer moving onto roads / plains instead of swamps.
		const blockingCreeps: Array<Creep | PowerCreep> = [];
		handleMapArea(creep.pos.x, creep.pos.y, (x, y) => {
			// Moving aside must not take a creep into another room.
			if (x === 0 || x === 49 || y === 0 || y === 49) return null;
			if (costMatrix.get(x, y) >= 100) return null;
			if (creep.room.getTerrain().get(x, y) === TERRAIN_MASK_WALL) return null;
			if (this.dangerMatrix.get(x, y) > 0) return null;

			const pos = new RoomPosition(x, y, creep.room.name);
			if (!this.isAvailableAlternatePosition(creep, pos)) return null;

			const blockingCreep = pos.lookFor(LOOK_CREEPS);
			if (blockingCreep.length > 0) {
				blockingCreeps.push(blockingCreep[0]);
				return null;
			}

			const blockingPowerCreep = pos.lookFor(LOOK_POWER_CREEPS);
			if (blockingPowerCreep.length > 0) {
				blockingCreeps.push(blockingPowerCreep[0]);
				return null;
			}

			alternatePosition = pos;
			return false;
		});

		if (!alternatePosition && blockingCreeps.length > 0) {
			// If none of the alternate positions are free, check if
			// neighboring creeps can be pushed aside recursively.
			// @todo This should use BFS instead of DFS so we minimize the
			// number of move operations we have to do.
			// @todo Limit the depth of the search.
			for (const blockingCreep of blockingCreeps) {
				if (!blockingCreep.my) continue;
				if (blockingCreep._hasMoveIntent) continue;
				if (blockingCreep._blockingCreepMovement) continue;
				if (blockingCreep instanceof Creep && blockingCreep.fatigue) continue;

				blockingCreep._hasMoveIntent = true;
				const chainedAlternatePosition = this.getAlternateCreepPosition(blockingCreep);
				if (chainedAlternatePosition) {
					// Move aside for the other creep.
					blockingCreep.move(blockingCreep.pos.getDirectionTo(chainedAlternatePosition));
					return blockingCreep.pos;
				}

				delete blockingCreep._hasMoveIntent;
			}
		}

		if (alternatePosition) {
			creep.room.visual.line(alternatePosition.x, alternatePosition.y, creep.pos.x, creep.pos.y, {
				color: '#00ff00',
			});
		}

		return alternatePosition;
	}

	isAvailableAlternatePosition(creep: Creep | PowerCreep, position: RoomPosition): boolean {
		if (creep._requestedMoveArea && position.getRangeTo(creep._requestedMoveArea.pos) <= creep._requestedMoveArea.range) return true;

		if (creep._alternatePositions) {
			for (const alternatePosition of creep._alternatePositions) {
				if (position.isEqualTo(alternatePosition)) return true;
			}
		}

		return false;
	}
}
