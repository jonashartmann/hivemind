/* global PathFinder RoomPosition StructureController ATTACK SYSTEM_USERNAME
STRUCTURE_CONTROLLER STRUCTURE_STORAGE STRUCTURE_SPAWN STRUCTURE_TOWER HEAL
LOOK_STRUCTURES FIND_STRUCTURES FIND_MY_CREEPS CREEP_LIFE_TIME CLAIM
FIND_HOSTILE_STRUCTURES OK STRUCTURE_TERMINAL STRUCTURE_INVADER_CORE
ERR_BUSY ERR_NOT_OWNER ERR_TIRED RANGED_ATTACK FIND_HOSTILE_CREEPS */

import cache from 'utils/cache';
import container from 'utils/container';
import hivemind from 'hivemind';
import PathManager from 'empire/remote-path-manager';
import Role from 'role/role';
import TransporterRole from 'role/transporter';
import utilities from 'utilities';
import {encodePosition, decodePosition, serializePositionPath, deserializePositionPath} from 'utils/serialization';
import {getCostMatrix} from 'utils/cost-matrix';
import {getUsername} from 'utils/account';
import {mustNotProvoke, isProtectedStructure} from 'utils/provocation';
import {countTravel, hasGivenUp, retryTravel} from 'utils/creep-progress';
import {isRoomCenter, ROOM_CENTER_RANGE} from 'utils/map';
import SquadManager from 'manager.squad';

interface ControllerTargetOption extends WeightedOption {
	type: 'controller';
	object: StructureController;
}

interface CreepTargetOption extends WeightedOption {
	type: 'creep';
	object: Creep;
}

interface HostileCreepTargetOption extends WeightedOption {
	type: 'hostilecreep';
	object: Creep;
}

interface HostileStructureTargetOption extends WeightedOption {
	type: 'hostilestructure';
	object: AnyStructure;
}

type MilitaryTargetOption = ControllerTargetOption | CreepTargetOption | HostileCreepTargetOption | HostileStructureTargetOption;

declare global {
	interface BrawlerCreep extends Creep {
		memory: BrawlerCreepMemory;
		heapMemory: BrawlerCreepHeapMemory;
	}

	interface BrawlerCreepMemory extends CreepMemory {
		role: 'brawler';
		initialized?: boolean;
		squadName: string;
		squadUnitType: SquadUnitType;
		fillWithEnergy?: boolean;
		pathTarget?: string;
		order: {
			type: 'attack' | 'heal' | 'claim';
			target: Id<Creep | AnyStructure>;
		};
		target: string;

		patrolPoint: Id<StructureKeeperLair>;
	}

	interface CachedPath {
		// The remote mining path, not replaced by other movement.
		isRemotePath?: boolean;
	}

	interface BrawlerCreepHeapMemory extends CreepHeapMemory {
		// Ids of targets we couldn't reach, with the time until we ignore them.
		_unreachableTargets?: Record<string, number>;
	}
}

export default class BrawlerRole extends Role {
	transporterRole: TransporterRole;
	squadManager: SquadManager;

	constructor() {
		super();

		// Military creeps are always fully active!
		this.stopAt = 0;
		this.throttleAt = 0;

		this.transporterRole = new TransporterRole();

		this.squadManager = container.get('SquadManager');
	}

	/**
	 * Makes a creep behave like a brawler.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 */
	run(creep: BrawlerCreep) {
		// A defender which could not get to its target.
		if (creep.heapMemory.suicideSpawn && !creep.memory.squadName) {
			this.performRecycle(creep);
			return;
		}

		if (!creep.memory.initialized) {
			this.initBrawlerState(creep);
		}

		// Target is recalculated every tick for best results.
		this.calculateMilitaryTarget(creep);

		this.performMilitaryMove(creep);

		if (creep.memory.order) {
			// Attack ordered target first.
			const target = Game.getObjectById<Creep | AnyStructure>(creep.memory.order.target);

			if (target instanceof StructureController && !target.my && this.attackMilitaryTarget(creep, target)) return;
		}

		container.get('CombatManager').manageCombatActions(creep);
	}

	/**
	 * Initializes memory of military creeps.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 */
	initBrawlerState(creep: BrawlerCreep) {
		creep.memory.initialized = true;

		if (creep.memory.squadUnitType === 'builder') {
			creep.memory.fillWithEnergy = true;
		}
	}

	/**
	 * Sets a good military target for this creep.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 */
	calculateMilitaryTarget(creep: BrawlerCreep) {
		const options = this.getAvailableMilitaryTargets(creep);
		const unreachable = creep.heapMemory._unreachableTargets;
		const reachable = unreachable ? options.filter(option => !(Game.time < unreachable[option.object.id]) || creep.pos.getRangeTo(option.object.pos) <= 3) : options;
		const best = utilities.getBestOption(reachable.length > 0 ? reachable : options);

		if (!best) {
			delete creep.memory.order;
			return;
		}

		let action: 'attack' | 'heal' | 'claim' = 'heal';
		if (best.type === 'hostilecreep' || best.type === 'hostilestructure') {
			action = 'attack';
		}
		else if (best.type === 'controller') {
			action = 'claim';
		}

		creep.memory.order = {
			type: action,
			target: best.object.id,
		};
	}

	/**
	 * Get a priority list of military targets for this creep.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 *
	 * @return {Array}
	 *   An array of target options for this creep.
	 */
	getAvailableMilitaryTargets(creep: BrawlerCreep) {
		const options: MilitaryTargetOption[] = [];

		if (!creep.memory.target) return options;

		const targetPosition = decodePosition(creep.memory.target);
		if (!targetPosition) {
			delete creep.memory.target;
			return options;
		}

		// @todo Defend ourselves even when not in target room.
		if (creep.pos.roomName !== targetPosition.roomName) return options;

		// Find enemies to attack.
		if (creep.getActiveBodyparts(ATTACK) || creep.getActiveBodyparts(RANGED_ATTACK)) {
			this.addMilitaryAttackOptions(creep, options);
		}

		// Find friendlies to heal.
		if (creep.getActiveBodyparts(HEAL)) {
			this.addMilitaryHealOptions(creep, options);
		}

		// Attack / Reserve controllers.
		if (creep.getActiveBodyparts(CLAIM) > 0 && creep.room.controller && !creep.room.controller.my && creep.room.controller.owner) {
			options.push({
				priority: 5,
				weight: 0,
				type: 'controller',
				object: creep.room.controller,
			});
		}

		if (creep.getActiveBodyparts(CLAIM) > 0 && creep.room.controller && !creep.room.controller.owner) {
			options.push({
				priority: 4,
				weight: 0,
				type: 'controller',
				object: creep.room.controller,
			});
		}

		// @todo Run home for healing if no functional parts are left.
		// @todo This should not be in a get function, but have it's own option type.
		if (options.length === 0 && creep.getActiveBodyparts(CLAIM) > 0 && creep.memory.squadName.startsWith('expand')) {
			this.performRecycle(creep);
		}

		return options;
	}

	/**
	 * Adds attack options to military targets for this creep.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 * @param {Array} options
	 *   An array of target options for this creep.
	 */
	addMilitaryAttackOptions(creep: BrawlerCreep, options: MilitaryTargetOption[]) {
		const enemies = creep.room.find(FIND_HOSTILE_CREEPS);
		const targetPosition = decodePosition(creep.memory.target);

		if (enemies && enemies.length > 0) {
			for (const enemy of enemies) {
				if (hivemind.relations.isAlly(enemy.owner.username)) continue;
				if (mustNotProvoke(enemy.owner.username, creep.room)) continue;

				const option: HostileCreepTargetOption = {
					priority: 4,
					weight: 1 - (creep.pos.getRangeTo(enemy) / 50),
					type: 'hostilecreep',
					object: enemy,
				};

				// Check if enemy is harmless, and adjust priority.
				if (!enemy.isDangerous()) {
					option.priority = 1;
				}

				// @todo Calculate weight / priority from distance, HP left, parts.

				options.push(option);
			}
		}

		// Find structures to attack.
		let structures = creep.room.find(FIND_HOSTILE_STRUCTURES, {
			filter: structure => structure.structureType !== STRUCTURE_CONTROLLER && structure.structureType !== STRUCTURE_STORAGE && structure.hits,
		});
		if (!creep.room.controller?.owner || hivemind.relations.isAlly(creep.room.controller.owner.username)) {
			// Outside of owned rooms, only attack invader cores.
			structures = creep.room.structuresByType[STRUCTURE_INVADER_CORE] || [];
		}

		// Attack structures under target flag (even if non-hostile, like walls).
		// Remote defenders may be sent to a path tile, don't attack our road there.
		const directStructures = creep.memory.operation ? [] : targetPosition.lookFor(LOOK_STRUCTURES);
		for (const structure of (directStructures as AnyOwnedStructure[]) || []) {
			if (structure.structureType !== STRUCTURE_CONTROLLER && structure.hits) {
				structures.push(structure);
			}
		}

		for (const structure of structures) {
			if (isProtectedStructure(structure, creep.room)) continue;

			const option: HostileStructureTargetOption = {
				priority: encodePosition(structure.pos) === creep.memory.target ? 5 : 2,
				weight: 0,
				type: 'hostilestructure',
				object: structure,
			};

			// @todo Calculate weight / priority from distance, HP left, parts.
			if (structure.structureType === STRUCTURE_SPAWN) {
				option.priority = 4;
			}

			if (structure.structureType === STRUCTURE_TOWER) {
				option.priority = 3;
			}

			options.push(option);
		}

		// Find walls in front of controller.
		if (creep.room.controller && creep.room.controller.owner && !creep.room.controller.my) {
			const structures = creep.room.controller.pos.findInRange(FIND_STRUCTURES, 1, {
				filter: structure => structure.structureType !== STRUCTURE_CONTROLLER,
			});

			for (const structure of structures) {
				if (isProtectedStructure(structure, creep.room)) continue;

				const option: HostileStructureTargetOption = {
					priority: 0,
					weight: 0,
					type: 'hostilestructure',
					object: structure,
				};

				options.push(option);
			}
		}
	}

	/**
	 * Adds heal options to military targets for this creep.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 * @param {Array} options
	 *   An array of target options for this creep.
	 */
	addMilitaryHealOptions(creep: BrawlerCreep, options: MilitaryTargetOption[]) {
		let damaged = creep.room.find(FIND_MY_CREEPS, {
			filter: friendly => ((friendly.id !== creep.id) && (friendly.hits < friendly.hitsMax)),
		});
		if (_.size(damaged) === 0) {
			damaged = creep.room.find(FIND_HOSTILE_CREEPS, {
				filter: friendly => ((friendly.id !== creep.id) && (friendly.hits < friendly.hitsMax) && hivemind.relations.isAlly(friendly.owner.username)),
			});
		}

		for (const friendly of damaged) {
			const option: CreepTargetOption = {
				priority: 3,
				weight: 0,
				type: 'creep',
				object: friendly,
			};

			// @todo Calculate weight / priority from distance, HP left, parts.

			options.push(option);
		}
	}

	/**
	 * Makes a creep move towards its designated target.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 */
	performMilitaryMove(creep: BrawlerCreep) {
		if (creep.isPartOfTrain() && this.performTrainMove(creep) !== OK) return;

		if (creep.memory.fillWithEnergy) {
			if (creep.room.isMine() && creep.store.getFreeCapacity() > 0) {
				if (creep.room.getEffectiveAvailableEnergy() < 3000) {
					creep.whenInRange(5, new RoomPosition(25, 25, creep.room.name), () => {});
					return;
				}

				this.transporterRole.performGetEnergy(creep as unknown as TransporterCreep);
				return;
			}

			delete creep.memory.fillWithEnergy;
		}

		let allowDanger = true;
		let isWaiting = false;
		if (creep.memory.squadName) {
			isWaiting = this.performSquadMove(creep);

			// Don't move expansion squads through enemy rooms.
			if (creep.memory.squadName.startsWith('expand')) allowDanger = false;
		}

		if (creep.memory.target) {
			const targetPosition = decodePosition(creep.memory.target);
			if (targetPosition && creep.pos.roomName === targetPosition.roomName) {
				this.militaryRoomReached(creep);
			}

			// A retreating raid squad does not stop to fight until it is home.
			if (creep.memory.squadName === 'raid' && Game.rooms[targetPosition.roomName]?.isMine() && !creep.room.isMine()) {
				creep.interRoomTravel(targetPosition, allowDanger);
				return;
			}

			let enemiesNearby = false;
			// Avoided rooms are only passed through, we just shoot back on the way.
			if (
				!hivemind.settings.get('avoidedRooms').includes(creep.room.name)
				&& (creep.getActiveBodyparts(ATTACK) || creep.getActiveBodyparts(RANGED_ATTACK) || creep.getActiveBodyparts(HEAL))
			) {
				// Check for enemies and interrupt move accordingly.
				_.each(creep.room.enemyCreeps, (hostiles, owner) => {
					if (hivemind.relations.isAlly(owner) || mustNotProvoke(owner, creep.room)) return null;

					_.each(hostiles, c => {
						if (!c.isDangerous()) return null;
						if (c.owner.username === SYSTEM_USERNAME || c.owner.username === 'Invader' || c.owner.username === 'Source Keeper') return null;

						enemiesNearby = true;
						return false;
					});

					if (enemiesNearby) return false;

					return null;
				});
			}

			if (!enemiesNearby) {
				if (this.travelToTarget(creep, targetPosition, allowDanger)) return;

				if (hasGivenUp(creep, targetPosition.roomName)) {
					if (!creep.memory.squadName) {
						this.abandonTarget(creep);
						return;
					}

					// Squad units stay where they are.
					if (creep.pos.roomName !== targetPosition.roomName) return;
				}
			}

			if (enemiesNearby) {
				// Fighting takes us off the remote path, load it again afterwards.
				delete creep.memory.cachedPath?.isRemotePath;

				// @todo We want to ideally move to `targetPosition`, so use that as target if possible.
				container.get('CombatManager').performKitingMovement(creep, container.get('CombatManager').getMostValuableTarget(creep));
				return;
			}
		}

		// An order may be left over from the tick the squad lost its target.
		if (creep.memory.order && !isWaiting) {
			const target = Game.getObjectById(creep.memory.order.target);
			this.moveToEngageTarget(creep, target);

			return;
		}

		if (creep.memory.squadName) {
			// This only gets called for squad units in a room where no fighting
			// needs to take place.
			const squad = this.squadManager.getSquad(creep.memory.squadName);
			const targetPos = squad && squad.getTarget();
			if (targetPos) {
				if (creep.pos.roomName !== targetPos.roomName && hasGivenUp(creep, targetPos.roomName)) return;

				let range = this.isPositionBlocked(targetPos) ? 3 : 0;
				if (isRoomCenter(targetPos)) range = ROOM_CENTER_RANGE;
				creep.whenInRange(range, targetPos, () => {
					const structures = targetPos.lookFor(LOOK_STRUCTURES);
					if (_.some(structures, s => s.structureType === STRUCTURE_PORTAL)) {
						creep.move(creep.pos.getDirectionTo(targetPos));
					}
				});

				return;
			}
		}

		// Simple Room defenders. Look for enemies and engage.
		const enemies: Creep[] = [];
		for (const username in creep.room.enemyCreeps || {}) {
			if (hivemind.relations.isAlly(username) || mustNotProvoke(username, creep.room)) continue;

			enemies.push(..._.filter(creep.room.enemyCreeps[username], enemy => enemy.isDangerous()));
		}

		const closestEnemy = creep.pos.findClosestByRange(enemies);
		if (closestEnemy) {
			creep.whenInRange(1, closestEnemy, () => null, {allowDanger: true});
			return;
		}

		if (isWaiting) return;

		this.waitForEnemies(creep);
	}

	/**
	 * Moves toward the target room, along the remote mining path if we have one.
	 *
	 * @return {boolean}
	 *   True if the creep is still on the way.
	 */
	travelToTarget(creep: BrawlerCreep, targetPosition: RoomPosition, allowDanger: boolean): boolean {
		if (creep.memory.pathTarget) {
			// The target may be too close to the border for isInRoom().
			if (creep.pos.roomName === targetPosition.roomName && (creep.isInRoom() || creep.pos.getRangeTo(targetPosition) <= 3)) {
				delete creep.memory.pathTarget;
				creep.clearCachedPath();
			}
			else if (this.followRemotePath(creep, targetPosition.roomName)) {
				// In the target room, interRoomTravel() would take us as arrived.
				const isStuck = !creep.memory.squadName && countTravel(creep, targetPosition.roomName);
				if (!isStuck || creep.pos.roomName === targetPosition.roomName) return true;

				// The nav mesh is the other route.
				delete creep.memory.pathTarget;
				creep.clearCachedPath();
				if (!creep.heapMemory._travel.retried) retryTravel(creep);
			}
		}

		return creep.interRoomTravel(targetPosition, allowDanger);
	}

	/**
	 * Recycles a defender which can't get to its target, with its whole train.
	 */
	abandonTarget(creep: BrawlerCreep) {
		cache.inHeap('unreachable:' + creep.memory.target, 1500, () => true);
		for (const part of creep.isPartOfTrain() ? creep.getTrainParts() : [creep]) {
			this.performRecycle(part);
		}
	}

	/**
	 * Follows the remote mining path toward the source.
	 *
	 * @return {boolean}
	 *   False if there is no path through the current room, it is used up, or we
	 *   are past the target room.
	 */
	followRemotePath(creep: BrawlerCreep, targetRoom: string): boolean {
		const isLoaded = creep.memory.cachedPath?.isRemotePath;
		const path = isLoaded ? creep.getCachedPath() : new PathManager().getPathFor(decodePosition(creep.memory.pathTarget));
		const rooms = path?.map(pos => pos.roomName) || [];
		// Order from our room to the source, as the cached path already is.
		if (!isLoaded) rooms.reverse();
		const index = rooms.indexOf(creep.pos.roomName);
		if (index === -1) return false;

		// Past the target room, e.g. after kiting. Give up on the path, or it would
		// lead us out again as soon as we're back.
		const targetIndex = rooms.lastIndexOf(targetRoom);
		if (targetIndex !== -1 && index > targetIndex) {
			delete creep.memory.pathTarget;
			creep.clearCachedPath();
			return false;
		}

		if (!isLoaded) {
			creep.setCachedPath(serializePositionPath(path), true);
			creep.memory.cachedPath.isRemotePath = true;
			// Or goTo() would take this for the path to its last target.
			delete creep.memory.go;
		}

		if (creep.hasArrived()) {
			creep.clearCachedPath();
			return false;
		}

		creep.followCachedPath();
		return true;
	}

	/**
	 * Keeps a creep with nothing to fight in a useful place.
	 */
	waitForEnemies(creep: BrawlerCreep) {
		if (creep.memory.operation && creep.memory.target) {
			creep.whenInRange(3, decodePosition(creep.memory.target), () => null);
			return;
		}

		creep.whenInRange(creep.room.isMine() ? 10 : ROOM_CENTER_RANGE, new RoomPosition(25, 25, creep.pos.roomName), () => null);
	}

	isPositionBlocked(position: RoomPosition): boolean {
		const room = Game.rooms[position.roomName];
		if (!room) return false;

		const terrain = new Room.Terrain(room.name);
		if (terrain && terrain.get(position.x, position.y) === TERRAIN_MASK_WALL) return true;

		const structures = position.lookFor(LOOK_STRUCTURES);
		for (const structure of structures) {
			if (!structure.isWalkable()) return true;
			if (structure.structureType === STRUCTURE_PORTAL) return true;
		}

		return false;
	}

	moveToEngageTarget(creep: BrawlerCreep, target: Creep | AnyStructure | null) {
		if (!target) {
			// @todo Still try to avoid other hostiles.
			this.waitForEnemies(creep);

			return;
		}

		if (creep.getActiveBodyparts(ATTACK)) {
			// @todo Use custom cost matrix to determine which structures we may move through on our way to the target.
			const ignore = (!creep.room.controller?.owner || (!creep.room.controller.my && !hivemind.relations.isAlly(creep.room.controller.owner.username)));
			this.chaseTarget(creep, target, 0);

			return;
		}

		if (creep.getActiveBodyparts(RANGED_ATTACK)) {
			// @todo Use custom cost matrix to determine which structures we may move through on our way to the target.
			const ignore = (!creep.room.controller?.owner || (!creep.room.controller.my && !hivemind.relations.isAlly(creep.room.controller.owner.username)));
			if (creep.pos.getRangeTo(target.pos) >= 3) {
				this.chaseTarget(creep, target, 2);

				return;
			}

			// @todo Only flee from melee creeps.
			// @todo Adjust cost matrix to disincentivize tiles around hostiles.
			// @todo Include friendly creeps in obstacle list to prevent blocking.
			const result = PathFinder.search(creep.pos, {pos: target.pos, range: 2}, {
				roomCallback: roomName => getCostMatrix(roomName, {ignoreMilitary: true}),
				flee: true,
				maxRooms: 1,
			});

			if (result.path && result.path.length > 0) {
				creep.move(creep.pos.getDirectionTo(result.path[0]));
			}

			return;
		}

		// Non-combat creeps just move toward their target.
		creep.whenInRange(1, target, () => {});
	}

	/**
	 * Moves towards a target, and ignores it for a while if it can't be reached.
	 */
	chaseTarget(creep: BrawlerCreep, target: Creep | AnyStructure, range: number) {
		if (creep.chase(target.pos, range)) return;

		creep.heapMemory._unreachableTargets = {...creep.heapMemory._unreachableTargets, [target.id]: (Game.time as number) + 10};
	}

	performTrainMove(creep: BrawlerCreep) {
		// @todo Implement joined room border traversal.

		if (!creep.isTrainFullySpawned()) {
			// @todo Refresh creep if spawning takes a long time.

			// Stay inside of spawn room.
			const roomCenter = new RoomPosition(25, 25, creep.pos.roomName);
			if (creep.pos.getRangeTo(roomCenter) > 20) {
				creep.whenInRange(20, roomCenter, () => {});
				return ERR_BUSY;
			}

			// Move randomly around the room to not block spawns or other creeps.
			const direction = (1 + Math.floor(Math.random() * 8)) as DirectionConstant;
			creep.move(direction);
			return ERR_BUSY;
		}

		// Only the train head will schedule movement intents. The other creeps will
		// move when the head moves.
		if (!creep.isTrainHead()) return ERR_NOT_OWNER;

		// Make sure train is joined.
		if (!creep.isTrainJoined()) {
			creep.joinTrain();
			return ERR_BUSY;
		}

		// If any segment is fatigued, we can't move, or only move adjacent to
		// next segment.
		const segments = creep.getTrainParts();
		for (const segment of segments) {
			if (segment.fatigue > 0) return ERR_TIRED;
		}

		// Head may move. Make sure all other parts follow.
		for (let i = 1; i < segments.length; i++) {
			if (segments[i].pos.roomName !== segments[i - 1].pos.roomName) {
				segments[i].moveToRange(segments[i - 1].pos, 1);
				continue;
			}

			segments[i].move(segments[i].pos.getDirectionTo(segments[i - 1].pos));
		}

		return OK;
	}

	/**
	 * Makes a creep move as part of a squad.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 *
	 * @return {boolean}
	 *   True if the creep is waiting or renewing in its spawn room.
	 */
	performSquadMove(creep: BrawlerCreep): boolean {
		// Check if there are orders and set a target accordingly.
		const squad = this.squadManager.getSquad(creep.memory.squadName);
		if (!squad) return false; // @todo Go recycle.

		// Movement is dictated by squad orders.
		const orders = squad.getOrders();
		if (orders.length > 0) {
			creep.memory.target = orders[0].target;
		}
		else {
			delete creep.memory.target;
		}

		if (creep.memory.target) return false;

		// If no order has been given, wait by spawn and renew.
		const spawnRoom = squad.getSpawn();
		if (!spawnRoom || creep.pos.roomName !== spawnRoom) return false;

		// Refresh creep if it's getting low, so that it has high lifetime when a mission finally starts.
		if (creep.ticksToLive < CREEP_LIFE_TIME * 0.66) {
			const spawn = creep.pos.findClosestByRange<StructureSpawn>(FIND_STRUCTURES, {
				filter: structure => structure.structureType === STRUCTURE_SPAWN,
			});

			if (spawn) {
				creep.whenInRange(1, spawn, () => {
					spawn.renewCreep(creep);
				});
				return true;
			}
		}

		// If there's nothing to do, move back to spawn room center.
		creep.whenInRange(5, new RoomPosition(25, 25, creep.pos.roomName), () => {});
		return true;
	}

	/**
	 * Potentially modifies a creep when target room has been reached.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 */
	militaryRoomReached(creep: BrawlerCreep) {
		if (creep.memory.squadUnitType === 'builder' && creep.room.controller) {
			// Rebrand as remote builder to work in this room from now on.
			const newCreep = creep as unknown as RemoteBuilderCreep;
			newCreep.memory.role = 'builder.remote';
			newCreep.memory.target = encodePosition(newCreep.pos);
			newCreep.memory.singleRoom = newCreep.pos.roomName;
		}
	}

	/**
	 * Makes a creep try to attack its designated target or nearby enemies.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 * @return {boolean}
	 *   True if an attack was made. Will be false even if a ranged attack was made.
	 */
	performMilitaryAttack(creep: BrawlerCreep) {
		if (creep.memory.order) {
			// Attack ordered target first.
			const target = Game.getObjectById<Creep | AnyStructure>(creep.memory.order.target);

			if (target && (!("my" in target) || !target.my) && this.attackMilitaryTarget(creep, target)) return (creep.getActiveBodyparts(ATTACK) || 0) > 0;
		}

		// See if enemies are nearby, attack one of those.
		const hostiles = creep.pos.findInRange(FIND_HOSTILE_CREEPS, 3);
		for (const hostile of hostiles) {
			// Check if enemy is harmless, and ignore it.
			if (!hostile.isDangerous()) continue;
			if (hostile.owner && hivemind.relations.isAlly(hostile.owner.username)) continue;

			if (creep.getActiveBodyparts(ATTACK) && creep.attack(hostile) === OK) {
				creep.moveTo(hostile);
				return true;
			}

			if (creep.getActiveBodyparts(RANGED_ATTACK) && creep.rangedAttack(hostile) === OK) {
				return false;
			}
		}

		// Don't attack structures in allied rooms.
		if (creep.room.controller && creep.room.controller.owner && hivemind.relations.isAlly(creep.room.controller.owner.username)) return false;

		// See if enemy structures are nearby, attack one of those.
		const structures = creep.pos.findInRange(FIND_HOSTILE_STRUCTURES, 1, {
			filter: structure => structure.structureType !== STRUCTURE_CONTROLLER && structure.structureType !== STRUCTURE_STORAGE && structure.structureType !== STRUCTURE_TERMINAL && (
				!structure.owner || !hivemind.relations.isAlly(structure.owner.username)
			),
		});
		// Find target with lowest HP to kill off (usually relevant while trying to break through walls).
		let lowestStructure;
		for (const structure of structures) {
			if (structure.hits && (!lowestStructure || structure.hits < lowestStructure.hits)) {
				lowestStructure = structure;
			}
		}

		if (creep.attack(lowestStructure) === OK) {
			return true;
		}

		return false;
	}

	/**
	 * Makes a creep try to attack its designated target.
	 *
	 * @param {Creep} creep
	 *   The creep to run logic for.
	 * @param {RoomObject} target
	 *   Target to try and attack.
	 *
	 * @return {boolean}
	 *   True if an attack or ranged attack was made.
	 */
	attackMilitaryTarget(creep: BrawlerCreep, target: Creep | AnyStructure) {
		// Works for creeps and controllers, too, as it checks their owner.
		if (isProtectedStructure(target as AnyStructure, creep.room)) return false;

		if (target instanceof StructureController) {
			if (target.owner && creep.attackController(target) === OK) {
				return true;
			}

			// If attack flag is directly on controller, claim it, otherwise just reserve.
			if (creep.memory.squadName) {
				const squad = this.squadManager.getSquad(creep.memory.squadName);
				const targetPos = squad && squad.getTarget();
				if (targetPos && targetPos.getRangeTo(target) === 0) {
					if (target.reservation && target.reservation.username !== getUsername()) {
						return this.attackReservation(creep, target);
					}

					if (creep.claimController(target) === OK) {
						return true;
					}
				}
			}
			else if (creep.reserveController(target) === OK) {
				return true;
			}
		}
		else if (!('owner' in target) || !hivemind.relations.isAlly(target.owner.username)) {
			if (creep.getActiveBodyparts(ATTACK) && creep.attack(target) === OK) {
				return true;
			}

			if (creep.getActiveBodyparts(RANGED_ATTACK) && creep.rangedAttack(target) === OK) {
				return true;
			}
		}

		return false;
	}

	/**
	 * Attacks another user's reservation, unless that would provoke them.
	 */
	attackReservation(creep: BrawlerCreep, target: StructureController): boolean {
		if (mustNotProvoke(target.reservation.username, creep.room)) return false;

		creep.attackController(target);
		return true;
	}
}
