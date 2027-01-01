import stats from 'utils/stats';

// Planned CPU use stays below this share of the limit, as not all of it is recorded.
const maxCpuShare = 0.9;

const isDeveloped = (room: Room) => room.controller.level >= 4 && Boolean(room.storage);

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

		return cpuBudget.fitsShare(cpu + (addedRooms * roomCost));
	},

	fitsShare(cpu: number): boolean {
		return cpu <= maxCpuShare * Game.cpu.limit;
	},

	/**
	 * CPU of an own room's operation, without its remote rooms.
	 */
	getOwnRoomCpu(roomName: string): number {
		return Game.operationsByType.room[`room:${roomName}`]?.getStat('cpu') ?? 0;
	},

	/**
	 * Estimates the CPU of one more own room, and what young rooms still need to
	 * get there. Remote rooms are left out, as they are chosen by return.
	 *
	 * @param {string} abandonedRoom
	 *   Name of a room to leave out, as if we had given it up already.
	 *
	 * @return {object}
	 *   The result, or null if there is no developed room to measure.
	 */
	getNewRoomCost(abandonedRoom?: string): {roomCost: number; growth: number; sources: number} | null {
		const rooms = Game.myRooms.filter(room => room.name !== abandonedRoom);
		const developed = rooms.filter(room => isDeveloped(room));
		if (developed.length === 0) return null;

		const roomCost = Math.max(...developed.map(room => cpuBudget.getOwnRoomCpu(room.name)));
		const costliest = developed.find(room => cpuBudget.getOwnRoomCpu(room.name) === roomCost);
		let growth = 0;
		for (const room of rooms) {
			if (!isDeveloped(room)) growth += Math.max(0, roomCost - cpuBudget.getOwnRoomCpu(room.name));
		}

		return {roomCost, growth, sources: costliest.sources.length};
	},

	/**
	 * CPU that remote rooms have to leave free for own rooms.
	 */
	getReservedCpu(): number {
		const cost = cpuBudget.getNewRoomCost();
		if (!cost) return 0;

		const target = Memory.strategy?.expand?.currentTarget?.roomName;
		const isClaiming = target && !Game.rooms[target]?.isMine();

		return cost.growth + (isClaiming ? cost.roomCost : 0);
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
