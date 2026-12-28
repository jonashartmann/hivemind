// No runtime imports, so `node --test` can load this file.

// Ticks without a new energy high, or ticks of waiting in total, until a wait is stalled.
const maxTicksWithoutNewHigh = 100;
const maxTicksWaited = 250;

export interface SpawnWait {
	since: number;
	peakEnergy: number;
	peakTime: number;
}

// Records the room's energy for a spawn wait and decides whether the wait is stalled.
export function updateSpawnWait(wait: SpawnWait, energy: number, time: number): boolean {
	if (energy > wait.peakEnergy) {
		wait.peakEnergy = energy;
		wait.peakTime = time;
	}

	return time - wait.peakTime >= maxTicksWithoutNewHigh || time - wait.since >= maxTicksWaited;
}
