import StructureDestination from 'dispatcher/resource-destination/structure';

interface LabDestinationTask extends StructureDestinationTask {
	type: 'lab';
	target: Id<StructureLab>;
}

export default class LabDestination extends StructureDestination<LabDestinationTask> {
	constructor(readonly room: Room) {
		super(room);
	}

	getType(): 'lab' {
		return 'lab';
	}

	getHighestPriority() {
		return 3;
	}

	getTasks(context: ResourceDestinationContext) {
		// Only owned rooms have a boost manager, and only they work with labs.
		if (!this.room.boostManager || this.room.isEvacuating()) return [];

		// Not cached, so a new boost does not have to wait.
		const boostOptions: LabDestinationTask[] = [];
		this.addBoostTasks(boostOptions, context);
		if (!this.room.memory.currentReaction) return boostOptions;

		return [...boostOptions, ...this.cacheEmptyTaskListFor(context.resourceType || '', 25, () => {
			const options: LabDestinationTask[] = [];

			this.addLabTask(this.room.memory.currentReaction[0], this.room.memory.labs.source1, options, context);
			this.addLabTask(this.room.memory.currentReaction[1], this.room.memory.labs.source2, options, context);

			return options;
		})];
	}

	addBoostTasks(options: LabDestinationTask[], context: ResourceDestinationContext) {
		const boostManager = this.room.boostManager;
		for (const lab of boostManager.getTransporterBoostLabs()) {
			const required: Array<[ResourceConstant, number]> = [
				[boostManager.getRequiredBoostType(lab.id), boostManager.getRequiredBoostAmount(lab.id)],
				[RESOURCE_ENERGY, boostManager.getRequiredEnergyAmount(lab.id)],
			];
			for (const [resourceType, requiredAmount] of required) {
				if (context.resourceType && resourceType !== context.resourceType) continue;

				const amount = requiredAmount - (lab.store.getUsedCapacity(resourceType) || 0);
				if (amount <= 0) continue;

				options.push({
					// Same as an empty source lab, so filling spawns still goes first.
					priority: 4,
					weight: 1,
					type: this.getType(),
					target: lab.id,
					resourceType,
					amount,
				});
			}
		}
	}

	addLabTask(resourceType: ResourceConstant, labId: Id<StructureLab>, options: LabDestinationTask[], context: ResourceDestinationContext) {
		const lab = Game.getObjectById(labId);
		if (!lab) return;
		if (lab.mineralType && lab.mineralType !== resourceType) return;
		if (context.resourceType && resourceType !== context.resourceType) return;

		const freeCapacity = lab.store.getFreeCapacity(resourceType);
		if (freeCapacity < lab.store.getCapacity(resourceType) * 0.2) return;

		const option: LabDestinationTask = {
			priority: 3 + (lab.mineralType ? (lab.store[resourceType] > LAB_REACTION_AMOUNT ? 0 : 1) : 1),
			weight: 1 - (lab.store[resourceType] / lab.store.getCapacity(resourceType)),
			type: this.getType(),
			target: labId,
			resourceType,
			amount: freeCapacity,
		}

		options.push(option);

		if (lab.store[resourceType] > lab.store.getCapacity(resourceType) * 0.2) {
			option.priority--;
		}

	}

	isValid(task: LabDestinationTask, context: ResourceDestinationContext) {
		if (!super.isValid(task, context)) return false;

		const lab = Game.getObjectById(task.target);
		if (task.resourceType !== RESOURCE_ENERGY && lab.mineralType && lab.mineralType !== task.resourceType) return false;

		return true;
	}
}
