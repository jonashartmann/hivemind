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
		// Fights seen in the last FIGHT_MEMORY ticks, so a once-a-minute poll does not miss short raids.
		// defense: our rooms with player attackers (strength >= 2); offense: foreign-owned rooms with our combat creeps.
		fights?: {
			defense: Record<string, Fight>;
			offense: Record<string, Fight>;
		};
	};

	type Sighting = {strength: number; players: string[]};
	type Fight = Sighting & {lastSeen: number};
}

const FIGHT_MEMORY = 100;
const COMBAT_PARTS = new Set<BodyPartConstant>([ATTACK, RANGED_ATTACK]);

function remember(previous: Record<string, Fight> | undefined, current: Record<string, Sighting>): Record<string, Fight> {
	const result: Record<string, Fight> = {};
	for (const [roomName, fight] of Object.entries(previous ?? {})) {
		if (Game.time - fight.lastSeen < FIGHT_MEMORY) result[roomName] = fight;
	}

	for (const [roomName, fight] of Object.entries(current)) {
		const old = result[roomName];
		result[roomName] = {
			strength: Math.max(fight.strength, old?.strength ?? 0),
			players: _.union(old?.players ?? [], fight.players),
			lastSeen: Game.time,
		};
	}

	return result;
}

export default function exportStats() {
	const creeps: Record<string, number> = {};
	for (const creep of Object.values(Game.creeps)) {
		const role = creep.memory.role || 'unknown';
		creeps[role] = (creeps[role] || 0) + 1;
	}

	const defense: Record<string, Sighting> = {};
	const offense: Record<string, Sighting> = {};
	for (const creep of Object.values(Game.creeps)) {
		const owner = creep.room.controller?.owner?.username ?? creep.room.controller?.reservation?.username;
		if (!owner || owner === creep.owner.username || owner === 'Invader' || creep.room.controller?.my) continue;
		if (!creep.body.some(part => COMBAT_PARTS.has(part.type))) continue;

		const fight = offense[creep.room.name] ?? (offense[creep.room.name] = {strength: 0, players: [owner]});
		// Ponytail: offense strength = our combat creep count in the room.
		fight.strength++;
	}

	const rooms: BotStats['rooms'] = {};
	for (const room of Object.values(Game.rooms)) {
		if (!room.controller?.my) continue;

		const players = Object.keys(room.enemyCreeps);
		const strength = players.length > 0 ? room.defense.getEnemyStrength() : 0;
		if (strength >= 2) defense[room.name] = {strength, players: players.filter(name => name !== 'Invader')};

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
		fights: {
			defense: remember(Memory.stats?.fights?.defense, defense),
			offense: remember(Memory.stats?.fights?.offense, offense),
		},
	};
}
