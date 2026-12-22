/**
 * Writes a compact snapshot of the bot's state to Memory.stats every tick,
 * for the external exporter (infra/exporter) to read via the Screeps API.
 */

declare global {
	interface Memory {
		stats: BotStats;
	}

	type BotStats = {
		time: number;
		cpu: {used: number; limit: number; bucket: number};
		gcl: {level: number; progress: number; progressTotal: number};
		credits: number;
		creeps: Record<string, number>;
		rooms: Record<string, {rcl: number; progress: number; progressTotal: number; energyAvailable: number; energyCapacity: number; storedEnergy: number}>;
		processes: Record<string, number>;
	};
}

export default function exportStats() {
	const creeps: Record<string, number> = {};
	for (const creep of Object.values(Game.creeps)) {
		const role = creep.memory.role || 'unknown';
		creeps[role] = (creeps[role] || 0) + 1;
	}

	const rooms: BotStats['rooms'] = {};
	for (const room of Object.values(Game.rooms)) {
		if (!room.controller?.my) continue;

		rooms[room.name] = {
			rcl: room.controller.level,
			progress: room.controller.progress,
			progressTotal: room.controller.progressTotal,
			energyAvailable: room.energyAvailable,
			energyCapacity: room.energyCapacityAvailable,
			storedEnergy: room.storage?.store.energy ?? 0,
		};
	}

	// Smoothed CPU of the kernel's top-level processes.
	const processes: Record<string, number> = {};
	const processMemory = Memory.hivemind?.process ?? {};
	for (const [id, data] of Object.entries(processMemory)) {
		if (data.parentId === 'root') processes[id] = Number((data.cpu ?? 0).toFixed(3));
	}

	Memory.stats = {
		time: Game.time,
		cpu: {used: Game.cpu.getUsed(), limit: Game.cpu.limit, bucket: Game.cpu.bucket},
		gcl: {level: Game.gcl.level, progress: Game.gcl.progress, progressTotal: Game.gcl.progressTotal},
		credits: Game.market.credits,
		creeps,
		rooms,
		processes,
	};
}
