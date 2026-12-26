/* global CONTROLLER_DOWNGRADE HEAL HEAL_POWER RANGED_HEAL_POWER RoomPosition
STRUCTURE_SPAWN TOWER_POWER_ATTACK */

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
import {isOwnedByStrongerPlayer, isReservedByStrongerPlayer} from 'utils/provocation';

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

type RaidPlan = {
	roomName: string;
	score: number;
	spawnRoom: string;
	unitCount: number;
	body: BodyPartConstant[];
	pathLength: number;
};

declare global {
	interface StrategyMemory {
		raidTargets?: Array<{roomName: string; score: number}>;
		raidPlan?: string;
	}
}

export default class RaidProcess extends Process {
	roomStatus: RoomStatus;

	constructor(parameters: ProcessParameters) {
		super(parameters);
		this.roomStatus = container.get('RoomStatus');
	}

	run() {
		if (!settings.get('allowRaiding')) return;

		const targets: Array<{roomName: string; score: number}> = [];
		for (const roomName of this.roomStatus.getAllKnownRooms()) {
			const score = scoreRaidTarget(roomName);
			if (score !== null) targets.push({roomName, score});
		}

		targets.sort((a, b) => b.score - a.score);
		Memory.strategy.raidTargets = targets.slice(0, 10);

		const top3 = targets.slice(0, 3);
		for (const t of top3) {
			hivemind.log('strategy').info('Raid candidate:', t.roomName, 'score:', t.score);
		}

		this.logPlan(planRaid(targets));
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
		const towerDamage = getRoomIntel(roomName).getTowerCount() * TOWER_POWER_ATTACK;
		let plan: RaidPlan = null;
		let reason: string;

		for (const room of spawnRooms) {
			const body = spawnRole.getBlinkyCreepBody(room);
			// A creep heals itself directly and is healed at range by the others.
			const healParts = body.filter(part => part === HEAL).length;
			const healing = (healParts * HEAL_POWER) + (healParts * (SQUAD_SIZE - 1) * RANGED_HEAL_POWER);
			if (towerDamage > healing) {
				reason = 'more tower damage than healing';
				continue;
			}

			const path = findRaidPath(room.name, roomName);
			if (path.incomplete) {
				reason = 'no complete path';
				continue;
			}

			if (path.path.some(pos => pos.roomName !== room.name && pos.roomName !== roomName && isBlockedRoom(pos.roomName))) {
				reason = 'path through a blocked room';
				continue;
			}

			if (!plan || path.length < plan.pathLength) {
				plan = {roomName, score, spawnRoom: room.name, unitCount: SQUAD_SIZE, body, pathLength: path.length};
			}
		}

		if (plan) return plan;
		reasons.push(roomName + ': ' + reason);
	}

	return {reason: reasons.join(', ') || 'no target'};
}

/**
 * Gets why we should not raid anyone at the moment, if there is a reason.
 */
function getRaidBlocker(): string | null {
	if (Game.myRooms.some(room => room.defense.getEnemyStrength() >= ENEMY_STRENGTH_NORMAL)) return 'own room under attack';
	if (Game.myRooms.some(room => room.controller.safeMode)) return 'own safe mode active';
	if (Memory.strategy.expand?.currentTarget) return 'expansion running';

	const cpu = stats.getStat('cpu_total', 1000);
	if (!cpu) return 'average CPU unknown';
	if (cpu > MAX_CPU_RATIO * Game.cpu.limit) return 'average CPU too high';
	if (Game.cpu.bucket < MIN_BUCKET) return 'bucket too low';

	return null;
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
