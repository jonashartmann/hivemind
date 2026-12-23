// No runtime imports, so `node --test` can load this file directly.

// Construction sites and structures can be `my` too, but have a structureType.
const isOwnCreep = (object: any): boolean => object.my && !object.structureType;

/**
 * Finds fights our creeps take part in, from one room's event log.
 */
export default function findOffenseFight(
	events: EventItem[],
	resolve: (id: string) => any,
	controller: StructureController | undefined,
	isIgnored: (username: string) => boolean,
): Sighting | null {
	const creeps = new Set<string>();
	const players = new Set<string>();
	const add = (creepId: string, username: string | undefined) => {
		if (!username || isIgnored(username)) return;
		creeps.add(creepId);
		players.add(username);
	};

	for (const event of events) {
		if (event.event === EVENT_ATTACK) {
			const attacker = resolve(event.objectId);
			const target = resolve(event.data.targetId);
			if (!attacker || !target) continue;

			if (isOwnCreep(attacker) && !target.my) {
				// Unowned structures (walls, containers) count against the room owner.
				add(event.objectId, target.owner?.username ?? controller?.owner?.username);
			}
			else if (isOwnCreep(target) && !attacker.my) {
				add(event.data.targetId, attacker.owner?.username);
			}
		}
		else if (event.event === EVENT_ATTACK_CONTROLLER) {
			const attacker = resolve(event.objectId);
			if (!attacker || !isOwnCreep(attacker)) continue;

			add(event.objectId, controller?.owner?.username ?? controller?.reservation?.username);
		}
	}

	return creeps.size > 0 ? {strength: creeps.size, players: [...players]} : null;
}
