/* global FIND_STRUCTURES FIND_MY_CONSTRUCTION_SITES STRUCTURE_SPAWN OK
STRUCTURE_RAMPART STRUCTURE_WALL STRUCTURE_ROAD STRUCTURE_CONTAINER WORK
STRUCTURE_TOWER UPGRADE_CONTROLLER_POWER RESOURCE_ENERGY */

import balancer from 'excess-energy-balancer';
import cache from 'utils/cache';
import container from 'utils/container';
import hivemind from 'hivemind';
import Role from 'role/role';
import TransporterRole from 'role/transporter';
import utilities from 'utilities';
import {throttle} from 'utils/throttle';
import {ENEMY_STRENGTH_NONE, ENEMY_STRENGTH_NORMAL} from 'room-defense';
import {getResourcesIn} from 'utils/store';
import {isAvoided} from 'utils/avoided-targets';
import {
	getAllowedWork,
	getWantedUpgradeParts,
	hasEnergyBudget,
	isThreatenedByPlayer,
	usesUpgradeBudget,
	WORK_SURPLUS,
	WORK_URGENT,
	WORK_USEFUL,
	WorkKind,
} from 'utils/upgrade-budget';

const AVOIDED_WORK_INTERVAL = 5;
const USEFUL_SITES = new Set<string>(['spawn', 'tower', 'storage', 'extension', 'link', 'container', 'road']);

interface RepairOrder {
	type: 'repair';
	target: Id<Structure>;
	maxHealth: number;
}

interface BuildOrder {
	type: 'build';
	target: Id<ConstructionSite>;
}

interface OrderOption {
	priority: number;
	weight: number;
	type: 'build' | 'repair';
	object: Structure<BuildableStructureConstant>;
	maxHealth?: number;
}

declare global {
	interface BuilderCreep extends Creep {
		memory: BuilderCreepMemory;
		heapMemory: BuilderCreepHeapMemory;
	}

	interface BuilderCreepMemory extends CreepMemory {
		role: 'builder';
		repairing?: boolean;
		order?: RepairOrder | BuildOrder;
	}

	interface BuilderCreepHeapMemory extends CreepHeapMemory {
		// Set while the only work left is avoided or has to wait for energy.
		waitForWorkUntil?: number;
	}

	interface RoomMemory {
		noBuilderNeeded?: number;
	}
}

export default class BuilderRole extends Role {
	transporterRole: TransporterRole;

	/**
	 * Builders stay in their spawn room and build or repair structures.
	 *
	 * When empty, they will gather energy from various sources. Once enough
	 * energy is carried, they will pick a target to build or repair, move to it,
	 * and use their energy for it.
	 * Targets are chosen by priority based on the structure type, missing
	 * hit points, etc.
	 * Energy may be spent on repairing nearby structures (mostly roads) on the
	 * move so less effort is needed to individually maintain these.
	 *
	 * @todo Document memory structure.
	 */
	constructor() {
		super();

		this.transporterRole = new TransporterRole();
	}

	/**
	 * Makes this creep behave like a builder.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 */
	run(creep: BuilderCreep) {
		if (creep.heapMemory.suicideSpawn) {
			this.performRecycle(creep);
			return;
		}

		this.dumpResources(creep);

		if ((creep.memory.repairing || creep.memory.upgrading) && creep.store[RESOURCE_ENERGY] === 0) {
			this.setBuilderState(creep, false);
		}
		else if (!creep.memory.repairing && !creep.memory.upgrading && creep.store.getUsedCapacity() >= creep.store.getCapacity() * 0.9) {
			this.setBuilderState(creep, true);
		}

		if (creep.memory.upgrading) {
			this.performUpgrade(creep);
			return;
		}

		if (creep.memory.repairing) {
			if (
				!this.performRepair(creep)
				&& !(Game.time < creep.heapMemory.waitForWorkUntil)
				&& (creep.room.defense.getEnemyStrength() < ENEMY_STRENGTH_NORMAL || creep.room.controller?.safeMode)
			) {
				creep.room.memory.noBuilderNeeded = Game.time;
				const isFunnelingElsewhere = container.get('FunnelManager').isFunnelingElsewhere(creep.room) && creep.room.getEffectiveAvailableEnergy() < 100_000;
				const isStripmine = creep.room.controller.level >= 6 && creep.room.isStripmine();
				if (creep.room.controller?.level < 8 && !isFunnelingElsewhere && !isStripmine && !creep.room.controller.upgradeBlocked) {
					creep.memory.upgrading = true;
					delete creep.memory.repairing;
					this.performUpgrade(creep);
				}
				else {
					// Prevent draining energy stores or CPU by recycling.
					delete creep.memory.repairing;
					this.performRecycle(creep);
				}
			}

			return;
		}

		if (creep.memory.sourceTarget && !creep.memory.order) {
			delete creep.memory.sourceTarget;
		}

		const deliveringCreeps = creep.room.getCreepsWithOrder('workerCreep', creep.id);
		if (deliveringCreeps.length > 0) {
			creep.moveToRange(deliveringCreeps[0], 1);
			return;
		}

		if (!creep.room.storage || creep.room.getEffectiveAvailableEnergy() > 2500) {
			// @todo Instead of completely circumventing TypeScript, find a way to
			// make energy gathering reusable between multiple roles.
			// @todo Replace with dispatcher calls similar to hauler creeps delivery
			// once all sources are covered by dispatcher.
			this.transporterRole.performGetEnergy(creep as unknown as TransporterCreep);
		}
	}

	dumpResources(creep: BuilderCreep) {
		if (creep.store.getUsedCapacity() === creep.store.getUsedCapacity(RESOURCE_ENERGY)) return;

		for (const resourceType of getResourcesIn(creep.store)) {
			if (resourceType === RESOURCE_ENERGY) continue;

			if (creep.drop(resourceType) === OK) return;
		}
	}

	/**
	 * Puts this creep into or out of repair mode.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 * @param {boolean} repairing
	 *   Whether to start building / repairing or not.
	 */
	setBuilderState(creep: BuilderCreep, repairing: boolean) {
		creep.memory.repairing = repairing;
		delete creep.memory.upgrading;
		delete creep.memory.sourceTarget;
		delete creep.memory.order;
	}

	performUpgrade(creep: BuilderCreep) {
		if (
			(creep.room.defense.getEnemyStrength() >= ENEMY_STRENGTH_NORMAL && !creep.room.controller?.safeMode)
			|| creep.room.find(FIND_MY_CONSTRUCTION_SITES).length > 0
		) {
			delete creep.memory.upgrading;
			delete creep.room.memory.noBuilderNeeded;
			return;
		}

		creep.room.memory.noBuilderNeeded = Game.time;
		const roomHasTooLittleEnergy = usesUpgradeBudget(creep.room)
			? this.getOtherUpgradingParts(creep) >= getWantedUpgradeParts(creep.room)
			: creep.room.storage && creep.room.getEffectiveAvailableEnergy() < 25_000;
		const shouldNotUpgrade = creep.room.controller.level === 8 && !balancer.maySpendEnergyOnGpl();
		const isFunnelingElsewhere = container.get('FunnelManager').isFunnelingElsewhere(creep.room) && creep.room.getEffectiveAvailableEnergy() < 100_000;
		const isStripmine = creep.room.controller.level >= 6 && creep.room.isStripmine();
		if (
			roomHasTooLittleEnergy
			|| shouldNotUpgrade
			|| isFunnelingElsewhere
			|| isStripmine
			|| creep.room.controller.upgradeBlocked
		) {
			// Prevent draining energy stores by recycling.
			this.performRecycle(creep);
			return;
		}

		const controller = creep.room.controller;
		creep.whenInRange(3, controller, () => {
			const result = creep.upgradeController(controller);
			if (controller.level == 8 && result == OK) {
				const amount = Math.min(creep.store[RESOURCE_ENERGY], creep.getActiveBodyparts(WORK) * UPGRADE_CONTROLLER_POWER);
				balancer.recordGplEnergy(amount);
			}
		});
	}

	/**
	 * Counts WORK parts of upgraders and of other builders that are upgrading.
	 *
	 * @param {Creep} creep
	 *   The builder to leave out.
	 *
	 * @return {number}
	 *   The number of WORK parts.
	 */
	getOtherUpgradingParts(creep: BuilderCreep): number {
		// Leaving out recycling builders makes surplus builders leave one at a time.
		const builders = _.filter(creep.room.creepsByRole.builder, (other: BuilderCreep) =>
			other.id !== creep.id && other.memory.upgrading && !other.heapMemory.suicideSpawn);

		return _.sum(creep.room.creepsByRole.upgrader, c => c.getActiveBodyparts(WORK))
			+ _.sum(builders, c => c.getActiveBodyparts(WORK));
	}

	/**
	 * Makes the creep repair damaged buildings.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 *
	 * @return {boolean}
	 *   True if an action was performed.
	 */
	performRepair(creep: BuilderCreep): boolean {
		if (Game.time < creep.heapMemory.waitForWorkUntil) return false;

		if (
			!creep.memory.order || !creep.memory.order.target || !Game.getObjectById(creep.memory.order.target)
			|| !this.isWorkAllowed(creep.room, Game.getObjectById(creep.memory.order.target))
		) {
			this.calculateBuilderTarget(creep);
		}

		if (!creep.memory.order || !creep.memory.order.target || !Game.getObjectById(creep.memory.order.target)) {
			return false;
		}

		if (
			creep.room.defense.getEnemyStrength() > ENEMY_STRENGTH_NORMAL
			&& !creep.room.controller?.safeMode
			&& !([STRUCTURE_SPAWN, STRUCTURE_RAMPART, STRUCTURE_TOWER, STRUCTURE_WALL] as string[]).includes(Game.getObjectById(creep.memory.order.target).structureType)
		) {
			this.calculateBuilderTarget(creep);

			if (!creep.memory.order || !creep.memory.order.target || !Game.getObjectById(creep.memory.order.target)) {
				return false;
			}
		}

		if (creep.memory.order.type === 'repair') {
			const target = Game.getObjectById(creep.memory.order.target);
			let maxHealth = target.hitsMax;
			if (creep.memory.order.maxHealth) {
				maxHealth = creep.memory.order.maxHealth;

				// Repair ramparts past their maxHealth to counteract decaying.
				if (target.structureType === STRUCTURE_RAMPART) {
					maxHealth = Math.min(maxHealth + 10_000, target.hitsMax);
				}
			}

			if (!target.hits || target.hits >= maxHealth) {
				this.calculateBuilderTarget(creep);
				return true;
			}

			this.repairTarget(creep, target);
			return true;
		}

		if (creep.memory.order.type === 'build') {
			const target = Game.getObjectById(creep.memory.order.target);
			this.buildTarget(creep, target);
			return true;
		}

		// Unknown order type, recalculate!
		hivemind.log('creeps', creep.pos.roomName).notify('Unknown order type detected on', creep.name);
		this.calculateBuilderTarget(creep);
		return true;
	}

	/**
	 * Sets a good repair or build target for this creep.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 */
	calculateBuilderTarget(creep: BuilderCreep) {
		delete creep.memory.order;
		delete creep.heapMemory.waitForWorkUntil;

		const options = this.getAvailableBuilderTargets(creep);
		const allowed = options.filter(option => !isAvoided(creep, option.object.id) && this.isWorkAllowed(creep.room, option.object));
		const best: any = utilities.getBestOption(allowed);
		if (!best || best.priority <= 0) {
			// Collecting targets is expensive, so a waiting creep only looks again later.
			if (options.some(option => option.priority > 0 && !allowed.includes(option))) {
				creep.heapMemory.waitForWorkUntil = (Game.time as number) + AVOIDED_WORK_INTERVAL;
			}

			return;
		}

		delete creep.room.memory.noBuilderNeeded;
		creep.memory.order = {
			type: best.type,
			target: best.object.id,
			maxHealth: best.maxHealth,
		};
	}

	/**
	 * Collects information about all damaged or unfinished buildings in the current room.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 *
	 * @return {Array}
	 *   An array of repair or build option objects.
	 */
	getAvailableBuilderTargets(creep: BuilderCreep): OrderOption[] {
		const options: OrderOption[] = [];

		this.addRepairOptions(creep, options);
		this.addBuildOptions(creep, options);

		return options;
	}

	/**
	 * Collects damaged structures with priorities for repairing.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 * @param {Array} options
	 *   An array of repair or build option objects to add to.
	 */
	addRepairOptions(creep: BuilderCreep, options: OrderOption[]) {
		const targets = _.filter(
			this.getAvailableRepairTargets(creep),
			structure => structure.hits < structure.hitsMax
				&& !structure.needsDismantling()
				&& this.isSafePosition(creep, structure.pos),
		);
		for (const target of targets) {
			const option: OrderOption = {
				priority: 3,
				weight: 1 - (target.hits / target.hitsMax),
				type: 'repair',
				object: target,
				maxHealth: null,
			};

			if (target.structureType === STRUCTURE_WALL || target.structureType === STRUCTURE_RAMPART) {
				this.modifyRepairDefensesOption(creep, option, target as (StructureWall | StructureRampart));
			}
			else {
				if (target.hits / target.hitsMax > 0.9) {
					option.priority--;
				}

				if (target.hits / target.hitsMax < 0.2) {
					option.priority++;
				}

				// Roads are not that important, repair only when low.
				if (target.structureType === STRUCTURE_ROAD && target.hits > target.hitsMax / 3) {
					option.priority = 0;
				}

				// Slightly adjust weight so that closer structures get
				// prioritized. Not for walls or Ramparts, though, we want those
				// to be equally strong all arond.
				option.weight -= creep.pos.getRangeTo(target) / 100;
			}

			// For many decaying structures, we don't care if they're "almost" full.
			if ((target.structureType === STRUCTURE_ROAD || target.structureType === STRUCTURE_RAMPART || target.structureType === STRUCTURE_CONTAINER) && target.hits / (option.maxHealth || target.hitsMax) > 0.9 && !this.isWeakCoreRampart(target)) {
				continue;
			}

			// Spread out repairs unless room is under attack. Work that has to wait
			// keeps its priority, so builders know there is something to wait for.
			if (creep.room.defense.getEnemyStrength() === ENEMY_STRENGTH_NONE && this.isWorkAllowed(creep.room, target)) {
				option.priority -= creep.room.getCreepsWithOrder('repair', target.id).length;
			}

			options.push(option);
		}
	}

	getAvailableRepairTargets(creep: BuilderCreep): Array<Structure<BuildableStructureConstant>> {
		// @todo This caching messes up early game builders thinking there's nothing left to do.
		const repairableStructureIds = cache.inHeap('repairStructures:' + creep.room.name, 5, () => {
			const repairableStructures = _.filter(creep.room.structures, (structure: Structure<BuildableStructureConstant>) => {
				// Only buildable structures can be repaired.
				if (!(structure.structureType in CONSTRUCTION_COST)) return false;
				if (structure.hits >= this.getStructureMaxHits(structure)) return false;
				if (structure.needsDismantling()) return false;

				if (structure.structureType === STRUCTURE_ROAD) {
					const isPlannedRoad = creep.room.roomPlanner && creep.room.roomPlanner.isPlannedLocation(structure.pos, STRUCTURE_ROAD);
					const isOperationRoad = creep.room.roomManager && creep.room.roomManager.isOperationRoadPosition(structure.pos);

					// Let old roads decay naturally.
					if (!isPlannedRoad && !isOperationRoad) return false;
				}

				if (
					structure.structureType === STRUCTURE_RAMPART
					&& creep.room.roomPlanner
					&& !creep.room.roomPlanner.isPlannedLocation(structure.pos, 'rampart')
					&& !creep.room.defense.coversCoreStructure(structure.pos)
				) {
					// Let old ramparts decay naturally.
					return false;
				}

				if (
					structure.structureType === STRUCTURE_WALL
					&& creep.room.roomPlanner
					&& !creep.room.roomPlanner.isPlannedLocation(structure.pos, 'wall')
				) {
					// Ignore old walls.
					return false;
				}

				return true;
			});

			return _.map(
				repairableStructures,
				structure => structure.id,
			) as Array<Id<Structure<BuildableStructureConstant>>>;
		});

		return cache.inObject(creep.room, 'repairStructures', 1, () => _.filter(_.map(repairableStructureIds, (id: Id<Structure<BuildableStructureConstant>>) => Game.getObjectById(id))));
	}

	getStructureMaxHits(structure: Structure<BuildableStructureConstant>): number {
		if (structure.structureType !== STRUCTURE_WALL && structure.structureType !== STRUCTURE_RAMPART) return structure.hitsMax;
	
		if (this.isExposedCoreRampart(structure)) return structure.room.defense.getCoreRampartHits(structure);

		let maxHealth = structure.room.defense.getDesiredWallStrength();
		if (
			structure.structureType === STRUCTURE_WALL
			&& structure.room.roomPlanner
			&& structure.room.roomPlanner.isPlannedLocation(structure.pos, 'wall.quad')
		) {
			maxHealth /= 10;
		}

		if (
			structure.structureType === STRUCTURE_RAMPART
			&& structure.room.roomPlanner
			&& structure.room.roomPlanner.isPlannedLocation(structure.pos, 'rampart.ramp')
		) {
			maxHealth /= 10;
		}

		if (
			structure.structureType === STRUCTURE_WALL
			&& structure.room.roomPlanner
			&& (structure.room.roomPlanner.isPlannedLocation(structure.pos, 'wall.blocker')
			|| structure.room.roomPlanner.isPlannedLocation(structure.pos, 'wall.deco'))
		) {
			maxHealth = 10_000;
		}

		return maxHealth;
	}

	isExposedCoreRampart(structure: Structure): boolean {
		return structure.structureType === STRUCTURE_RAMPART
			&& structure.room.defense.hasSafeModeCooldown()
			&& structure.room.defense.coversCoreStructure(structure.pos);
	}

	isWeakCoreRampart(structure: Structure): boolean {
		return this.isExposedCoreRampart(structure) && structure.hits < structure.room.defense.getCoreRampartHits(structure);
	}

	/**
	 * Determines how much stored energy a repair or construction site needs.
	 */
	getWorkKind(room: Room, target: Structure | ConstructionSite): WorkKind {
		if (room.defense.getEnemyStrength() >= ENEMY_STRENGTH_NORMAL) return WORK_URGENT;

		const type = target.structureType;
		const isDefense = type === STRUCTURE_RAMPART || type === STRUCTURE_WALL;
		if ('progressTotal' in target) {
			if (isDefense) return WORK_URGENT;
			if ((type === STRUCTURE_SPAWN || type === STRUCTURE_TOWER) && !room.myStructuresByType[type]?.length) return WORK_URGENT;

			return USEFUL_SITES.has(type) ? WORK_USEFUL : WORK_SURPLUS;
		}

		if (!isDefense) return WORK_URGENT;
		if ((type === STRUCTURE_RAMPART && target.hits < 10_000) || this.isWeakCoreRampart(target)) return WORK_URGENT;
		if (target.hits < hivemind.settings.get('maxWallHealth')[4]) return WORK_USEFUL;

		return target.hits < this.getStructureMaxHits(target as StructureRampart) && isThreatenedByPlayer(room) ? WORK_USEFUL : WORK_SURPLUS;
	}

	isWorkAllowed(room: Room, target: Structure | ConstructionSite): boolean {
		const allowed = getAllowedWork(room);

		return allowed === WORK_SURPLUS || this.getWorkKind(room, target) <= allowed;
	}

	/**
	 * Modifies basic repair order for defense structures.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 * @param {object} option
	 *   The repair order to modify.
	 * @param {Structure} target
	 *   The defensive structure in question.
	 */
	modifyRepairDefensesOption(creep: BuilderCreep, option, target: StructureWall | StructureRampart) {
		option.priority--;
		if (target.structureType === STRUCTURE_WALL) option.priority--;

		// Walls and ramparts get repaired up to a certain health level.
		let maxHealth = this.getStructureMaxHits(target);
		const isWeakCore = this.isWeakCoreRampart(target);

		if (
			(!creep.room.roomPlanner
			|| (!creep.room.roomPlanner.isPlannedLocation(target.pos, 'wall.blocker')
			&& !creep.room.roomPlanner.isPlannedLocation(target.pos, 'wall.deco')))
			&& target.hits >= maxHealth * 0.9 && target.hits < target.hitsMax
			&& !isWeakCore
		) {
			// This has really low priority.
			option.priority = creep.room.controller.level < 8 ? -1 : 0;
			maxHealth = target.hitsMax;
		}

		option.weight = 1 - (target.hits / maxHealth);
		option.maxHealth = maxHealth;

		if (target.structureType === STRUCTURE_RAMPART) {
			if (target.hits < 10_000 && creep.room.controller.level >= 3) {
				// Low ramparts get special treatment so they don't decay.
				option.priority++;
				option.priority++;
				option.weight++;
			}

			if (creep.room.defense.getEnemyStrength() >= ENEMY_STRENGTH_NORMAL) {
				// Repair defenses as much as possible to keep invaders out.
				// @todo Prioritize low HP wall / close to invaders.
				option.priority++;
				option.priority++;
				option.weight++;
			}
			else if (creep.room.getEffectiveAvailableEnergy() < 5000 && target.hits >= 10_000 && !hasEnergyBudget(creep.room)) {
				// Don't strengthen ramparts too much if room is struggling for energy.
				option.priority = -1;
			}
			else if (target.hits < hivemind.settings.get('minWallIntegrity') && creep.room.controller.level >= 6 && creep.room.terminal) {
				// Once we have a terminal, get ramparts to a level where we can
				// comfortably defend the room.
				option.priority++;
			}
		}

		// Core ramparts come before the outer line, unless that is about to decay.
		if (isWeakCore && option.priority > 0) option.priority += 2;
	}

	/**
	 * Collects construction sites with priorities for building.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 * @param {Array} options
	 *   An array of repair or build option objects to add to.
	 */
	addBuildOptions(creep: BuilderCreep, options) {
		const targets = creep.room.find(FIND_MY_CONSTRUCTION_SITES, {
			filter: site => this.isSafePosition(creep, site.pos),
		});
		for (const target of targets) {
			const option = {
				priority: 4,
				weight: target.progress / target.progressTotal,
				type: 'build',
				object: target,
			};

			// Slightly adjust weight so that closer sites get prioritized.
			option.weight -= creep.pos.getRangeTo(target) / 100;

			if (target.progressTotal < 1000) {
				// For things that are build quickly, don't send multiple builders to the
				// same target.
				// @todo Use target.progressTotal - target.progress in relation to
				// assigned builders' stored energy for this decision.
				option.priority -= creep.room.getCreepsWithOrder('build', target.id).length;
			}

			if (target.structureType === STRUCTURE_SPAWN) {
				// Spawns have highest construction priority - we want to make
				// sure moving a spawn always works out. A room without any spawn
				// needs one even more than towers.
				option.priority = _.size(creep.room.myStructuresByType[STRUCTURE_SPAWN]) === 0 ? 8 : 5;
			}

			if (target.structureType === STRUCTURE_TOWER) {
				// A missing tower matters more than repairing ramparts.
				option.priority = 7;
			}

			if (([STRUCTURE_ROAD, STRUCTURE_RAMPART, STRUCTURE_WALL, STRUCTURE_CONTAINER] as string[]).includes(target.structureType)) {
				// Roads and defenses can be built after functional buildings are done.
				option.weight--;
			}

			if (([STRUCTURE_LAB, STRUCTURE_NUKER, STRUCTURE_FACTORY] as string[]).includes(target.structureType)) {
				// Expensive structures should only be built with excess energy.
				option.priority--;
			}

			options.push(option);
		}
	}

	/**
	 * Moves towards a target structure and repairs it once close enough.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 * @param {Structure} target
	 *   The structure to repair.
	 */
	repairTarget(creep: BuilderCreep, target: Structure) {
		creep.whenInRange(3, target, () => {
			creep.repair(target);
		});

		if (creep.pos.getRangeTo(target) > 3) {
			// Also try to repair things that are close by when appropriate.
			this.repairNearby(creep);
		}
	}

	/**
	 * Moves towards a target construction site and builds it once close enough.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 * @param {ConstructionSite} target
	 *   The construction site to build.
	 */
	buildTarget(creep: BuilderCreep, target: ConstructionSite) {
		creep.whenInRange(3, target, () => {
			creep.build(target);
		});

		if (creep.pos.getRangeTo(target) > 3) {
			// Also try to repair things that are close by when appropriate.
			this.repairNearby(creep);
		}
	}

	/**
	 * While not actively working on anything else, use carried energy to repair nearby structures.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 */
	repairNearby(creep: BuilderCreep) {
		if (creep.store[RESOURCE_ENERGY] < creep.store.getCapacity() * 0.7 && creep.store[RESOURCE_ENERGY] > creep.store.getCapacity() * 0.3) return;
		if (throttle(creep.heapMemory._tO)) return;

		const workParts = creep.getActiveBodyparts(WORK);
		if (!workParts) return;

		const needsRepair = _.filter(this.getAvailableRepairTargets(creep), structure => {
			if (creep.pos.getRangeTo(structure.pos) > 3) return false;
			return true;
		});

		for (const structure of needsRepair) {
			const maxHealth = this.getStructureMaxHits(structure);
			if (structure.hits > maxHealth - (workParts * 100)) continue;
			if (!this.isWorkAllowed(creep.room, structure)) continue;

			creep.repair(structure);
			break;
		}
	}
}
