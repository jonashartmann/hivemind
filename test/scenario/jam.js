// A new room whose spawn is next to a source, which leaves two harvest tiles. At RCL 2 with a full spawn,
// open extension sites and energy piling up at the source, no empty builder or transporter may stand still
// for more than 50 ticks while over 500 energy lies in the room.
// Usage: node jam.js   (build first: npm run build in the repo root)
const fs = require('fs');
const path = require('path');
const {ScreepsServer} = require('screeps-server-mockup');

const TICKS = Number(process.env.TICKS || 1500);
const ROOM = 'W0N1';
const MAX_STILL = 50;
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
	let exitCode = 1;
	try {
		await server.world.stubWorld();
		const {db} = await server.world.load();
		const objects = db['rooms.objects'];
		const source = (await server.world.roomObjects(ROOM)).find(o => o.type === 'source');

		// Offsets from the source. Spawn east of it, harvest tiles north and north-east. The pile on the
		// north tile can only be picked up from the two harvest tiles.
		const terrain = await server.world.getTerrain(ROOM);
		const open = ['1,0', '0,-1', '1,-1', '2,-2', '2,-1', '2,0', '2,1'];
		const walls = ['-1,-1', '-1,0', '-1,1', '0,1', '1,1', '-1,-2', '0,-2', '1,-2'];
		for (const [list, value] of [[open, 'plain'], [walls, 'wall']]) {
			for (const offset of list) {
				const [x, y] = offset.split(',').map(Number);
				terrain.set(source.x + x, source.y + y, value);
			}
		}
		await server.world.setTerrain(ROOM, terrain);

		const bot = await server.world.addBot({username: 'hivemind', room: ROOM, x: source.x + 1, y: source.y, cpu: 100, modules: {main: code}});
		bot.on('console', logs => {
			for (const line of logs) {
				if (process.env.VERBOSE) console.log('[bot]', String(line).slice(0, 200));
				if (/error|exception|\bat .+:\d+/i.test(String(line))) errors.push(String(line).slice(0, 300));
			}
		});
		await objects.update({room: ROOM, type: 'controller'}, {$set: {level: 2, downgradeTime: await server.world.gameTime + 40_000}});
		for (const [x, energy] of [[0, 1400], [1, 1100]]) {
			await server.world.addRoomObject(ROOM, 'energy', source.x + x, source.y - 1, {energy, resourceType: 'energy'});
		}
		// Holds the second harvest tile from the start, so creeps never get at the north pile.
		const body = ['work', 'work', 'carry', 'move'].map(type => ({type, hits: 100}));
		await server.world.addRoomObject(ROOM, 'creep', source.x + 1, source.y - 1, {user: bot.id, name: 'extra', body, store: {energy: 0}, storeCapacity: 50, hits: 400, hitsMax: 400, spawning: false, fatigue: 0, ageTime: 10_000, notifyWhenAttacked: false});
		await bot.console(`_.set(Memory, 'creeps.extra', {role: 'harvester', singleRoom: '${ROOM}', fixedSource: '${source._id}'})`);
		await server.start();

		const still = {};
		let worst = {ticks: 0};
		for (let i = 0; i < TICKS; i++) {
			await objects.update({room: ROOM, type: 'spawn'}, {$set: {store: {energy: 300}}});
			await server.tick();
			const roomObjects = await server.world.roomObjects(ROOM);
			const dropped = roomObjects.filter(o => o.type === 'energy').reduce((total, o) => total + o.energy, 0);
			const {creeps} = JSON.parse(await bot.memory);
			for (const creep of roomObjects.filter(o => o.type === 'creep')) {
				const role = creeps?.[creep.name]?.role;
				if (!['builder', 'transporter'].includes(role)) continue;

				const position = `${creep.x},${creep.y}`;
				const last = still[creep.name];
				const stuck = dropped > 500 && !creep.spawning && !creep.store.energy && last?.position === position;
				still[creep.name] = {position, ticks: stuck ? last.ticks + 1 : 0};
				if (still[creep.name].ticks > worst.ticks) worst = {ticks: still[creep.name].ticks, name: creep.name, position, tick: i};
			}
		}

		const roomObjects = await server.world.roomObjects(ROOM);
		const creeps = roomObjects.filter(o => o.type === 'creep').length;
		const extensions = roomObjects.filter(o => o.type === 'extension').length;
		console.log(JSON.stringify({ticks: TICKS, creeps, extensions, watched: Object.keys(still).length, longestStill: worst, errors: errors.length}));

		const fails = [];
		if (errors.length > 0) fails.push(`${errors.length} errors, first: ${errors[0]}`);
		if (Object.keys(still).length === 0) fails.push('no builder or transporter seen');
		if (worst.ticks > MAX_STILL) fails.push(`${worst.name} stood still and empty for ${worst.ticks} ticks at ${worst.position}`);
		for (const f of fails) console.error('FAIL', f);
		exitCode = fails.length > 0 ? 1 : 0;
	}
	catch (error) {
		console.error(error);
	}
	finally {
		server.stop();
		process.exit(exitCode);
	}
})();
