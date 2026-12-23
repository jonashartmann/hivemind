/**
 * Writes a compact snapshot of the bot's state to Memory.stats every tick,
 * for the external exporter (infra/exporter) to read via the Screeps API.
 */

import hivemind from 'hivemind';
import findOffenseFight from 'utils/offense-fights';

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
		// defense: our rooms with player attackers (strength >= 2); offense: other rooms where our creeps attacked or were attacked by players.
		fights?: {
			defense: Record<string, Fight>;
			offense: Record<string, Fight>;
		};
	};

	type Sighting = {strength: number; players: string[]};
	type Fight = Sighting & {lastSeen: number};
}

const FIGHT_MEMORY = 100;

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

// Creeps killed this tick are only found through their tombstone.
function resolverFor(room: Room) {
	return (id: string) => Game.getObjectById(id as Id<any>) ?? room.find(FIND_TOMBSTONES).find(tombstone => tombstone.creep.id === id)?.creep;
}

export default function exportStats() {
	const creeps: Record<string, number> = {};
	for (const creep of Object.values(Game.creeps)) {
		const role = creep.memory.role || 'unknown';
		creeps[role] = (creeps[role] || 0) + 1;
	}

	const defense: Record<string, Sighting> = {};
	const offense: Record<string, Sighting> = {};
	for (const room of Object.values(Game.rooms)) {
		// Only parse logs that contain an attack (1) or controller attack (3).
		if (room.controller?.my || !/"event":[13]\D/.test(room.getEventLog(true))) continue;

		const fight = findOffenseFight(
			room.getEventLog(),
			resolverFor(room),
			room.controller,
			name => hivemind.relations.isAlly(name) || hivemind.relations.isNpc(name),
		);
		if (fight) offense[room.name] = fight;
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
