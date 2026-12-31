/**
 * Writes a compact snapshot of the bot's state to Memory.stats every tick,
 * for an external stats exporter to read via the Screeps API.
 */

import cache from 'utils/cache';
import container from 'utils/container';
import {getStuckCreeps} from 'utils/creep-progress';
import {getTopCreepCpu} from 'utils/creep-cpu';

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
		rooms: Record<string, {
			rcl: number; progress: number; progressTotal: number; energyAvailable: number; energyCapacity: number; storedEnergy: number;
			terminalEnergy: number;
			// Counters that only go up.
			energySpent: {build: number; repair: number; upgrade: number; spawn: number};
			towers: number; towerEnergyMin: number;
			safeMode: number; safeModeCooldown: number; safeModeAvailable: number;
			spawnWait: number;
			rampartsSealed?: number; rampartHitsMin?: number;
			cpu?: number;
		}>;
		processes: Record<string, number>;
		// Creeps without progress for 50 ticks or more, by the room they are in.
		stuckCreeps: Record<string, {stuck: number; stuckTicksMax: number; idle: number}>;
		// Smoothed CPU per creep role, 0 for roles without creeps.
		creepCpu: Record<string, number>;
		// Counters that only go up.
		totals: {cpu: number; energyHarvested: number; energyDelivered: number};
		// Averages per remote mining operation; energy is net income.
		remotes: Record<string, {cpu: number; energy: number; age: number}>;
		// Number of remote mining rooms: wanted, in use and possible.
		remoteMining?: {target: number; active: number; available: number};
		// The creep that used the most CPU; cpu is its sum over the last 100 ticks.
		topCreep?: {name: string; role: string; room: string; cpu: number};
		// Fights seen in the last FIGHT_MEMORY ticks, so a once-a-minute poll does not miss short raids.
		// defense: our rooms with player attackers (strength >= 2); offense: rooms outside ours where our creeps damaged another player's creeps or structures last tick.
		fights?: {
			defense: Record<string, Fight>;
			offense: Record<string, Fight>;
		};
	};

	type Sighting = {strength: number; players: string[]};
	type Fight = Sighting & {lastSeen: number};
}

const FIGHT_MEMORY = 100;
const COMBAT_PARTS = new Set<BodyPartConstant>([ATTACK, RANGED_ATTACK, CLAIM]);
const NPCS = new Set(['Invader', 'Source Keeper']);

// Energy left in our own sources at the last export.
const sourceEnergy: Record<string, number> = {};
// Energy delivered by relay haulers since the last export.
let deliveredEnergy = 0;

export function addDeliveredEnergy(amount: number) {
	deliveredEnergy += amount;
}

// Energy spent on new creeps per room since the last export.
const spawnEnergy: Record<string, number> = {};

export function addSpawnEnergy(roomName: string, amount: number) {
	spawnEnergy[roomName] = (spawnEnergy[roomName] ?? 0) + amount;
}

// Adds what the room spent since the last export to the previous counters.
function countSpending(room: Room): BotStats['rooms'][string]['energySpent'] {
	const spent = {build: 0, repair: 0, upgrade: 0, spawn: 0, ...Memory.stats?.rooms?.[room.name]?.energySpent};
	spent.spawn += spawnEnergy[room.name] ?? 0;
	spawnEnergy[room.name] = 0;

	for (const event of room.getEventLog()) {
		switch (event.event) {
			case EVENT_BUILD:
				// Build events have no energySpent. Their amount is too high for boosted creeps.
				spent.build += event.data.amount;
				break;
			case EVENT_REPAIR:
				spent.repair += event.data.energySpent;
				break;
			case EVENT_UPGRADE_CONTROLLER:
				spent.upgrade += event.data.energySpent;
				break;
			default:
		}
	}

	return spent;
}

const round = (value: number) => Number(value.toFixed(3));

// Players our creeps attacked in this room last tick (event log), and how many of our creeps did it.
function attacksBy(room: Room): Sighting | null {
	const attackers = new Set<string>();
	const players = new Set<string>();
	for (const event of room.getEventLog()) {
		if (event.event !== EVENT_ATTACK && event.event !== EVENT_ATTACK_CONTROLLER) continue;
		// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- tsc needs it: event ids are plain strings
		if (!Game.getObjectById(event.objectId as Id<Creep>)?.my) continue;

		// Ponytail: a target killed by the hit is gone and not counted; its earlier hits were.
		const target = event.event === EVENT_ATTACK
			// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- see above
			? Game.getObjectById(event.data.targetId as Id<Creep | OwnedStructure>)
			: room.controller;
		const owner = target instanceof StructureController
			? (target.owner?.username ?? target.reservation?.username)
			: target?.owner?.username;
		if (!owner || NPCS.has(owner) || target?.my) continue;

		attackers.add(event.objectId);
		players.add(owner);
	}

	return attackers.size > 0 ? {strength: attackers.size, players: [...players]} : null;
}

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
	// Only rooms outside ours where we have creeps able to attack: the event log costs CPU.
	const combatRooms = new Set<Room>();
	for (const creep of Object.values(Game.creeps)) {
		if (creep.room.controller?.my) continue;
		if (creep.memory.role === 'dismantler' || creep.body.some(part => COMBAT_PARTS.has(part.type))) combatRooms.add(creep.room);
	}

	for (const room of combatRooms) {
		const attacks = attacksBy(room);
		if (attacks) offense[room.name] = attacks;
	}

	let energyHarvested = 0;
	const rooms: BotStats['rooms'] = {};
	for (const room of Object.values(Game.rooms)) {
		if (!room.controller?.my) continue;

		const players = Object.keys(room.enemyCreeps);
		const strength = players.length > 0 ? room.defense.getEnemyStrength() : 0;
		if (strength >= 2) defense[room.name] = {strength, players: players.filter(name => name !== 'Invader')};

		// Regeneration raises the energy again and is ignored.
		for (const source of room.sources) {
			energyHarvested += Math.max(0, (sourceEnergy[source.id] ?? 0) - source.energy);
			sourceEnergy[source.id] = source.energy;
		}

		const operation = Game.operationsByType.room?.[`room:${String(room.name)}`];
		const towers = room.myStructuresByType[STRUCTURE_TOWER] ?? [];
		// Checking every planned rampart is too expensive to do each tick.
		// The planner is missing right after a global reset, which would read as sealed.
		const ramparts = room.roomPlanner && cache.inHeap(`rampartStats:${String(room.name)}`, 50, () => {
			// May hold the 0 other callers cached before the planner was loaded.
			cache.removeFromHeap(`weakestWallStrength:${String(room.name)}`);
			return {
				rampartsSealed: room.defense.isWallIntact() ? 1 : 0,
				rampartHitsMin: room.defense.getLowestWallStrength() ?? 0,
			};
		});

		rooms[room.name] = {
			rcl: room.controller.level,
			progress: room.controller.progress,
			progressTotal: room.controller.progressTotal,
			energyAvailable: room.energyAvailable,
			energyCapacity: room.energyCapacityAvailable,
			storedEnergy: room.storage?.store.energy ?? 0,
			terminalEnergy: room.terminal?.store.energy ?? 0,
			energySpent: countSpending(room),
			towers: towers.length,
			towerEnergyMin: towers.length > 0 ? Math.min(...towers.map(tower => tower.store.energy)) : 0,
			safeMode: room.controller.safeMode ?? 0,
			safeModeCooldown: room.controller.safeModeCooldown ?? 0,
			safeModeAvailable: room.controller.safeModeAvailable,
			spawnWait: container.get('SpawnManager').getSpawnWaitTicks(room),
			...ramparts,
			...(operation && {cpu: round(operation.getStat('cpu'))}),
		};
	}

	// Smoothed CPU of the kernel's top-level processes and of the creep roles.
	const processes: Record<string, number> = {};
	const creepCpu: Record<string, number> = {};
	const processMemory = Memory.hivemind?.process ?? {};
	for (const [id, data] of Object.entries(processMemory)) {
		if (data.parentId === 'root') processes[id] = round(data.cpu ?? 0);
		// The stored value stays when a role has no creeps left.
		if (data.parentId === 'creeps') creepCpu[id.replace('creeps_', '')] = Game.time - data.lastRun > 10 ? 0 : round(data.cpu ?? 0);
	}

	const topCreep = getTopCreepCpu();

	const remotes: BotStats['remotes'] = {};
	for (const [name, operation] of Object.entries(Game.operationsByType.mining ?? {})) {
		remotes[name.replace('mine:', '')] = {
			cpu: round(operation.getStat('cpu')),
			energy: round(operation.getStat(RESOURCE_ENERGY)),
			age: operation.getAge(),
		};
	}

	const remoteMining = Memory.strategy?.remoteHarvesting;

	const used: number = Game.cpu.getUsed();
	const totals: BotStats['totals'] = Memory.stats?.totals ?? {cpu: 0, energyHarvested: 0, energyDelivered: 0};

	Memory.stats = {
		time: Game.time,
		cpu: {used, limit: Game.cpu.limit, bucket: Game.cpu.bucket},
		gcl: {level: Game.gcl.level, progress: Game.gcl.progress, progressTotal: Game.gcl.progressTotal},
		credits: Game.market.credits,
		creeps,
		rooms,
		processes,
		stuckCreeps: getStuckCreeps(),
		creepCpu,
		totals: {
			cpu: totals.cpu + used,
			energyHarvested: totals.energyHarvested + energyHarvested,
			energyDelivered: totals.energyDelivered + deliveredEnergy,
		},
		remotes,
		...(remoteMining?.available !== undefined && {remoteMining: {
			target: remoteMining.currentCount,
			active: remoteMining.rooms.length,
			available: remoteMining.available,
		}}),
		...(topCreep && {topCreep}),
		fights: {
			defense: remember(Memory.stats?.fights?.defense, defense),
			offense: remember(Memory.stats?.fights?.offense, offense),
		},
	};
	deliveredEnergy = 0;
}
