/**
 * Logs a readable summary of Memory.stats every SUMMARY_INTERVAL ticks.
 */

import hivemind from 'hivemind';
import {getHomeRoom, takeWorkSamples} from 'utils/creep-progress';

declare global {
	interface Memory {
		// The totals at the last summary.
		statsSummary?: BotStats['totals'] & {time: number};
	}
}

const SUMMARY_INTERVAL = 1000;

const round = (value: number) => Number(value.toFixed(2));
const ratio = (value: number, by: number) => (by > 0 ? round(value / by) : 0);

/**
 * Call once per tick, after exportStats().
 */
export default function logStatsSummary() {
	const previous = Memory.statsSummary;
	if (previous && Game.time - previous.time < SUMMARY_INTERVAL) return;

	const {stats} = Memory;
	Memory.statsSummary = {time: Game.time, ...stats.totals};
	const work = takeWorkSamples();
	if (!previous) return;

	const log = hivemind.log('stats');
	const ticks = Game.time - previous.time;
	const cpu = stats.totals.cpu - previous.cpu;
	const harvested = stats.totals.energyHarvested - previous.energyHarvested;
	const delivered = stats.totals.energyDelivered - previous.energyDelivered;
	log.info(
		`Last ${ticks} ticks: CPU ${round(cpu / ticks)}, bucket ${String(stats.cpu.bucket)},`,
		`harvested ${round(harvested / ticks)}/tick, delivered ${round(delivered / ticks)}/tick,`,
		`energy per CPU ${ratio(harvested + delivered, cpu)}`,
	);

	const roles = Object.entries(stats.creeps).map(([role, count]) => `${role} ${round(stats.creepCpu[role] ?? 0)} (${String(count)})`);
	log.info('CPU (creeps) per role:', roles.join(', ') || 'none');

	const rooms = Object.entries(stats.rooms).map(([name, room]) => `${name} ${round(room.cpu ?? 0)}`);
	log.info('CPU per room:', rooms.join(', ') || 'none');

	const remotes = Object.entries(stats.remotes).map(([name, remote]) =>
		`${name} CPU ${round(remote.cpu)}, energy ${round(remote.energy)}, per CPU ${ratio(remote.energy, remote.cpu)}, age ${String(remote.age)}`);
	log.info('Remotes:', remotes.join('; ') || 'none');

	// Samples live in the heap, so a global reset shortens the time they cover.
	const workTicks = Game.time - work.since;
	const covered = workTicks < ticks ? ` (last ${workTicks} ticks)` : '';
	for (const [home, samples] of Object.entries(work.rooms)) {
		const shares = Object.entries(samples).map(([role, {all, idle}]) => {
			const count = Object.values(Game.creeps).filter(creep => creep.memory.role === role && getHomeRoom(creep) === home).length;
			return `${role} ${Math.round(100 * (all - idle) / all)}% of ${count}`;
		});
		log.info(`Time with work, ${home}${covered}:`, shares.join(', '));
	}
}
