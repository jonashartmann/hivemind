import cache from 'utils/cache';
import container from 'utils/container';
import hivemind from 'hivemind';
import {getUsername} from 'utils/account';
import {getRoomIntel} from 'room-intel';

declare global {
	interface Memory {
		// Players who beat us in one of our rooms, with the tick it last happened.
		strongerPlayers?: Record<string, number>;
	}
}

function isNpcOrAlly(userName: string): boolean {
	return hivemind.relations.isNpc(userName) || hivemind.relations.isAlly(userName);
}

/**
 * Checks if a user beat us before, has a highest known RCL above ours, or has
 * no known RCL at all.
 *
 * Never true for us, NPCs and allies. Always true for other players while
 * segment memory is not ready, as we cannot tell who is stronger.
 */
function isStrongerPlayer(userName: string): boolean {
	if (!userName || userName === getUsername() || isNpcOrAlly(userName)) return false;
	if (!hivemind.segmentMemory.isReady() || Memory.strongerPlayers?.[userName]) return true;

	const theirRcl = cache.inHeap('playerRcl:' + userName, 500, () => Math.max(0, ...container.get('PlayerIntelManager')
		.get(userName)
		.getAllOwnedRooms()
		.map(roomName => getRoomIntel(roomName).getRcl())));

	return theirRcl === 0 || theirRcl > Math.max(0, ...Game.myRooms.map(myRoom => myRoom.controller.level));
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
 * Checks if a room was last seen reserved by a stronger player.
 *
 * The reservation's remaining time is ignored until the room is seen again.
 */
function isReservedByStrongerPlayer(roomName: string): boolean {
	// Room intel throws an error while segment memory is not ready.
	if (!hivemind.segmentMemory.isReady()) return false;

	return isStrongerPlayer(getRoomIntel(roomName).getReservationStatus()?.username);
}

/**
 * Checks if a room was last seen owned by a stronger player.
 */
function isOwnedByStrongerPlayer(roomName: string): boolean {
	// Room intel throws an error while segment memory is not ready.
	if (!hivemind.segmentMemory.isReady()) return false;

	return isStrongerPlayer(getRoomIntel(roomName).getOwner());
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
	isReservedByStrongerPlayer,
	isOwnedByStrongerPlayer,
};
