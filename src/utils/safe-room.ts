// Enough safe mode left for a new creep to spawn, travel and pay for itself.
const MIN_SAFE_MODE_TICKS = 1000;

/**
 * Checks if enemies in a room are harmless because of our safe mode.
 */
export function isProtectedRoom(roomName: string): boolean {
	const room = Game.rooms[roomName];
	return Boolean(room?.isMine()) && room.controller.safeMode > MIN_SAFE_MODE_TICKS;
}
