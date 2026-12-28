// No runtime imports, so `node --test` can load this file.

// While spawn and extensions need energy, transporters should prefer a near
// source over a slightly bigger one far away.
export function getEnergySourceWeight(creep: Creep, target: RoomObject, amount: number): number {
	const room = creep.room;
	if (creep.memory.role !== 'transporter' || room.energyAvailable >= room.energyCapacityAvailable) return amount / 100;

	return Math.min(1, amount / creep.store.getFreeCapacity()) - (creep.pos.getRangeTo(target.pos) / 50);
}
