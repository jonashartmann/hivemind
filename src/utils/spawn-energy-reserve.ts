// No runtime imports, so `node --test` can load this file.

// Without storage or terminal, delivered energy lies on the ground. While spawn
// and extensions are not full, transporters get to use it before workers do.
export function needsSpawnEnergyReserve(room: Room): boolean {
	return room.controller?.level >= 3
		&& !room.storage
		&& !room.terminal
		&& room.energyAvailable < room.energyCapacityAvailable
		&& Object.keys(room.creepsByRole?.transporter ?? {}).length > 0;
}
