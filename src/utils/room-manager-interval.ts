/* global FIND_MY_SPAWNS */

/**
 * Gets how many ticks should pass between room manager runs.
 *
 * Owned rooms without a spawn are checked more often, so it gets placed soon.
 */
export function getRoomManagerInterval(room: Room, isPrioritized: boolean): number {
	if (isPrioritized) return 0;

	return room.isMine() && room.find(FIND_MY_SPAWNS).length === 0 ? 20 : 100;
}
