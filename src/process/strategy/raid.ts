/* global CONTROLLER_DOWNGRADE HEAL HEAL_POWER RANGED_HEAL_POWER RoomPosition
STRUCTURE_SPAWN STRUCTURE_TOWER TOWER_POWER_ATTACK TOWER_ENERGY_COST RESOURCE_ENERGY */

import cache from 'utils/cache';
import Process from 'process/process';
import hivemind from 'hivemind';
import settings from 'settings-manager';
import {getRoomIntel} from 'room-intel';
import RoomStatus from 'room/room-status';
import container from 'utils/container';
import SquadSpawnRole from 'spawn-role/squad';
import stats from 'utils/stats';
import {ENEMY_STRENGTH_NORMAL} from 'room-defense';
import {isOwnedByStrongerPlayer, isReservedByStrongerPlayer, mustNotProvoke} from 'utils/provocation';
import {Squad} from 'manager.squad';

const MAX_DISTANCE = 5;
const MAX_INTEL_AGE = 20_000;
const DISTANCE_PENALTY = 5;
const INACTIVE_BONUS = 15;
// Owners whose downgrade timer is below this share of the maximum look inactive.
const INACTIVE_DOWNGRADE_RATIO = 0.5;
// Number of best targets to check when planning a raid.
const PLAN_TARGET_COUNT = 3;
// Number of blinky creeps in a raiding squad.
const SQUAD_SIZE = 3;
const MAX_CPU_RATIO = 0.8;
const MIN_BUCKET = 8000;
// Above the energy reserve that upgrading keeps at RCL 4-6.
const MIN_SPAWN_ROOM_ENERGY = 40_000;
const MAX_PATH_LENGTH = 500;
const RAID_SQUAD = 'raid';
const MAX_GATHER_TIME = 1500;
// Ticks before the same target is raided again.
const RAID_COOLDOWN = 20_000;

type RaidPlan = {
	roomName: string;
	score: number;
	spawnRoom: string;
	unitCount: number;
	body: BodyPartConstant[];
	pathLength: number;
};

type RaidMemory = {
	target: string;
	spawnRoom: string;
	phase: 'gather' | 'raid' | 'retreat';
	start: number;
	size: number;
	// Tick at which each creep dies of old age.
	expires: Record<string, number>;
	lost: number;
	success?: boolean;
	reason?: string;
};

declare global {
	interface StrategyMemory {
		raidTargets?: Array<{roomName: string; score: number}>;
		raidPlan?: string;
		raid?: RaidMemory;
		// Tick until which a room is not raided again.
		raidCooldowns?: Record<string, number>;
	}
}

export default class RaidProcess extends Process {
	roomStatus: RoomStatus;

	constructor(parameters: ProcessParameters) {
		super(parameters);
		this.roomStatus = container.get('RoomStatus');
	}

	run() {
		if (Memory.strategy.raid) {
			this.manageRaid(Memory.strategy.raid);
			return;
		}

		if (!settings.get('allowRaiding')) return;

		const cooldowns = Object.fromEntries(Object.entries(Memory.strategy.raidCooldowns || {})
			.filter(([, end]) => end > Game.time));
		Memory.strategy.raidCooldowns = cooldowns;

		const targets: Array<{roomName: string; score: number}> = [];
		for (const roomName of this.roomStatus.getAllKnownRooms()) {
			if (cooldowns[roomName]) continue;

			const score = scoreRaidTarget(roomName);
			if (score !== null) targets.push({roomName, score});
		}

		targets.sort((a, b) => b.score - a.score);
		Memory.strategy.raidTargets = targets.slice(0, 10);

		const top3 = targets.slice(0, 3);
		for (const t of top3) {
			hivemind.log('strategy').info('Raid candidate:', t.roomName, 'score:', t.score);
		}

		const plan = planRaid(targets);
		this.logPlan(plan);

		if ('reason' in plan || settings.get('raidDryRun') || Memory.squads?.[RAID_SQUAD]) return;
		this.startRaid(plan);
	}

	/**
	 * Creates the raid squad, which gathers in its spawn room.
	 */
	startRaid(plan: RaidPlan) {
		const squad: Squad = container.get('SquadManager').getOrCreateSquad(RAID_SQUAD);
		squad.setSpawn(plan.spawnRoom);
		squad.setUnitCount('blinky', plan.unitCount);

		Memory.strategy.raid = {
			target: plan.roomName,
			spawnRoom: plan.spawnRoom,
			phase: 'gather',
			start: Game.time,
			size: plan.unitCount,
			expires: {},
			lost: 0,
		};
	}

	/**
	 * Moves a running raid along: gather, launch, retreat and end.
	 */
	manageRaid(raid: RaidMemory) {
		const squad: Squad = container.get('SquadManager').getOrCreateSquad(RAID_SQUAD);
		const creeps = Object.values(Game.creepsBySquad[RAID_SQUAD]?.blinky || {});

		if (raid.phase === 'gather') {
			this.manageGathering(raid, squad, creeps);
			return;
		}

		countLosses(raid, creeps);
		if (creeps.length === 0) {
			this.endRaid(raid, squad);
			return;
		}

		if (raid.phase === 'raid') {
			noteSuccess(raid);
			const reason = getRetreatReason(raid, creeps);
			if (!reason) return;

			raid.phase = 'retreat';
			raid.reason = reason;
		}

		this.retreat(raid, squad, creeps);
	}

	/**
	 * Launches the squad once it is complete, or gives up.
	 */
	manageGathering(raid: RaidMemory, squad: Squad, creeps: Creep[]) {
		const reason = getGatherAbortReason(raid);
		if (reason) {
			raid.reason = reason;
			this.endRaid(raid, squad);
			return;
		}

		if (creeps.length < raid.size) return;
		if (creeps.some(creep => creep.spawning || creep.pos.roomName !== raid.spawnRoom)) return;
		if (getCpuBlocker()) return;

		raid.phase = 'raid';
		countLosses(raid, creeps);
		squad.setTarget(new RoomPosition(25, 25, raid.target));
		// No reinforcements, and free the spawn for other things.
		squad.clearUnits();
		squad.setSpawn(null);
		Game.notify(`⚔ Raid on ${raid.target} launched from ${raid.spawnRoom} with ${creeps.length} units.`);
	}

	/**
	 * Sends the squad home, and ends the raid once everyone is there.
	 */
	retreat(raid: RaidMemory, squad: Squad, creeps: Creep[]) {
		if (creeps.every(creep => Game.myRooms.some(room => room.name === creep.pos.roomName))) {
			this.endRaid(raid, squad);
			return;
		}

		const distance = (room: Room) => Game.map.getRoomLinearDistance(creeps[0].pos.roomName, room.name);
		const home = Game.myRooms.find(room => room.name === raid.spawnRoom)
			|| [...Game.myRooms].sort((a, b) => distance(a) - distance(b))[0];
		if (home) squad.setTarget(new RoomPosition(25, 25, home.name));
	}

	endRaid(raid: RaidMemory, squad: Squad) {
		squad.disband();
		Memory.strategy.raidCooldowns = {...Memory.strategy.raidCooldowns, [raid.target]: Number(Game.time) + RAID_COOLDOWN};
		delete Memory.strategy.raid;
		Game.notify(`⚔ Raid on ${raid.target} ended. Enemy spawns destroyed: ${raid.success ? 'yes' : 'no'}.`
			+ ` Retreat reason: ${raid.reason || 'none'}. Creeps lost: ${raid.lost}.`);
	}

	/**
	 * Logs the raid plan, or why there is none, whenever that changes.
	 */
	logPlan(plan: RaidPlan | {reason: string}) {
		const result = 'reason' in plan ? plan.reason : [plan.roomName, plan.spawnRoom, plan.unitCount].join(' ');
		if (result === Memory.strategy.raidPlan) return;
		Memory.strategy.raidPlan = result;

		if ('reason' in plan) {
			hivemind.log('strategy').info('No raid:', plan.reason);
			return;
		}

		hivemind.log('strategy').info(
			'Raid plan:', plan.roomName, 'score:', plan.score, 'spawn room:', plan.spawnRoom,
			'units:', plan.unitCount, 'body:', plan.body.join(','), 'path length:', plan.pathLength,
		);
	}
}

export function scoreRaidTarget(roomName: string): number | null {
	if (Game.map.getRoomStatus(roomName).status !== 'normal') return null;

	const intel = getRoomIntel(roomName);
	if (!intel.isOwned()) return null;

	const owner = intel.getOwner();
	if (hivemind.relations.isAlly(owner) || isOwnedByStrongerPlayer(roomName)) return null;
	if (settings.get('avoidedRooms').includes(roomName)) return null;

	const distance = container.get('RoomStatus').getDistanceToOrigin(roomName);
	if (distance > MAX_DISTANCE) return null;

	const rcl = intel.getRcl();
	if (rcl > 4) return null;

	const towerCount = intel.getTowerCount();
	if (towerCount === null || towerCount > 2) return null;

	if (intel.getSafeModeEnd() > Game.time) return null;

	const ageInTicks = intel.getAge();
	if (ageInTicks > MAX_INTEL_AGE) return null;

	const isInactive = intel.getTicksToDowngrade() < CONTROLLER_DOWNGRADE[rcl] * INACTIVE_DOWNGRADE_RATIO;

	return ((5 - rcl) * 10) - (towerCount * 15) - Math.floor(ageInTicks / 1000)
		- (distance * DISTANCE_PENALTY) + (isInactive ? INACTIVE_BONUS : 0);
}

/**
 * Plans a raid on the first of the best targets that we can reach and survive.
 *
 * Only decides, does not create a squad or spawn anything.
 */
export function planRaid(targets: Array<{roomName: string; score: number}>): RaidPlan | {reason: string} {
	const blocker = getRaidBlocker();
	if (blocker) return {reason: blocker};

	const spawnRooms = Game.myRooms.filter(room => (room.structuresByType[STRUCTURE_SPAWN] || []).length > 0
		&& room.storage
		&& room.getEffectiveAvailableEnergy() >= MIN_SPAWN_ROOM_ENERGY);
	if (spawnRooms.length === 0) return {reason: 'no room with a spawn, a storage and enough energy'};

	const spawnRole = new SquadSpawnRole();
	const reasons: string[] = [];
	for (const {roomName, score} of targets.slice(0, PLAN_TARGET_COUNT)) {
		let plan: RaidPlan = null;
		let reason: string;

		for (const room of spawnRooms) {
			const body = spawnRole.getBlinkyCreepBody(room);
			const route = checkRaidRoute(room.name, roomName, body);
			if ('reason' in route) {
				reason = route.reason;
				continue;
			}

			if (!plan || route.pathLength < plan.pathLength) {
				plan = {roomName, score, spawnRoom: room.name, unitCount: SQUAD_SIZE, body, pathLength: route.pathLength};
			}
		}

		if (plan) return plan;
		reasons.push(roomName + ': ' + reason);
	}

	return {reason: reasons.join(', ') || 'no target'};
}

/**
 * Checks if a squad with this body can survive the towers and reach the target.
 */
function checkRaidRoute(spawnRoom: string, roomName: string, body: BodyPartConstant[]): {pathLength: number} | {reason: string} {
	// A creep heals itself directly and is healed at range by the others.
	const healParts = body.filter(part => part === HEAL).length;
	const healing = (healParts * HEAL_POWER) + (healParts * (SQUAD_SIZE - 1) * RANGED_HEAL_POWER);
	if (getRoomIntel(roomName).getTowerCount() * TOWER_POWER_ATTACK > healing) return {reason: 'more tower damage than healing'};

	const path = findRaidPath(spawnRoom, roomName);
	if (path.incomplete) return {reason: 'no complete path'};

	if (path.path.some(pos => pos.roomName !== spawnRoom && pos.roomName !== roomName && isBlockedRoom(pos.roomName))) {
		return {reason: 'path through a blocked room'};
	}

	return {pathLength: path.length};
}

/**
 * Gets why we should not raid anyone at the moment, if there is a reason.
 */
function getRaidBlocker(): string | null {
	return getDefenseBlocker() || getExpansionBlocker() || getCpuBlocker();
}

function getDefenseBlocker(): string | null {
	if (Game.myRooms.some(room => room.defense.getEnemyStrength() >= ENEMY_STRENGTH_NORMAL)) return 'own room under attack';
	if (Game.myRooms.some(room => room.controller.safeMode)) return 'own safe mode active';

	return null;
}

function getExpansionBlocker(): string | null {
	return Memory.strategy.expand?.currentTarget ? 'expansion running' : null;
}

function getCpuBlocker(): string | null {
	const cpu = stats.getStat('cpu_total', 1000);
	if (!cpu) return 'average CPU unknown';
	if (cpu > MAX_CPU_RATIO * Game.cpu.limit) return 'average CPU too high';
	if (Game.cpu.bucket < MIN_BUCKET) return 'bucket too low';

	return null;
}

function isRaidingDisabled(): boolean {
	return !settings.get('allowRaiding') || settings.get('raidDryRun');
}

function getGatherAbortReason(raid: RaidMemory): string | null {
	if (isRaidingDisabled()) return 'settings changed';
	const blocker = getDefenseBlocker() || getExpansionBlocker();
	if (blocker) return blocker;
	if (Game.time - raid.start >= MAX_GATHER_TIME) return 'gathering took too long';

	const room = Game.myRooms.find(myRoom => myRoom.name === raid.spawnRoom);
	if (!room) return 'spawn room lost';
	if (scoreRaidTarget(raid.target) === null) return 'target no longer possible';

	// No energy minimum here, spawning the squad may have used it up.
	const route = checkRaidRoute(room.name, raid.target, new SquadSpawnRole().getBlinkyCreepBody(room));

	return 'reason' in route ? route.reason : null;
}

/**
 * Counts creeps that are gone before their time.
 */
function countLosses(raid: RaidMemory, creeps: Creep[]) {
	const alive = Object.fromEntries(creeps.map(creep => [creep.name, Number(Game.time) + Number(creep.ticksToLive)]));
	for (const [name, expires] of Object.entries(raid.expires)) {
		if (!(name in alive) && expires > Game.time) raid.lost++;
	}

	raid.expires = alive;
}

function noteSuccess(raid: RaidMemory) {
	const room = Game.rooms[raid.target];
	const owner = room?.controller?.owner?.username;
	if (!owner || room.controller.my || hivemind.relations.isAlly(owner)) return;

	if ((room.structuresByType[STRUCTURE_SPAWN] || []).length === 0) raid.success = true;
}

function getRetreatReason(raid: RaidMemory, creeps: Creep[]): string | null {
	if (isRaidingDisabled()) return 'settings changed';
	const blocker = getDefenseBlocker();
	if (blocker) return blocker;
	if (raid.lost * 2 >= raid.size) return 'half of the squad lost';

	const room = Game.rooms[raid.target];

	return room ? getTargetRoomDanger(room, creeps) : null;
}

function getTargetRoomDanger(room: Room, creeps: Creep[]): string | null {
	if (room.controller.safeMode) return 'safe mode in target room';

	const owner = room.controller.owner?.username;
	if (!owner) return 'target has no owner';
	if (room.controller.my || hivemind.relations.isAlly(owner)) return 'target belongs to us or an ally';
	if (mustNotProvoke(owner, room)) return 'target owner must not be provoked';

	const healing = _.sum(creeps, creep => creep.getHealCapacity(1));
	const towers = ((room.structuresByType[STRUCTURE_TOWER] || []) as StructureTower[])
		.filter(tower => tower.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST);
	if (towers.length * TOWER_POWER_ATTACK > healing) return 'more tower damage than healing';

	const enemies: Creep[] = Object.entries(room.enemyCreeps)
		.filter(([userName]) => !hivemind.relations.isAlly(userName))
		.flatMap(([, hostiles]) => hostiles);
	const armed = enemies.filter(creep => creep.getDamageCapacity(1) > 0);
	const damageTaken = _.sum(armed, creep => creep.getDamageCapacity(1)) - healing;
	if (damageTaken <= 0) return null;

	// Our squad is ranged, so count what it does from range 3.
	const damageDealt = _.sum(creeps, creep => creep.getDamageCapacity(3)) - _.sum(enemies, creep => creep.getHealCapacity(1));
	const ticksToDie = _.sum(creeps, creep => creep.getEffectiveHealth()) / damageTaken;
	const ticksToKill = damageDealt > 0 ? _.sum(armed, creep => creep.getEffectiveHealth()) / damageDealt : Number.POSITIVE_INFINITY;

	return ticksToDie < ticksToKill ? 'losing the fight' : null;
}

function findRaidPath(fromRoom: string, toRoom: string) {
	// Raiding creeps move with `allowDanger`.
	return cache.inHeap('raidPath:' + toRoom + ':' + fromRoom, 1000, () => container.get('NavMesh').findPath(
		new RoomPosition(25, 25, fromRoom),
		new RoomPosition(25, 25, toRoom),
		{allowDanger: true, maxPathLength: MAX_PATH_LENGTH},
	));
}

function isBlockedRoom(roomName: string): boolean {
	const intel = getRoomIntel(roomName);

	return (intel.isOwned() && !hivemind.relations.isAlly(intel.getOwner()))
		|| isReservedByStrongerPlayer(roomName)
		|| settings.get('avoidedRooms').includes(roomName);
}
