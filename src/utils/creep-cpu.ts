// CPU used by each creep over the last 100 ticks, kept in the heap as ten sums of 10 ticks each.
// Ticks without a record, like throttled ones, count as 0.
const STEP = 10;
const STEPS = 10;

const history = new Map<string, Array<{step: number; cpu: number}>>();

export function recordCreepCpu(name: string, cpu: number) {
	const step = Math.floor(Game.time / STEP);
	let sums = history.get(name);
	if (!sums) history.set(name, sums = []);

	const index = step % STEPS;
	if (sums[index]?.step !== step) sums[index] = {step, cpu: 0};
	sums[index].cpu += cpu;
}

// The living creep with the highest sum. Also forgets dead creeps.
export function getTopCreepCpu(): BotStats['topCreep'] {
	const expired = Math.floor(Game.time / STEP) - STEPS;
	let top: BotStats['topCreep'];
	for (const [name, sums] of history) {
		const creep = Game.creeps[name] ?? Game.powerCreeps[name];
		// Power creeps stay listed after death, but without a room.
		if (!creep?.room) {
			history.delete(name);
			continue;
		}

		let cpu = 0;
		for (const sum of sums) {
			if (sum?.step > expired) cpu += sum.cpu;
		}

		if (!top || cpu > top.cpu) top = {name, role: creep.memory.role, room: creep.room.name, cpu};
	}

	return top;
}
