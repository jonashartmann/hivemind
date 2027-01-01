import stats from 'utils/stats';

// A remote mining room only fits below this share of the CPU limit.
const maxCpuShare = 0.9;

const cpuBudget = {
	// At this bucket average or below, CPU use has to go down.
	lowBucket: 8000,

	/**
	 * Estimates the CPU one more remote mining room will use.
	 */
	getRoomCpuCost(): number {
		const operations = Object.values(Game.operationsByType.mining ?? {});
		// Young operations have not paid for all their creeps and travel yet.
		const established = operations.filter(operation => operation.getAge() >= 1000);
		if (established.length === 0) return Math.max(0, ...operations.map(operation => operation.getStat('cpu')));

		return _.sum(established, operation => operation.getStat('cpu')) / established.length;
	},

	/**
	 * Decides whether one more remote mining room fits into the CPU limit.
	 */
	fitsRemoteRoom(cpu: number, roomCost: number): boolean {
		// The room added last may not show in the average yet.
		const lastIncrease = Memory.strategy?.remoteHarvesting?.lastIncrease ?? Number.NEGATIVE_INFINITY;
		const addedRooms = Game.time - lastIncrease < 2000 ? 2 : 1;

		return cpu + (addedRooms * roomCost) <= maxCpuShare * Game.cpu.limit;
	},

	isCpuShort(): boolean {
		const bucket: number = stats.getStat('bucket', 1000);
		const cpu: number = stats.getStat('cpu_total', 1000);
		if (bucket === null || cpu === null) return false;

		return bucket <= cpuBudget.lowBucket || !cpuBudget.fitsRemoteRoom(cpu, cpuBudget.getRoomCpuCost());
	},

	/**
	 * Gets how much bigger than needed harvesters should be. Bigger ones harvest
	 * less often, which saves CPU but costs energy.
	 */
	getHarvesterSizeFactor(room: Room): number {
		if (!room.storage && !room.terminal) return 1;
		if (room.getStoredEnergy() < room.energyCapacityAvailable) return 1;

		return cpuBudget.isCpuShort() ? 2 : 1;
	},
};

export default cpuBudget;
