/**
 * Counts ticks in which a creep makes no progress, to report stuck and idle
 * creeps, and to free creeps that stand still with a job. Also counts how long
 * creeps travel without getting to a new room.
 */

import hivemind from 'hivemind';
import {avoidRescueTarget, hasRescueAvoidedTarget} from 'utils/avoided-targets';

type Goal = {pos: RoomPosition; range: number};

declare global {
	interface Creep {
		_movementGoal?: Goal;
	}

	interface PowerCreep {
		_movementGoal?: Goal;
	}

	interface CreepHeapMemory {
		progress?: {time: number; pos: RoomPosition; used: number; stuck: number; blocked: number; idle: number; goal?: Goal};
		_travel?: Travel;
		_givenUp?: {room: string; until: number};
	}

	interface PowerCreepHeapMemory {
		_travel?: Travel;
		_givenUp?: {room: string; until: number};
	}
}

// The current trip to another room.
type Travel = {
	target: string;
	ticks: number;
	visited: string[];
	time?: number;
	retried?: boolean;
	// Exit which the route may not use.
	avoid?: string;
};

// Ticks without getting to a new room, after which a creep tries another route,
// and then gives up for a while.
const TRAVEL_TICKS = 200;
const GIVE_UP_TICKS = 500;

// Creeps are only looked at this often, to save CPU. Whatever happens in between goes unseen.
const SAMPLE_INTERVAL = 5;
const STUCK_TICKS = 50;
// Ticks of standing still with a job after which a creep is rescued.
const RESCUE_TICKS = 50;
const IDLE_TICKS = 50;
const FIRST_LOG = 150;
const LOG_INTERVAL = 500;

// Targets that roles keep outside of orders.
const HEAP_TARGETS = ['pickupTarget', 'deliveryTarget', 'energyPickupTarget'];
const MEMORY_TARGETS = ['buildTarget', 'repairTarget', 'resourceTarget', 'pickupTarget'];

// Roles that stand still for long stretches by design.
const UNTRACKED_ROLES = new Set([
	'harvester',
	'harvester.remote',
	'harvester.deposit',
	'harvester.power',
	'claimer',
	'brawler',
	'guardian',
	'skKiller',
	'dismantler',
]);

// Samples per home room and role, and how many of them found the creep without work.
type WorkSamples = Record<string, Record<string, {all: number; idle: number}>>;
let workSamples: WorkSamples = {};
// Missing until the first sample after a global reset.
let workSince: number;

export function getHomeRoom(creep: Creep): string {
	return creep.memory.singleRoom || creep.memory.sourceRoom || creep.pos.roomName;
}

function countSample(creep: Creep, isIdle: boolean) {
	if (workSince === undefined) workSince = Game.time;
	const home = getHomeRoom(creep);
	if (!workSamples[home]) workSamples[home] = {};
	if (!workSamples[home][creep.memory.role]) workSamples[home][creep.memory.role] = {all: 0, idle: 0};
	const count = workSamples[home][creep.memory.role];
	count.all++;
	if (isIdle) count.idle++;
}

/**
 * Returns the work samples collected since the last call, and starts over.
 */
export function takeWorkSamples(): {since: number; rooms: WorkSamples} {
	const result = {since: workSince ?? Game.time, rooms: workSamples};
	workSamples = {};
	workSince = Game.time;
	return result;
}

function isInRange(pos: RoomPosition, goal: Goal): boolean {
	return pos.getRangeTo(goal.pos) <= goal.range;
}

// Where the creep wants to move this tick, unless it is there already.
function getGoal(creep: Creep): Goal | undefined {
	let goal = creep._movementGoal;
	if (!goal && creep._hasMoveIntent) {
		const path = creep.getCachedPath();
		if (path?.length) goal = {pos: path[path.length - 1], range: 0};
	}

	return goal && !isInRange(creep.pos, goal) ? goal : undefined;
}

function getOrder(creep: Creep) {
	if (creep.memory.order) return creep.memory.order;

	// Relay haulers keep their order in heap memory, even after the delivery.
	/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion -- tsc needs them */
	return (creep.memory as RelayHaulerCreepMemory).delivering
		? (creep.heapMemory as RelayHaulerCreepHeapMemory).order
		: undefined;
	/* eslint-enable @typescript-eslint/no-unnecessary-type-assertion */
}

function formatPosition(pos: RoomPosition): string {
	return `${String(pos.roomName)} ${String(pos.x)},${String(pos.y)}`;
}

function logStuck(creep: Creep, ticks: number, order: any, goal?: Goal) {
	let job: string;
	if (order) {
		const target = Game.getObjectById<RoomObject & _HasId>(order.target);
		job = `order ${String(order.type)} ${String(order.target ?? order.name ?? '')} ${target ? formatPosition(target.pos) : ''}`;
	}
	else {
		job = goal ? `goal ${formatPosition(goal.pos)} range ${String(goal.range)}` : 'no goal';
	}

	const around = [
		...creep.pos.findInRange(FIND_CREEPS, 1)
			.filter(other => other.id !== creep.id)
			.map(other => `${String(other.name)} (${String(other.memory?.role ?? other.owner.username)}) ${formatPosition(other.pos)}`),
		...creep.pos.findInRange(FIND_STRUCTURES, 1)
			.filter(structure => !structure.isWalkable())
			.map(structure => `${String(structure.structureType)} ${formatPosition(structure.pos)}`),
	];

	hivemind.log('stuck', creep.pos.roomName).info(
		creep.name, `(${String(creep.memory.role)})`, formatPosition(creep.pos),
		'stuck for', ticks, 'ticks, store', JSON.stringify(creep.store),
		`, ${job}, around: ${String(around.join('; ') || 'nothing')}`,
	);
}

/**
 * Makes a creep give up its job and the way there, and step aside.
 */
function rescue(creep: Creep, order: any, goal?: Goal) {
	const memory = creep.memory as any;
	const heap = creep.heapMemory as any;
	const targets = new Set<string>();
	if (order?.target || order?.name) targets.add(order.target ?? order.name);

	for (const [store, keys] of [[heap, HEAP_TARGETS], [memory, MEMORY_TARGETS]]) {
		for (const key of keys as string[]) {
			// A relay hauler has no second storage to go to.
			if (!order && goal && key !== 'deliveryTarget' && store[key]) {
				const target = Game.getObjectById<RoomObject & _HasId>(store[key]);
				if (target?.pos.isEqualTo(goal.pos)) targets.add(store[key]);
			}

			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete store[key];
		}
	}

	delete memory.order;
	delete heap.order;

	creep.clearCachedPath();
	creep.stopNavMeshMove();
	delete memory.go;
	delete heap._walk;
	delete heap._stuckDetection;
	delete heap._mtrTarget;
	delete heap._mtrNextRoom;
	creep._stepAside = true;

	const avoided = [...targets].map(target => `${target} for ${String(avoidRescueTarget(creep, target))} ticks`);
	hivemind.log('stuck', creep.pos.roomName).debug(
		creep.name, formatPosition(creep.pos), 'rescued, avoiding', avoided.join(', ') || 'nothing',
	);
}

/**
 * Updates a creep's progress counters every few ticks. Call once per tick after its role ran.
 *
 * @param {Creep} creep
 *   The creep to check.
 */
export function trackProgress(creep: Creep) {
	if (creep instanceof PowerCreep) return;

	const previous = creep.heapMemory.progress;
	if (previous && Game.time - previous.time < SAMPLE_INTERVAL) return;

	if (UNTRACKED_ROLES.has(creep.memory.role)) {
		delete creep.heapMemory.progress;
		return;
	}

	const used = creep.store.getUsedCapacity();
	if (!creep.heapMemory.progress) creep.heapMemory.progress = {time: Game.time, pos: creep.pos, used, stuck: 0, blocked: 0, idle: 0};
	const state = creep.heapMemory.progress;

	const goal = getGoal(creep);
	const order = getOrder(creep);
	const moved = !creep.pos.isEqualTo(state.pos);
	const previousStuck = state.stuck;
	let isWithoutWork = false;

	// Waiting for fatigue to wear off is part of moving.
	const isTired = !moved && creep.fatigue > 0 && creep.getActiveBodyparts(MOVE) > 0;

	if (used !== state.used || (moved && state.goal && isInRange(creep.pos, state.goal))) {
		state.stuck = 0;
		state.blocked = 0;
		state.idle = 0;
	}
	else if (moved) {
		// A creep that was stuck for long only starts over once it gets somewhere.
		if (state.stuck < STUCK_TICKS) state.stuck = 0;
		state.blocked = 0;
		state.idle = 0;
	}
	else if (order || goal) {
		if (!isTired) {
			state.stuck += SAMPLE_INTERVAL;
			state.blocked += SAMPLE_INTERVAL;
		}

		state.idle = 0;
	}
	else if (state.stuck >= STUCK_TICKS && hasRescueAvoidedTarget(creep)) {
		// Its job is only out of reach for a while.
		if (!isTired) state.stuck += SAMPLE_INTERVAL;
		state.idle = 0;
	}
	else {
		isWithoutWork = true;
		state.idle += SAMPLE_INTERVAL;
		if (state.idle >= IDLE_TICKS) state.stuck = 0;
	}

	countSample(creep, isWithoutWork);
	state.time = Game.time;
	state.pos = creep.pos;
	state.used = used;
	if (goal) state.goal = goal;

	if (state.stuck > previousStuck && state.stuck >= FIRST_LOG && (state.stuck - FIRST_LOG) % LOG_INTERVAL === 0) {
		logStuck(creep, state.stuck, order, goal);
	}

	if (state.blocked >= RESCUE_TICKS) {
		state.blocked = 0;
		rescue(creep, order, goal);
	}
}

/**
 * Counts a tick of travelling to another room.
 *
 * @return {boolean}
 *   True if the creep has not entered a new room for too long.
 */
export function countTravel(creep: Creep | PowerCreep, targetRoom: string): boolean {
	const {roomName} = creep.pos;
	let state = creep.heapMemory._travel;
	if (state?.target !== targetRoom) {
		state = {target: targetRoom, ticks: 0, visited: [roomName]};
		creep.heapMemory._travel = state;
	}

	if (!state.visited.includes(roomName)) {
		state.visited.push(roomName);
		state.ticks = 0;
	}
	else if (state.time !== Game.time && !('fatigue' in creep && creep.fatigue > 0) && hivemind.segmentMemory.isReady()) {
		state.ticks++;
	}

	state.time = Game.time;
	return state.ticks >= TRAVEL_TICKS;
}

/**
 * Starts counting again, for another try without the given exit.
 */
export function retryTravel(creep: Creep | PowerCreep, avoid?: string) {
	const {target} = creep.heapMemory._travel;
	creep.heapMemory._travel = {target, ticks: 0, visited: [creep.pos.roomName], time: Game.time, retried: true, avoid};
}

export function giveUpTravel(creep: Creep | PowerCreep, target: RoomPosition) {
	const avoided = creep.heapMemory._travel?.avoid;
	delete creep.heapMemory._travel;
	creep.heapMemory._givenUp = {room: target.roomName, until: (Game.time as number) + GIVE_UP_TICKS};

	hivemind.log('creeps', creep.pos.roomName).info(
		creep.name, `(${String((creep.memory as CreepMemory).role ?? 'power creep')})`, formatPosition(creep.pos),
		'gave up travelling to', formatPosition(target), 'avoided exit', avoided ?? 'none',
	);
}

export function hasGivenUp(creep: Creep | PowerCreep, targetRoom: string): boolean {
	const givenUp = creep.heapMemory._givenUp;
	return givenUp?.room === targetRoom && Game.time < givenUp.until;
}

/**
 * Sums up stuck and idle creeps by the room they are in.
 *
 * @return {object}
 *   Counts per room; rooms without any stuck or idle creep are left out.
 */
export function getStuckCreeps(): BotStats['stuckCreeps'] {
	const rooms: BotStats['stuckCreeps'] = {};
	for (const creep of Object.values(Game.creeps)) {
		const state = creep.heapMemory.progress;
		if (!state || (state.stuck < STUCK_TICKS && state.idle < IDLE_TICKS)) continue;

		const roomName = creep.pos.roomName;
		if (!rooms[roomName]) rooms[roomName] = {stuck: 0, stuckTicksMax: 0, idle: 0};
		if (state.stuck >= STUCK_TICKS) {
			rooms[roomName].stuck++;
			rooms[roomName].stuckTicksMax = Math.max(rooms[roomName].stuckTicksMax, state.stuck);
		}

		if (state.idle >= IDLE_TICKS) rooms[roomName].idle++;
	}

	return rooms;
}
