// Rung 3: run the built bot (dist/main.js) in a real Screeps engine for N ticks and assert basic health.
// Usage: TICKS=1500 node run.js   (build first: npm run build in the repo root)
const fs = require('fs');
const path = require('path');
const {ScreepsServer} = require('screeps-server-mockup');

const TICKS = Number(process.env.TICKS || 1500);
const CPU_LIMIT = 20; // shard3 cap
const ROOM = 'W0N1';
process.chdir(__dirname); // mockup keeps its db and logs in ./server

// ponytail: pick a free port so parallel workers don't collide on 21025
const getFreePort = () => new Promise(resolve => {
	const srv = require('net').createServer();
	srv.listen(0, () => { const p = srv.address().port; srv.close(() => resolve(p)); });
});

(async () => {
	const code = fs.readFileSync(path.join(__dirname, '../../dist/main.js'), 'utf8');
	fs.rmSync(path.join(__dirname, 'server'), {recursive: true, force: true}); // fresh logs and db each run
	const server = new ScreepsServer({port: await getFreePort()});
	const errors = [];
	const cpu = [];
	let maxSpawnWait = 0;
	let exitCode = 1;
	try {
		await server.world.stubWorld();
		const bot = await server.world.addBot({username: 'hivemind', room: ROOM, x: 21, y: 18, cpu: CPU_LIMIT, modules: {main: code}}); // 21,18 is open; the README's 15,15 is walled in
		bot.on('console', logs => {
			for (const line of logs) {
				if (process.env.VERBOSE) console.log('[bot]', String(line).slice(0, 200));
				if (/error|exception|\bat .+:\d+/i.test(String(line))) errors.push(String(line).slice(0, 300));
			}
		});
		await server.start();
		let topCreep = {cpu: 0}; // highest CPU one creep used over 100 ticks; report only, times vary between runs
		let stuckTicksMax = 0;
		for (let i = 0; i < TICKS; i++) {
			await server.tick();
			cpu.push(await bot.lastUsedCpu);
			if (i % 10 === 9) {
				const {stats} = JSON.parse(await bot.memory);
				maxSpawnWait = Math.max(maxSpawnWait, stats?.rooms?.[ROOM]?.spawnWait || 0);
				if ((i + 1) % 50 === 0) {
					if (stats?.topCreep?.cpu > topCreep.cpu) topCreep = stats.topCreep;
					stuckTicksMax = Math.max(stuckTicksMax, ...Object.values(stats?.stuckCreeps ?? {}).map(room => room.stuckTicksMax));
				}
			}
		}

		const objects = await server.world.roomObjects(ROOM);
		const controller = objects.find(o => o.type === 'controller');
		const creeps = objects.filter(o => o.type === 'creep').length;
		const avgCpu = cpu.reduce((a, b) => a + (b || 0), 0) / cpu.length;
		const bucket = await bot.cpuAvailable;
		// Engine errors land in the processor log, not the bot console (e.g. version mismatches drop all intents).
		const procLog = path.join(__dirname, 'server/logs/engine_processor.log');
		const engineErrors = fs.existsSync(procLog) ? fs.readFileSync(procLog, 'utf8').split('\n').filter(l => l.startsWith('Error processing')) : [];
		const {stats} = JSON.parse(await bot.memory);
		const energyIncome = (stats?.totals?.energyHarvested ?? 0) + (stats?.totals?.energyDelivered ?? 0);
		const energyPerCpu = Number((energyIncome / (stats?.totals?.cpu || 1)).toFixed(2));
		const result = {ticks: TICKS, rcl: controller.level, progress: controller.progress, creeps, avgCpu: Number(avgCpu.toFixed(2)), maxCpu: Math.max(...cpu.map(c => c || 0)), bucket, errors: errors.length, engineErrors: engineErrors.length, maxCreepCpu100: Number(topCreep.cpu.toFixed(2)), maxCreepCpuRole: topCreep.role, maxSpawnWait, stuckTicksMax, energyIncome, energyPerCpu};
		console.log(JSON.stringify(result));
		// Gate line for CI tooling: a PR fails if it is worse than master by more than this.
		// avgCpu is report only: it is wall time, and the same code takes twice as long when the machine is busy.
		console.log(JSON.stringify({gate: {metrics: {creeps, rcl: result.rcl}, higherIsBetter: ['creeps', 'rcl'], tolerance: {creeps: 2, rcl: 0}}}));
		if (process.env.VERBOSE) console.log('[stats]', JSON.stringify(stats));

		const fails = [];
		if (errors.length > 0) fails.push(`${errors.length} errors, first: ${errors[0]}`);
		if (engineErrors.length > 0) fails.push(`${engineErrors.length} engine errors, first: ${engineErrors[0].slice(0, 300)}`);
		if (bucket < 1000) fails.push(`CPU bucket drained to ${bucket}`);
		if (creeps === 0) fails.push('no creeps alive');
		if (stats?.time !== await server.world.gameTime - 1 || !stats.rooms?.[ROOM]) fails.push(`Memory.stats missing or stale: ${JSON.stringify(stats)?.slice(0, 200)}`);
		if (TICKS >= 1500 && controller.level < 2) fails.push(`RCL ${controller.level} < 2 after ${TICKS} ticks`);
		for (const f of fails) console.error('FAIL', f);
		exitCode = fails.length > 0 ? 1 : 0;
	}
	catch (error) {
		console.error(error);
	}
	finally {
		server.stop();
		process.exit(exitCode); // ponytail: mockup storage has no clean shutdown
	}
})();
