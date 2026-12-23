import cache from 'utils/cache';
import container from 'utils/container';
import hivemind from 'hivemind';
import {getRoomIntel} from 'room-intel';

/**
 * Checks if a user is stronger than us and must not be provoked in this room.
 *
 * Never true in our own rooms, or for NPCs and allies.
 */
function mustNotProvoke(userName: string, room: Room): boolean {
	if (!userName || room.isMine()) return false;
	if (hivemind.relations.isNpc(userName) || hivemind.relations.isAlly(userName)) return false;
	if ((room.enemyCreeps[userName] || []).some(creep => creep.body.some(part => part.boost))) return true;
	if (!hivemind.segmentMemory.isReady()) return false;

	const theirRcl = cache.inHeap('playerRcl:' + userName, 500, () => Math.max(0, ...container.get('PlayerIntelManager')
		.get(userName)
		.getAllOwnedRooms()
		.map(roomName => getRoomIntel(roomName).getRcl())));

	return theirRcl > Math.max(0, ...Game.myRooms.map(myRoom => myRoom.controller.level));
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
};
