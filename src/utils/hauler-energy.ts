// A short-handed room accepts a smaller hauler, so it can afford one sooner.
export function getHaulerEnergyLimit(capacity: number, available: number, isShort: boolean): number {
	return Math.min(capacity, Math.max(capacity * (isShort ? 0.5 : 0.9), available));
}
