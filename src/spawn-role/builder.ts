/* global FIND_MY_CONSTRUCTION_SITES MOVE WORK CARRY */
/* global STRUCTURE_SPAWN STRUCTURE_TOWER */

import BodyBuilder, {MOVEMENT_MODE_ROAD} from 'creep/body-builder';
import cache from 'utils/cache';
import hivemind from 'hivemind';
import SpawnRole from 'spawn-role/spawn-role';
import {ENEMY_STRENGTH_NORMAL} from 'room-defense';
import {
	BUILDER_MIN_STORED_ENERGY,
	calculateUpgradeParts,
	getAllowedWork,
	getUpgradeReserve,
	hasEnergyBudget,
	isSmallGap,
	isThreatenedByPlayer,
	USEFUL_SITES,
	WORK_SURPLUS,
	WORK_URGENT,
} from 'utils/upgrade-budget';

// About 3 builders at RCL 3.
const BASE_BUILDER_WORK_PARTS = 10;
// Enough to keep ramparts, containers and roads from decaying.
const UPKEEP_WORK_PARTS = 5;

interface BuilderSpawnOption extends SpawnOption {
	size: number;
}

export default class BuilderSpawnRole extends SpawnRole {
	/**
	 * Adds builder spawn options for the given room.
	 *
	 * @param {Room} room
	 *   The room to add spawn options for.
	 */
	getSpawnOptions(room: Room): BuilderSpawnOption[] {
		return this.cacheEmptySpawnOptionsFor(room, 50, () => {
			const maxWorkParts = this.getNeededWorkParts(room);

			let numberWorkParts = 0;
			_.each(room.creepsByRole.builder, creep => {
				numberWorkParts += creep.getActiveBodyparts(WORK) || 0;
			});

			if (numberWorkParts >= maxWorkParts) return [];
			if (hasEnergyBudget(room)) return this.getBudgetedOptions(room, maxWorkParts, numberWorkParts);

			const availableEnergy = room.getEffectiveAvailableEnergy();
			// @todo Use target wall health to determine if we need stronger ramparts.
			const needsStrongerRamparts = room.terminal && this.getLowestRampartValue(room) < 3_000_000 && availableEnergy > 10_000;
			const sites = room.find(FIND_MY_CONSTRUCTION_SITES);
			const needsBuildings = sites.length > 0;
			// Without storage, builders above the base number wait for remote mining.
			const canWait = !room.storage && !room.terminal
				&& numberWorkParts >= BASE_BUILDER_WORK_PARTS
				&& !sites.some(site => site.structureType === STRUCTURE_SPAWN || site.structureType === STRUCTURE_TOWER)
				&& !room.defense.needsCoreRamparts();
			const priority = (needsStrongerRamparts || needsBuildings) ? 4 : 3;

			return [{
				priority: canWait ? 2 : priority,
				weight: 0.5,
				size: room.isEvacuating() ? 3 : null,
			}];
		});
	}

	/**
	 * Gets spawn options for a room where stored energy pays for building.
	 *
	 * @param {Room} room
	 *   The room to add spawn options for.
	 * @param {number} wanted
	 *   The number of WORK parts wanted.
	 * @param {number} existing
	 *   The number of WORK parts builders have already.
	 */
	getBudgetedOptions(room: Room, wanted: number, existing: number): BuilderSpawnOption[] {
		const isThreatened = this.isThreatened(room);
		const missing = wanted - existing;
		if (!isThreatened && existing > 0 && isSmallGap(missing, wanted)) return [];

		// Like budgeted upgraders, unless there is something that should be done soon.
		let priority = existing > 0 ? 2 : 3;
		if (isThreatened || (getAllowedWork(room) !== WORK_URGENT && this.hasUsefulWork(room))) priority = 4;

		return [{
			priority,
			weight: 0.5,
			size: isThreatened ? null : Math.ceil(missing),
		}];
	}

	isThreatened(room: Room): boolean {
		return isThreatenedByPlayer(room) || room.defense.getEnemyStrength() >= ENEMY_STRENGTH_NORMAL;
	}

	// Builders ignore ramparts above this. Walls are not checked.
	needsRampartWork(room: Room): boolean {
		return this.getLowestRampartValue(room) < room.defense.getDesiredWallStrength() * 0.9;
	}

	hasUsefulWork(room: Room): boolean {
		return room.find(FIND_MY_CONSTRUCTION_SITES).some(site => USEFUL_SITES.has(site.structureType))
			|| (this.needsRampartWork(room) && this.getLowestRampartValue(room) < hivemind.settings.get('maxWallHealth')[4])
			|| room.defense.needsCoreRamparts();
	}

	/**
	 * Gets wanted WORK parts for a room with an energy budget and no threat.
	 *
	 * @param {Room} room
	 *   The room to check.
	 *
	 * @return {number}
	 *   The number of work parts needed.
	 */
	getPeacefulWorkParts(room: Room): number {
		const allowed = getAllowedWork(room);
		if (allowed === WORK_URGENT) return UPKEEP_WORK_PARTS;

		const numberConstructionSites = room.find(FIND_MY_CONSTRUCTION_SITES).length;
		const needsRampartWork = this.needsRampartWork(room);
		const hasUsefulWork = this.hasUsefulWork(room);
		const hasSurplusWork = allowed === WORK_SURPLUS && (numberConstructionSites > 0 || needsRampartWork);
		if (!hasUsefulWork && !hasSurplusWork) return UPKEEP_WORK_PARTS;

		const baseParts = BASE_BUILDER_WORK_PARTS + (_.size(room.roomPlanner.getLocations('rampart')) / 10);
		const siteParts = numberConstructionSites / 2;
		const stored = room.getEffectiveAvailableEnergy();
		const rampartFactor = room.terminal && needsRampartWork && stored > 10_000 ? 2.5 : 1;

		// Spend half of the surplus, which leaves the other half for upgrading.
		// Repairing uses 1 energy per WORK part and tick.
		const reserve = getUpgradeReserve(room);
		const surplusParts = Math.max(UPKEEP_WORK_PARTS, Math.min(
			calculateUpgradeParts(Math.max(stored, reserve), reserve, room.memory.upgradeBudget?.surplus || 0, 0.5),
			(baseParts * rampartFactor) + siteParts,
		));

		return hasUsefulWork ? Math.max(baseParts + siteParts, surplusParts) : surplusParts;
	}

	/**
	 * Determine how many work parts we need on builders in this room.
	 *
	 * @param {Room} room
	 *   The room to check.
	 *
	 * @return {number}
	 *   The number of work parts needed.
	 */
	getNeededWorkParts(room: Room): number {
		const numberConstructionSites = room.find(FIND_MY_CONSTRUCTION_SITES).length;
		const hasStorage = room.storage || room.terminal;

		// @todo Check if no construction or repairs are needed so we don't unnecessarily spawn builders.
		if (numberConstructionSites === 0 && room.memory.noBuilderNeeded && Game.time - room.memory.noBuilderNeeded < 1500 && hasStorage && !room.defense.needsCoreRamparts()) {
			return 0;
		}

		const availableEnergy = room.getEffectiveAvailableEnergy();
		const isBudgeted = hasEnergyBudget(room);
		if (hasStorage && (isBudgeted ? availableEnergy <= BUILDER_MIN_STORED_ENERGY : availableEnergy < 5000)) {
			// Wait for room economy to kick in a little.
			return 0;
		}

		if (!room.roomPlanner?.hasRoomPlan()) {
			// No need for builders if there's no plan.
			return 0;
		}

		// With a threat, budgeted rooms follow the rules below.
		if (isBudgeted && !this.isThreatened(room)) return this.getPeacefulWorkParts(room);

		if (room.isEvacuating()) {
			// Just spawn a small builder for keeping roads intact.
			return 1;
		}

		if (hasStorage && availableEnergy < 10_000) {
			// Just spawn a small builder for keeping roads intact. Wait for
			// harvesting to fill up storage.
			return 1;
		}

		if (availableEnergy < 10_000 && _.size(room.creepsByRole.harvester) <= 1) {
			const activeHarvesters = _.size(room.creepsByRole.harvester) + _.filter(Game.creepsByRole['harvester.remote'], (creep: RemoteHarvesterCreep) => creep.memory.sourceRoom === room.name).length;

			// Don't overspawn builders if there's hardly any energy income.
			if (activeHarvesters < _.size(room.sources)) return 1;
		}

		let maxWorkParts = 5;
		if (room.controller.level > 2) {
			maxWorkParts += 5;
		}

		// There are a lot of ramparts in planned rooms, spawn builders appropriately.
		// @todo Only if they are not fully built, of course.
		if (room.roomPlanner && room.controller.level >= 4) {
			maxWorkParts += _.size(room.roomPlanner.getLocations('rampart')) / 10;
		}

		// Add more builders if we have a lot of energy to spare.
		if (!hasStorage) {
			// Small rooms that don't have a storage yet should spawn builders
			// depending on available energy - excess will be used for upgrading.
			maxWorkParts *= 1 + availableEnergy / 3000;
		}
		else if (availableEnergy > 400_000) {
			maxWorkParts *= 2;
		}
		else if (availableEnergy > 200_000) {
			maxWorkParts *= 1.5;
		}

		// Add more builders if we have a terminal, but ramparts are too low to
		// reasonably protect the room.
		if (
			room.terminal && availableEnergy > 10_000
			&& (isBudgeted ? this.needsRampartWork(room) : this.getLowestRampartValue(room) < 3_000_000)
		) {
			maxWorkParts *= 2.5;
		}

		if (room.controller.level > 3) {
			// Spawn more builders depending on total size of current construction sites.
			// @todo Use hitpoints of construction sites vs number of work parts as a guide.
			maxWorkParts += numberConstructionSites / 2;
		}

		return maxWorkParts;
	}

	/**
	 * Gets lowest number of hit points of all ramparts in the room.
	 *
	 * @return {number}
	 *   Number of hits for the lowest rampart.
	 */
	getLowestRampartValue(room: Room): number {
		return cache.inHeap('lowestRampart:' + room.name, 100, () => {
			const ramparts = _.filter(
				room.myStructuresByType[STRUCTURE_RAMPART],
				s => room.roomPlanner?.isPlannedLocation(s.pos, 'rampart')
					&& !room.roomPlanner?.isPlannedLocation(s.pos, 'rampart.ramp'),
			);

			return _.min(ramparts, 'hits').hits;
		});
	}

	/**
	 * Gets the body of a creep to be spawned.
	 *
	 * @param {Room} room
	 *   The room to add spawn options for.
	 * @param {Object} option
	 *   The spawn option for which to generate the body.
	 *
	 * @return {string[]}
	 *   A list of body parts the new creep should consist of.
	 */
	getCreepBody(room: Room, option: BuilderSpawnOption): BodyPartConstant[] {
		return (new BodyBuilder())
			.setWeights({[WORK]: 4, [CARRY]: 3})
			.setMovementMode(MOVEMENT_MODE_ROAD)
			.setPartLimit(WORK, option.size)
			.setEnergyLimit(this.getEnergyLimit(option, Math.min(room.energyCapacityAvailable, Math.max(room.energyCapacityAvailable * 0.9, room.energyAvailable))))
			.build();
	}

	/**
	 * Gets memory for a new creep.
	 *
	 * @param {Room} room
	 *   The room to add spawn options for.
	 * @param {Object} option
	 *   The spawn option for which to generate the body.
	 *
	 * @return {Object}
	 *   The boost compound to use keyed by body part type.
	 */
	getCreepMemory(room: Room): BuilderCreepMemory {
		return {
			role: 'builder',
			singleRoom: room.name,
			operation: 'room:' + room.name,
		};
	}

	/**
	 * Gets which boosts to use on a new creep.
	 *
	 * @param {Room} room
	 *   The room to add spawn options for.
	 * @param {Object} option
	 *   The spawn option for which to generate the body.
	 * @param {string[]} body
	 *   The body generated for this creep.
	 *
	 * @return {Object}
	 *   The boost compound to use keyed by body part type.
	 */
	getCreepBoosts(room: Room, option: BuilderSpawnOption, body: BodyPartConstant[]): Record<string, ResourceConstant> {
		// Only boost if ramparts need a lot of repairs.
		if (room.defense.getEnemyStrength() <= ENEMY_STRENGTH_NORMAL) return {};

		return this.generateCreepBoosts(room, body, WORK, 'repair');
	}
}
