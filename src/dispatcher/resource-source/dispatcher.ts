import Dispatcher from 'dispatcher/dispatcher';

import ContainerSource from 'dispatcher/resource-source/container';
import DropSource from 'dispatcher/resource-source/drop';
import FactorySource from 'dispatcher/resource-source/factory';
import GraveSource from 'dispatcher/resource-source/grave';
import LabSource from 'dispatcher/resource-source/lab';
import LinkSource from 'dispatcher/resource-source/link';
import OverfullExtensionSource from 'dispatcher/resource-source/overfull-extension';
import StorageSource from 'dispatcher/resource-source/storage';

// A pickup order is dropped after this many ticks without reaching a new tile,
// and its target is then ignored for a while.
const STUCK_TICKS = 5;
const IGNORE_TICKS = 25;

declare global {
	interface CreepHeapMemory {
		pickupProgress?: {target: string; positions: string[]; stuck: number};
		ignoredPickups?: Record<string, number>;
	}

	interface ResourceSourceTask extends Task {
		resourceType: ResourceConstant;
		amount?: number;
	}

	interface ResourceSourceContext {
		resourceType?: ResourceConstant;
		creep: Creep;
	}
}

export default class ResourceSourceDispatcher extends Dispatcher<ResourceSourceTask, ResourceSourceContext> {
	constructor(readonly room: Room) {
		super();
		this.addProvider(new ContainerSource(room));
		this.addProvider(new DropSource(room));
		this.addProvider(new FactorySource(room));
		this.addProvider(new GraveSource(room));
		this.addProvider(new LabSource(room));
		this.addProvider(new LinkSource(room));
		this.addProvider(new OverfullExtensionSource(room));
		this.addProvider(new StorageSource(room));
	}

	getTask(context: ResourceSourceContext, validator?: (task: ResourceSourceTask, context: ResourceSourceContext) => boolean): ResourceSourceTask {
		const ignored = context.creep.heapMemory.ignoredPickups;

		return super.getTask(context, (task, context) =>
			!(Game.time - (ignored?.[(task as StructureSourceTask).target] ?? 0) < IGNORE_TICKS)
			&& (!validator || validator(task, context)),
		);
	}

	validateTask(task: ResourceSourceTask, context: ResourceSourceContext) {
		return super.validateTask(task, context) && !this.isStuck((task as StructureSourceTask).target, context.creep);
	}

	// PathFinder ignores creeps, so a target can look reachable while other
	// creeps hold all tiles around it.
	private isStuck(target: Id<any>, creep: Creep): boolean {
		const object = Game.getObjectById(target);
		if (creep.pos.getRangeTo(object.pos) <= 1) {
			delete creep.heapMemory.pickupProgress;
			return false;
		}

		if (creep.fatigue > 0) return false;

		const position = [creep.pos.x, creep.pos.y].join(',');
		const progress = creep.heapMemory.pickupProgress;
		if (progress?.target !== target) {
			creep.heapMemory.pickupProgress = {target, positions: [position], stuck: 0};
			return false;
		}

		// Moving back and forth between two tiles is no progress either.
		if (!progress.positions.includes(position)) {
			progress.positions = [position, progress.positions[0]];
			progress.stuck = 0;
			return false;
		}

		if (++progress.stuck < STUCK_TICKS) return false;

		creep.heapMemory.ignoredPickups = {...creep.heapMemory.ignoredPickups, [target]: Game.time};
		delete creep.heapMemory.pickupProgress;
		return true;
	}
}
