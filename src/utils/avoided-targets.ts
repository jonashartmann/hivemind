/**
 * Targets a creep does not pick for a while, because it could not get to them.
 * Targets are ids, or names for bays.
 */

declare global {
	interface CreepHeapMemory {
		avoidedTargets?: Record<string, {until: number; rescueUntil?: number; rescueTicks?: number}>;
	}
}

// Every rescue from the same target avoids it twice as long, until it was not
// avoided for a while.
const FIRST_RESCUE_TICKS = 50;
const MAX_RESCUE_TICKS = 500;
const FORGET_AFTER = 500;

export function isAvoided(creep: Creep, target: string): boolean {
	return Game.time < creep.heapMemory.avoidedTargets?.[target]?.until;
}

export function hasRescueAvoidedTarget(creep: Creep): boolean {
	return Object.values(creep.heapMemory.avoidedTargets ?? {}).some(entry => Game.time < entry.rescueUntil);
}

function getEntry(creep: Creep, target: string) {
	const targets = creep.heapMemory.avoidedTargets || {};
	creep.heapMemory.avoidedTargets = targets;
	for (const [key, entry] of Object.entries(targets)) {
		// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
		if (Game.time - entry.until >= FORGET_AFTER) delete targets[key];
	}

	if (!targets[target]) targets[target] = {until: 0};
	return targets[target];
}

export function avoidTarget(creep: Creep, target: string, ticks: number) {
	const entry = getEntry(creep, target);
	entry.until = Math.max(entry.until, (Game.time as number) + ticks);
}

/**
 * Avoids a target a creep had to be rescued from.
 *
 * @return {number}
 *   For how many ticks the target is avoided.
 */
export function avoidRescueTarget(creep: Creep, target: string): number {
	const entry = getEntry(creep, target);
	const ticks: number = Math.min(MAX_RESCUE_TICKS, (entry.rescueTicks * 2) || FIRST_RESCUE_TICKS);
	entry.rescueTicks = ticks;
	entry.rescueUntil = (Game.time as number) + ticks;
	entry.until = Math.max(entry.until, entry.rescueUntil);
	return ticks;
}
