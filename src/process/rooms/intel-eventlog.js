// ponytail: plain JS so swarm tests can import without a build step
const EVENT_ATTACK = 1;
const EVENT_ATTACK_CONTROLLER = 3;

/**
 * Scans a room's event log for attacks by non-ally creeps and marks enemies
 * unsafe when found. Called after the cached enemyCreeps scan so we catch
 * attacks that happened during the cache window.
 *
 * @param {object} enemies - mutable enemies record from room.memory
 * @param {Array}  eventLog - return value of room.getEventLog()
 * @param {Function} getObjectById - Game.getObjectById
 * @param {Function} isAlly - hivemind.relations.isAlly(username)
 * @param {number}  now - Game.time
 */
export function applyEventLogToEnemies(enemies, eventLog, getObjectById, isAlly, now) {
	if (!enemies.safe) return;

	for (const event of eventLog) {
		if (event.event !== EVENT_ATTACK && event.event !== EVENT_ATTACK_CONTROLLER) continue;
		const creep = getObjectById(event.objectId);
		// Towers and other structures have no body; only creeps count.
		if (!creep?.body) continue;
		if (creep.my) continue;
		// Source Keepers are expected in their rooms, don't flag them here.
		if (creep.owner?.username === 'Source Keeper') continue;
		if (creep.owner && isAlly(creep.owner.username)) continue;
		enemies.safe = false;
		enemies.expires = now + 10;
		break;
	}
}
