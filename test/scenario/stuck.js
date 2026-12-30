// Creeps whose target is walled in have to do something else. The only tile next to each target is held by a
// creep of ours that cannot move, so only the rescue after 50 ticks without progress frees them.
// - empty: a remote builder sent to harvest a walled-in source in a neutral room
// - full: a transporter with an order to fill a walled-in extension in the bot's room
// Both have a second target they can reach. Limits are in ticks, so the result does not depend on the machine.
// Usage: node stuck.js   (build first: npm run build in the repo root)
const fs = require('fs');
const path = require('path');
const {ScreepsServer} = require('screeps-server-mockup');

const HOME = 'W0N1';
const NEUTRAL = 'W0N2';
const MIN_STILL = 40;
const LIMIT = 100; // ticks from the first one standing still to the store changing at the other target
const MAX_TICKS = LIMIT + 20;
process.chdir(__dirname);

const getFreePort = () => new Promise(resolve => {
	const srv = require('net').createServer();
	srv.listen(0, () => { const p = srv.address().port; srv.close(() => resolve(p)); });
});

// Walls around the target, except for the tile west of it.
const pocket = (terrain, {x, y}) => {
	for (let dx = -1; dx <= 1; dx++) {
		for (let dy = -1; dy <= 1; dy++) terrain.set(x + dx, y + dy, (dy === 0 && dx === -1) ? 'plain' : 'wall');
	}
};

(async () => {
	const code = fs.readFileSync(path.join(__dirname, '../../dist/main.js'), 'utf8');
	fs.rmSync(path.join(__dirname, 'server'), {recursive: true, force: true});
	const server = new ScreepsServer({port: await getFreePort()});
	const errors = [];
	let exitCode = 1;
	try {
		await server.world.stubWorld();
		const {db, env} = await server.world.load();
		const objects = db['rooms.objects'];

		const walledExtension = {x: 27, y: 18};
		const walledSource = {x: 30, y: 25};
		const openSource = {x: 22, y: 25};
		for (const [room, walled] of [[HOME, walledExtension], [NEUTRAL, walledSource]]) {
			const terrain = await server.world.getTerrain(room);
			for (let x = 15; x <= 35; x++) for (let y = 12; y <= 30; y++) terrain.set(x, y, 'plain');
			pocket(terrain, walled);
			if (room === NEUTRAL) terrain.set(openSource.x, openSource.y, 'wall');
			await server.world.setTerrain(room, terrain);
		}

		await objects.removeWhere({room: NEUTRAL});
		await db.rooms.update({_id: NEUTRAL}, {$set: {active: true}});

		const bot = await server.world.addBot({username: 'hivemind', room: HOME, x: 21, y: 18, cpu: 100, modules: {main: code}});
		bot.on('console', logs => {
			for (const line of logs) {
				if (process.env.VERBOSE) console.log('[bot]', String(line).slice(0, 200));
				if (/error|exception|\bat .+:\d+/i.test(String(line))) errors.push(String(line).slice(0, 300));
			}
		});
		await objects.update({room: HOME, type: 'controller'}, {$set: {level: 2, downgradeTime: await server.world.gameTime + 40_000}});
		// Stays below full for the whole run, and too empty to spawn anything.
		await objects.update({room: HOME, type: 'spawn'}, {$set: {store: {energy: 0}}});

		const extension = await server.world.addRoomObject(HOME, 'extension', walledExtension.x, walledExtension.y, {user: bot.id, notifyWhenAttacked: false, store: {energy: 0}, storeCapacityResource: {energy: 50}, hits: 1000, hitsMax: 1000});
		const source = {energy: 1500, energyCapacity: 1500, ticksToRegeneration: 300};
		const {_id: walledSourceId} = await server.world.addRoomObject(NEUTRAL, 'source', walledSource.x, walledSource.y, source);
		await server.world.addRoomObject(NEUTRAL, 'source', openSource.x, openSource.y, source);

		const addCreep = (room, {x, y}, name, parts, energy = 0) => server.world.addRoomObject(room, 'creep', x, y, {user: bot.id, name, body: parts.map(type => ({type, hits: 100})), store: {energy}, storeCapacity: parts.filter(type => type === 'carry').length * 50, hits: 100 * parts.length, hitsMax: 100 * parts.length, spawning: false, fatigue: 0, ageTime: 10_000, notifyWhenAttacked: false});
		const beside = (target, distance) => ({x: target.x - distance, y: target.y});
		await addCreep(HOME, beside(walledExtension, 2), 'full', ['carry', 'move'], 50);
		await addCreep(NEUTRAL, beside(walledSource, 2), 'empty', ['work', 'carry', 'move', 'move']);
		// Without move parts they cannot be pushed away or swapped with.
		const blockers = [['blockerHome', HOME, beside(walledExtension, 1)], ['blockerNeutral', NEUTRAL, beside(walledSource, 1)]];
		for (const [name, room, pos] of blockers) await addCreep(room, pos, name, ['tough']);

		const order = {type: 'spawn', target: String(extension._id), resourceType: 'energy', amount: 50, priority: 4, weight: 0};
		// A creep without a role would become a brawler or scout.
		await env.set(env.keys.MEMORY + bot.id, JSON.stringify({creeps: {
			full: {role: 'transporter', singleRoom: HOME, delivering: true, order},
			empty: {role: 'builder.remote', singleRoom: NEUTRAL, resourceTarget: String(walledSourceId)},
			blockerHome: {role: 'stuckBlocker'},
			blockerNeutral: {role: 'stuckBlocker'},
		}}));
		await server.start();

		const spawn = await objects.findOne({room: HOME, type: 'spawn'});
		const creeps = {
			full: {
				hasJob: memory => memory.order?.target === String(extension._id),
				other: spawn,
				changed: (before, now) => now < before,
			},
			empty: {
				hasJob: memory => memory.resourceTarget === String(walledSourceId),
				other: openSource,
				changed: (before, now) => now > before,
			},
		};
		const results = {full: {stillTicks: 0, doneTicks: null}, empty: {stillTicks: 0, doneTicks: null}};
		const last = {};

		for (let tick = 1; tick <= MAX_TICKS && Object.values(results).some(result => result.doneTicks === null); tick++) {
			await server.tick();
			const memory = JSON.parse(await bot.memory).creeps;
			for (const [name, {hasJob, other, changed}] of Object.entries(creeps)) {
				const creep = await objects.findOne({type: 'creep', name});
				const state = {x: creep.x, y: creep.y, energy: creep.store.energy || 0, hasJob: hasJob(memory[name])};
				const result = results[name];
				const before = last[name];
				last[name] = state;
				if (!before || result.doneTicks !== null) continue;

				const still = state.x === before.x && state.y === before.y && state.hasJob;
				if (still && !result.since) result.since = tick;
				// Only the first stretch of standing still counts.
				if (still && tick === result.since + result.stillTicks) result.stillTicks++;

				const atOther = Math.max(Math.abs(state.x - other.x), Math.abs(state.y - other.y)) <= 1;
				if (result.since && atOther && changed(before.energy, state.energy)) result.doneTicks = tick - result.since;
			}
		}

		const moved = [];
		for (const [name, , {x, y}] of blockers) {
			const creep = await objects.findOne({type: 'creep', name});
			if (creep?.x !== x || creep?.y !== y) moved.push(name);
		}

		for (const result of Object.values(results)) delete result.since;
		// Must not start with {"ticks": tooling reads that line as the baseline result.
		console.log(JSON.stringify({scenario: 'stuck', ...results, errors: errors.length}));

		const fails = [];
		if (errors.length > 0) fails.push(`${errors.length} errors, first: ${errors[0]}`);
		for (const [name, {stillTicks, doneTicks}] of Object.entries(results)) {
			if (stillTicks < MIN_STILL) fails.push(`${name} stood still with its job for only ${stillTicks} ticks, at least ${MIN_STILL} expected`);
			if (doneTicks === null) fails.push(`${name} did nothing else`);
			else if (doneTicks > LIMIT) fails.push(`${name} took ${doneTicks} ticks to do something else, limit ${LIMIT}`);
		}

		if (moved.length > 0) fails.push(`blockers left their tiles: ${moved.join(', ')}`);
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
