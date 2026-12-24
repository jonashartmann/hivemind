import cache from 'utils/cache';
import container from 'utils/container';
import hivemind from 'hivemind';
import {getUsername} from 'utils/account';
import {getRoomIntel} from 'room-intel';

function isNpcOrAlly(userName: string): boolean {
	return hivemind.relations.isNpc(userName) || hivemind.relations.isAlly(userName);
}

/**
 * Checks if a user's highest known RCL is above ours.
 *
 * Never true for NPCs and allies, or while segment memory is not ready.
 */
function isStrongerPlayer(userName: string): boolean {
	if (!userName || isNpcOrAlly(userName)) return false;
	if (!hivemind.segmentMemory.isReady()) return false;

	const theirRcl = cache.inHeap('playerRcl:' + userName, 500, () => Math.max(0, ...container.get('PlayerIntelManager')
		.get(userName)
		.getAllOwnedRooms()
		.map(roomName => getRoomIntel(roomName).getRcl())));

	return theirRcl > Math.max(0, ...Game.myRooms.map(myRoom => myRoom.controller.level));
}

/**
 * Checks if a user is stronger than us and must not be provoked in this room.
 *
 * Never true in our own rooms, or for NPCs and allies.
 */
function mustNotProvoke(userName: string, room: Room): boolean {
	if (!userName || room.isMine()) return false;
	if (!isNpcOrAlly(userName) && (room.enemyCreeps[userName] || []).some(creep => creep.body.some(part => part.boost))) return true;

	return isStrongerPlayer(userName);
}

/**
 * Checks if we may attack another user's reservation in this room.
 *
 * False while segment memory is not ready, as we cannot tell who is stronger.
 */
function mayAttackReservation(userName: string, room: Room): boolean {
	return hivemind.segmentMemory.isReady() && !mustNotProvoke(userName, room);
}

/**
 * Checks if a room was last seen reserved by a stronger player.
 *
 * The reservation's remaining time is ignored until the room is seen again.
 */
function isReservedByStrongerPlayer(roomName: string): boolean {
	// Room intel throws an error while segment memory is not ready.
	if (!hivemind.segmentMemory.isReady()) return false;

	const userName = getRoomIntel(roomName).getReservationStatus()?.username;

	return userName !== getUsername() && isStrongerPlayer(userName);
}

/**
 * Checks if a structure belongs to a user we must not provoke.
 *
 * Unowned structures count as belonging to the room's owner or reserver.
 */
function isProtectedStructure(structure: AnyStructure, room: Room): boolean {
	const userName = 'owner' in structure
		? structure.owner?.username
		: room.controller?.owner?.username ?? room.controller?.reservation?.username;

	return mustNotProvoke(userName, room);
}

export {
	mustNotProvoke,
	isProtectedStructure,
	mayAttackReservation,
	isReservedByStrongerPlayer,
};
