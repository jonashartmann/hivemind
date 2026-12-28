// A room in the real engine loses all transporters and the energy in its extensions at RCL 2. Spawn and
// extensions have to be filled again, and no spawn wait may get long.
// Usage: node spawn-recovery.js   (build first: npm run build in the repo root)
const fs = require('fs');
const path = require('path');
const {ScreepsServer} = require('screeps-server-mockup');

const ROOM = 'W0N1';
const CPU_LIMIT = 100; // the average CPU depends on the machine and must not block recovery
const EXTENSIONS = 5;
const LOSS_TICK = 900;
const MAX_RECOVERY_TICKS = 1000;
const MAX_SPAWN_WAIT = 300;
const RECOVERED = 0.9; // the spawn keeps using energy, so exactly full may never be seen
process.chdir(__dirname);

const getFreePort = () => new Promise(resolve => {
	const srv = require('net').createServer();
	srv.listen(0, () => { const p = srv.address().port; srv.close(() => resolve(p)); });
});

(async () => {
	const code = fs.readFileSync(path.join(__dirname, '../../dist/main.js'), 'utf8');
	fs.rmSync(path.join(__dirname, 'server'), {recursive: true, force: true});
	const server = new ScreepsServer({port: await getFreePort()});
	const errors = [];
	let recoveryTicks = null;
	let maxSpawnWait = 0;
	let exitCode = 1;
	let failure;
	try {
		await server.world.stubWorld();
		const bot = await server.world.addBot({username: 'hivemind', room: ROOM, x: 21, y: 18, cpu: CPU_LIMIT, modules: {main: code}});
		bot.on('console', logs => {
			for (const line of logs) {
				if (process.env.VERBOSE) console.log('[bot]', String(line).slice(0, 200));
				if (/error|exception|\bat .+:\d+/i.test(String(line))) errors.push(String(line).slice(0, 300));
			}
		});

		const {db} = await server.world.load();
		const objects = db['rooms.objects'];
		await objects.update({room: ROOM, type: 'controller'}, {$set: {level: 2, downgradeTime: await server.world.gameTime + 40_000}});
		await server.start();

		const memory = async () => JSON.parse(await bot.memory);
		for (let i = 1; i < LOSS_TICK; i++) await server.tick();

		await bot.console(`Memory.layout = Game.rooms.${ROOM}.roomPlanner.getLocations('extension')`);
		await server.tick();
		const {layout, creeps} = await memory();

		let extensions = (await objects.find({room: ROOM, type: 'extension'})).length;
		for (const {x, y} of layout) {
			if (extensions >= EXTENSIONS) break;
			if (await objects.findOne({room: ROOM, type: 'extension', x, y})) continue;
			await objects.removeWhere({room: ROOM, type: 'constructionSite', x, y});
			await server.world.addRoomObject(ROOM, 'extension', x, y, {user: bot.id, notifyWhenAttacked: false, store: {energy: 0}, storeCapacityResource: {energy: 50}, hits: 1000, hitsMax: 1000});
			extensions++;
		}
		await objects.update({room: ROOM, type: 'extension'}, {$set: {store: {energy: 0}}});

		const isTransporter = name => creeps[name]?.role === 'transporter';
		for (const creep of await objects.find({type: 'creep', user: bot.id})) {
			if (isTransporter(creep.name)) await objects.removeWhere({_id: creep._id});
		}
		const spawn = await objects.findOne({room: ROOM, type: 'spawn'});
		if (isTransporter(spawn.spawning?.name)) await objects.update({_id: spawn._id}, {$set: {spawning: null}});

		for (let i = 1; i <= MAX_RECOVERY_TICKS && recoveryTicks === null; i++) {
			await server.tick();
			const room = (await memory()).stats.rooms[ROOM];
			if (room.energyCapacity !== 300 + (EXTENSIONS * 50)) throw new Error(`energy capacity is ${room.energyCapacity}`);
			maxSpawnWait = Math.max(maxSpawnWait, room.spawnWait);
			if (room.energyAvailable >= RECOVERED * room.energyCapacity) recoveryTicks = i;
		}
		if (recoveryTicks === null) throw new Error(`not recovered after ${MAX_RECOVERY_TICKS} ticks`);
		if (maxSpawnWait >= MAX_SPAWN_WAIT) throw new Error(`spawn waited ${maxSpawnWait} ticks`);

		// Engine errors land in the processor log, not the bot console.
		const procLog = path.join(__dirname, 'server/logs/engine_processor.log');
		if (fs.existsSync(procLog)) errors.push(...fs.readFileSync(procLog, 'utf8').split('\n').filter(line => line.startsWith('Error processing')));
	}
	catch (error) {
		failure = error.message;
	}

	failure ||= errors.length > 0 && `${errors.length} errors, first: ${errors[0]}`;
	// Must not start with {"ticks": tooling reads that line as the baseline result.
	console.log(JSON.stringify({scenario: 'spawn-recovery', passed: !failure, recoveryTicks, maxSpawnWait}));
	if (failure) console.error('FAIL', failure);
	else exitCode = 0;
	server.stop();
	process.exit(exitCode); // ponytail: mockup storage has no clean shutdown
})();
