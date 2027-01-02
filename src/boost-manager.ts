import cache from 'utils/cache';
import {ENEMY_STRENGTH_NORMAL} from 'room-defense';

// Roles that work in their own room and neither fight nor repair, so they also
// do their job without a boost. The only boosted harvesters are mineral harvesters.
const OPTIONAL_BOOST_ROLES = new Set(['upgrader', 'harvester']);

// Age up to which a creep with an optional boost waits for its lab to be ready.
const OPTIONAL_BOOST_MAX_AGE = 100;

declare global {
	interface Room {
		boostManager?: BoostManager;
	}

	interface Memory {
		boost: BoostManagerMemory;
	}

	interface StructureLab {
		hasBoostedThisTick?: boolean;
	}

	type AvailableBoosts = Partial<Record<ResourceConstant, {
		effect: number;
		available: number;
	}>>;
}

type BoostManagerMemory = {
	creeps: Record<string, Partial<Record<ResourceConstant, number>>>;
	labs: Record<Id<StructureLab>, ResourceConstant>;
};

type AvailableBoosts = Partial<Record<ResourceConstant, {
	effect: number;
	available: number;
}>>;

export default class BoostManager {
	memory: BoostManagerMemory;
	room: Room;

	public constructor(room: Room) {
		this.room = room;

		if (!Memory.boost) Memory.boost = {creeps: {}, labs: {}};

		this.memory = Memory.boost;

		this.cleanBoostMemory();
	}

	public canSpawnBoostedCreeps(): boolean {
		if (this.room.isEvacuating()) return false;

		return this.getAllLabs().length > 0;
	}

	public isLabUsedForBoosting(labId: Id<StructureLab>): boolean {
		if (this.memory.labs[labId]) return true;

		return false;
	}

	public getRequiredBoostType(labId: Id<StructureLab>): ResourceConstant {
		return this.memory.labs[labId];
	}

	public getRequiredBoostAmount(labId: Id<StructureLab>): number {
		if (!this.isLabUsedForBoosting(labId)) return 0;

		return this.getNumberOfPartsToBoost(labId) * LAB_BOOST_MINERAL;
	}

	public getRequiredEnergyAmount(labId: Id<StructureLab>): number {
		if (!this.isLabUsedForBoosting(labId)) return 0;

		return this.getNumberOfPartsToBoost(labId) * LAB_BOOST_ENERGY;
	}

	/**
	 * Prepares memory for boosting a new creep.
	 *
	 * @param {string} creepName
	 *   Name of the creep to boost.
	 * @param {object} boosts
	 *   List of resource types to use for boosting, indexed by body part.
	 */
	public markForBoosting(creepName: string, boosts: Partial<Record<ResourceConstant, number>>) {
		this.memory.creeps[creepName] = boosts;
	}

	public manageBoostLabs() {
		// Before assigning labs, so defenders can use them in the same tick.
		this.cancelOptionalBoostsWhenThreatened();

		const boosts = this.getAllRequestedBoosts();
		this.ensureBoostsHaveLabAssigned(boosts);
	}

	/**
	 * Overrides a creep's default logic while it's being boosted.
	 *
	 * @param {Creep} creep
	 *   The creep to manage.
	 *
	 * @return {boolean}
	 *   True if we're currently overriding the creep's logic.
	 */
	public overrideCreepLogic(creep: Creep): boolean {
		if (!this.creepNeedsBoosting(creep)) return false;

		// @todo If the creep has claim parts, it cannot be boosted.
		if (creep.ticksToLive < CREEP_LIFE_TIME * 0.7) {
			this.cancelBoosts(creep.name);
			return false;
		}

		// @todo Also cancel mandatory boosts whose minerals are gone.
		if (this.isOptionalCreep(creep.name)) {
			this.cancelHopelessBoosts(creep);
			if (!this.creepNeedsBoosting(creep)) return false;
		}

		const targetLab = this.getBestLabForBoosting(creep);
		if (!targetLab) {
			// Wait around until labs are ready.
			creep.whenInRange(5, creep.room.controller, () => {});
			return true;
		}

		this.boostCreepAtLab(creep, targetLab);

		return true;
	}

	public getBoostLabs(): StructureLab[] {
		return _.filter(this.getAllLabs(), lab => this.isLabUsedForBoosting(lab.id));
	}

	/**
	 * Checks if a reserved lab's boost is needed by a creep that can't do its
	 * job without it.
	 */
	public needsHelper(): boolean {
		return this.getBoostLabs().length > this.getOptionalBoostLabs().length;
	}

	/**
	 * Gets labs that transporters have to fill or empty for optional boosts.
	 */
	public getTransporterBoostLabs(): StructureLab[] {
		// A helper does this work if there is one.
		if (_.size(this.room.creepsByRole.helper) > 0) return [];

		return this.getOptionalBoostLabs();
	}

	public getAllLabs(): StructureLab[] {
		return _.filter(this.room.myStructuresByType[STRUCTURE_LAB], s => s.isOperational());
	}

	/**
	 * Collects available boosts in a room, filtered by effect.
	 *
	 * @param {string} type
	 *   The effect name we want to use for boosting.
	 *
	 * @return {object}
	 *   An object keyed by mineral type, containing information about the available
	 *   boost effect and number of parts that can be boosted.
	 */
	public getAvailableBoosts(type: string): AvailableBoosts {
		const availableBoosts = cache.inObject(
			this.room,
			'availableBoosts',
			1,
			() => {
				const boosts: Record<string, AvailableBoosts> = {};

				const storage = this.room.storage || {store: {}};
				const terminal = this.room.terminal || {store: {}};
				const availableResourceTypes = _.union(_.keys(storage.store), _.keys(terminal.store));
				const requestedBoosts = this.getAllRequestedBoosts();
				if ((storage.store[RESOURCE_ENERGY] || 0) + (terminal.store[RESOURCE_ENERGY] || 0) < 2500) return boosts;

				_.each(BOOSTS, mineralBoosts => {
					for (const resourceType in mineralBoosts) {
						if (!availableResourceTypes.includes(resourceType)) continue;

						const boostValues = mineralBoosts[resourceType];
						_.each(boostValues, (boostValue, boostType) => {
							if (!boosts[boostType]) {
								boosts[boostType] = {};
							}

							boosts[boostType][resourceType] = {
								effect: boostValue,
								available: Math.floor(this.room.getCurrentResourceAmount(resourceType) / LAB_BOOST_MINERAL) - (requestedBoosts[resourceType] || 0),
							};
						});
					}
				});

				return boosts;
			},
		);

		return availableBoosts[type] || {};
	}

	private getLabsForBoosts(boosts: Partial<Record<ResourceConstant, number>>): StructureLab[] {
		const boostLabs = this.getBoostLabs();
		return _.filter(boostLabs, lab => boosts[this.memory.labs[lab.id]]);
	}

	private boostCreepAtLab(creep: Creep, lab: StructureLab) {
		const resourceType = this.memory.labs[lab.id];
		const amount = this.memory.creeps[creep.name][resourceType];

		creep.whenInRange(1, lab, () => {
			if (!this.isLabReady(lab, resourceType, amount)) return;
			if (lab.hasBoostedThisTick) return;

			// @todo When waiting, give way to any other creeps so as to not block them.

			// If there is enough energy and resources, boost!
			if (lab.boostCreep(creep) === OK) {
				// Prevent trying to boost another creep with this lab during this tick.
				lab.hasBoostedThisTick = true;

				// Awesome, boost has been applied (in theory).
				// Clear memory, to prevent trying to boost again.
				this.removeBoost(creep.name, resourceType);
			}
		});
	}

	private getOptionalBoostLabs(): StructureLab[] {
		return _.filter(this.getBoostLabs(), lab => !_.some(this.memory.creeps, (boosts, creepName) =>
			boosts[this.memory.labs[lab.id]]
			&& Game.creeps[creepName]?.room?.name === this.room.name
			&& !this.isOptionalCreep(creepName),
		));
	}

	private isOptionalCreep(creepName: string): boolean {
		return OPTIONAL_BOOST_ROLES.has(Game.creeps[creepName]?.memory.role);
	}

	private isLabReady(lab: StructureLab, resourceType: ResourceConstant, parts: number): boolean {
		return lab.mineralType === resourceType
			&& lab.store.getUsedCapacity(resourceType) >= parts * LAB_BOOST_MINERAL
			&& lab.store.getUsedCapacity(RESOURCE_ENERGY) >= parts * LAB_BOOST_ENERGY;
	}

	private getLabReservedFor(resourceType: ResourceConstant): StructureLab {
		return _.find(this.getAllLabs(), lab => this.memory.labs[lab.id] === resourceType);
	}

	/**
	 * Cancels a creep's boosts that it has no lab or mineral for, or has been
	 * waiting on for too long.
	 */
	private cancelHopelessBoosts(creep: Creep) {
		const isLate = CREEP_LIFE_TIME - creep.ticksToLive > OPTIONAL_BOOST_MAX_AGE;
		for (const resourceType of _.keys(this.memory.creeps[creep.name]) as ResourceConstant[]) {
			const parts = this.memory.creeps[creep.name][resourceType];
			const lab = this.getLabReservedFor(resourceType);

			if (
				!lab
				|| !this.isMineralAvailable(lab, resourceType, parts)
				|| (isLate && !this.isLabReady(lab, resourceType, parts))
			) this.removeBoost(creep.name, resourceType);
		}
	}

	private isMineralAvailable(lab: StructureLab, resourceType: ResourceConstant, parts: number): boolean {
		const amount = Number(this.room.getCurrentResourceAmount(resourceType))
			+ Number(lab.store.getUsedCapacity(resourceType))
			+ Number(_.sum(this.room.creepsByRole.helper, (helper: Creep) => helper.store.getUsedCapacity(resourceType)));

		return amount >= parts * LAB_BOOST_MINERAL;
	}

	private cancelOptionalBoostsWhenThreatened() {
		const creepNames = _.filter(_.keys(this.memory.creeps), creepName =>
			Game.creeps[creepName]?.room?.name === this.room.name && this.isOptionalCreep(creepName),
		);
		if (creepNames.length === 0 || this.room.defense.getEnemyStrength() < ENEMY_STRENGTH_NORMAL) return;

		for (const creepName of creepNames) {
			this.cancelBoosts(creepName);
		}
	}

	private cancelBoosts(creepName: string) {
		for (const resourceType of _.keys(this.memory.creeps[creepName]) as ResourceConstant[]) {
			this.removeBoost(creepName, resourceType);
		}
	}

	/**
	 * Forgets a creep's boost and releases the lab if nobody else needs it.
	 */
	private removeBoost(creepName: string, resourceType: ResourceConstant) {
		// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
		delete this.memory.creeps[creepName][resourceType];
		if (_.keys(this.memory.creeps[creepName]).length === 0) {
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete this.memory.creeps[creepName];
		}

		const lab = this.getLabReservedFor(resourceType);
		if (lab) this.ensureLabIsStillNeededForBoosting(lab);
	}

	private ensureLabIsStillNeededForBoosting(lab: StructureLab) {
		const resourceType = this.memory.labs[lab.id];
		const needsThisBoost = _.find(this.memory.creeps, (boosts, creepName) => boosts[resourceType] && Game.creeps[creepName]?.pos?.roomName === this.room.name);

		if (!needsThisBoost) delete this.memory.labs[lab.id];
	}

	/**
	 * Removes memory entries for creeps / labs that no longer exist.
	 */
	private cleanBoostMemory() {
		if (Game.time % 758 !== 0) return;

		const neededBoosts = {};
		for (const creepName in this.memory.creeps) {
			if (!Game.creeps[creepName]) {
				delete this.memory.creeps[creepName];
				continue;
			}

			for (const resourceType in this.memory.creeps[creepName]) {
				neededBoosts[resourceType] = true;
			}
		}

		for (const id in this.memory.labs) {
			if (!Game.getObjectById(id as Id<StructureLab>) || !neededBoosts[this.memory.labs[id]]) {
				delete this.memory.labs[id];
			}
		}
	}

	private getNumberOfPartsToBoost(labId: Id<StructureLab>): number {
		const resourceType = this.getRequiredBoostType(labId);
		return _.sum(this.memory.creeps, (boosts, creepName) => {
			if (Game.creeps[creepName]?.room?.name !== this.room.name) return 0;

			return (boosts[resourceType] || 0);
		});
	}

	private creepNeedsBoosting(creep: Creep) {
		if (this.memory.creeps[creep.name]) return true;

		return false;
	}

	private getAllRequestedBoosts(): Partial<Record<ResourceConstant, number>> {
		const boosts = {};
		for (const creepName in this.memory.creeps) {
			if (Game.creeps[creepName]?.room?.name !== this.room.name) continue;

			for (const resourceType in this.memory.creeps[creepName]) {
				boosts[resourceType] = (boosts[resourceType] || 0) + this.memory.creeps[creepName][resourceType];
			}
		}

		return boosts;
	}

	private getBestLabForBoosting(creep: Creep): StructureLab {
		const neededBoosts = this.memory.creeps[creep.name];

		return this.getMostPreparedLab(neededBoosts);
	}

	private getMostPreparedLab(boosts: Partial<Record<ResourceConstant, number>>): StructureLab {
		const labs = this.getLabsForBoosts(boosts);

		// @todo This part should be another method.
		let best: StructureLab;
		let bestScore = 0;
		for (const lab of labs) {
			const resourceType = this.memory.labs[lab.id];
			const energyScore = Math.min(lab.store.energy / LAB_BOOST_ENERGY / boosts[resourceType], 1);
			const mineralScore = 3 * Math.min(lab.store.getUsedCapacity(resourceType) / LAB_BOOST_MINERAL / boosts[resourceType], 1);

			if (!best || bestScore < energyScore + mineralScore) {
				best = lab;
				bestScore = energyScore + mineralScore;
			}
		}

		return best;
	}

	private ensureBoostsHaveLabAssigned(boosts: Partial<Record<ResourceConstant, number>>) {
		const roomLabs = this.getAllLabs();

		for (const resourceType in boosts) {
			const assignedLab = _.find(roomLabs, lab => this.memory.labs[lab.id] === resourceType);
			if (assignedLab) continue;

			// @todo This part should be another method.
			let best: StructureLab;
			let bestScore = 0;
			for (const lab of roomLabs) {
				if (lab.id === this.room.memory.labs?.source1) continue;
				if (lab.id === this.room.memory.labs?.source2) continue;
				if (this.memory.labs[lab.id]) continue;

				const fullnessScore = 1 - (((lab.mineralType && lab.mineralType !== resourceType) ? lab.store.getUsedCapacity(lab.mineralType) : 0) / LAB_MINERAL_CAPACITY);
				const energyScore = lab.store.energy / LAB_ENERGY_CAPACITY;

				if (!best || bestScore < fullnessScore + energyScore) {
					best = lab;
					bestScore = fullnessScore + energyScore;
				}
			}

			if (best) {
				this.memory.labs[best.id] = resourceType as ResourceConstant;
			}
		}
	}
}
