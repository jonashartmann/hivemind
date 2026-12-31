/* global CONTROLLER_DOWNGRADE WORK */

/**
 * Sizes upgrading in RCL 4-7 rooms by the energy they have to spare.
 */

import cache from 'utils/cache';
import container from 'utils/container';
import {ENEMY_STRENGTH_NONE} from 'room-defense';

const SAMPLE_INTERVAL = 50;
const MAX_SAMPLE_AGE = 1000;
const SMOOTHING_TICKS = 1000;
const MAX_RATE = 200;

declare global {
	interface RoomMemory {
		upgradeBudget?: {
			time: number;
			energy: number;
			// Sum of what was spent on building, repairing and upgrading.
			spent?: number;
			surplus: number;
		};
	}
}

function hasMeasurableSurplus(room: Room): boolean {
	const level = room.controller.level;

	return level >= 4 && level < 8 && Boolean(room.storage || room.terminal);
}

/**
 * Checks if upgrading in this room is sized by its energy surplus.
 */
export function usesUpgradeBudget(room: Room): boolean {
	return hasMeasurableSurplus(room)
		&& !(room.terminal && container.get('FunnelManager').isFunnelingTo(room.name));
}

/**
 * Updates the room's average energy surplus per tick.
 */
export function sampleUpgradeSurplus(room: Room) {
	if (!hasMeasurableSurplus(room)) return;

	const last = room.memory.upgradeBudget;
	const ticks = last ? Game.time - last.time : 0;
	if (last && ticks < SAMPLE_INTERVAL) return;

	const spending = Memory.stats?.rooms?.[room.name]?.energySpent;
	const sample: RoomMemory['upgradeBudget'] = {
		time: Game.time,
		energy: room.getEffectiveAvailableEnergy(),
		spent: spending && spending.build + spending.repair + spending.upgrade,
		surplus: 0,
	};

	if (last && ticks <= MAX_SAMPLE_AGE) {
		sample.surplus = last.surplus;

		// NaN without both values, negative when the counters started over.
		const spent = sample.spent - last.spent;
		if (spent >= 0) {
			// Spending counts, or the surplus would vanish as soon as we use it.
			const change = sample.energy - last.energy + spent;
			const rate = Math.max(-MAX_RATE, Math.min(MAX_RATE, change / ticks));
			sample.surplus += (rate - last.surplus) * (1 - Math.exp(-ticks / SMOOTHING_TICKS));
		}
	}

	room.memory.upgradeBudget = sample;
}

/**
 * Gets the amount of energy we want to keep stored before spending it all.
 */
export function getUpgradeReserve(room: Room): number {
	const level = room.controller.level;
	const reserve = level === 7 ? 75_000 : (level === 6 ? 35_000 : 20_000);

	const isThreatened = room.defense.getEnemyStrength() > ENEMY_STRENGTH_NONE
		|| room.defense.hasSafeModeCooldown()
		|| room.getRemoteHarvestSourcePositions().some(position => Game.operationsByType.mining[`mine:${position.roomName as string}`]?.isUnderAttack());

	return isThreatened ? reserve + 20_000 : reserve;
}

/**
 * Turns stored energy and surplus into a number of WORK parts for upgrading.
 */
export function calculateUpgradeParts(stored: number, reserve: number, surplus: number, partsPerEnergy: number): number {
	const fill = Math.max(0, Math.min(1, (stored - 5000) / (reserve - 5000)));
	const energy = (Math.max(0, surplus) * fill) + (Math.max(0, stored - reserve) / 5000);

	return energy * partsPerEnergy;
}

/**
 * Gets the number of WORK parts that should be upgrading in this room.
 */
export function getWantedUpgradeParts(room: Room): number {
	// Without a container or link nearby, upgraders spend time walking for energy.
	const hasEasyEnergyAccess = room.memory.controllerContainer || room.memory.controllerLink;

	return calculateUpgradeParts(
		room.getEffectiveAvailableEnergy(),
		getUpgradeReserve(room),
		room.memory.upgradeBudget?.surplus || 0,
		hasEasyEnergyAccess ? 1 : 2,
	);
}

/**
 * Checks if upgraders in this room may upgrade in this tick. While stored
 * energy is below the reserve, they only do so for a share of the time.
 */
export function mayUpgrade(room: Room): boolean {
	return cache.inObject(room, 'mayUpgrade', 1, () => {
		if (!usesUpgradeBudget(room)) return true;

		const controller = room.controller;
		if (controller.ticksToDowngrade < CONTROLLER_DOWNGRADE[controller.level] * 0.5) return true;
		if (controller.progress > controller.progressTotal) return true;
		if (room.getEffectiveAvailableEnergy() >= getUpgradeReserve(room)) return true;

		const existing = _.sum(room.creepsByRole.upgrader, creep => creep.getActiveBodyparts(WORK));

		return Game.time % 100 < 100 * getWantedUpgradeParts(room) / existing;
	});
}
