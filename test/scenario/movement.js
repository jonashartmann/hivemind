// Basic creep movement in the real engine. Every role depends on it, so this runs on every code change.
// - walker: finds the way around a long wall
// - pusher: gets past a resting creep of ours that blocks a tunnel
// - traveller: reaches the next room
// - trapped: wants to go to a walled-in target. It may not search for a path all the time, and has to
//   move on normally once it gets a target it can reach.
// - brawler: the bot's own defender, sent to a source in a room that walls split in two and whose center
//   is blocked. It has to damage the hostile creep next to the source.
// - visitor: travels to the center of the split room. No tile within range 15 of it is free, and it has to get
//   there without a single failed path search.
// Limits are in ticks and path searches, so the result does not depend on how busy the machine is.
// Usage: node movement.js   (build first: npm run build in the repo root)
const fs = require('fs');
const path = require('path');
const {ScreepsServer} = require('screeps-server-mockup');

const HOME = 'W0N1'; // the bot's room, it leaves the test room alone
const ROOM = 'W0N2';
const NEXT_ROOM = 'W1N2';
const SPLIT_ROOM = 'W2N2';
const SOURCE = {x: 10, y: 44}; // in the southern half of the split room
const BRAWLER_LIMIT = 90;
const TRAPPED_TICKS = 100;
const MAX_FAILED_SEARCHES = 8;
const LIMITS = {walker: 90, pusher: 40, traveller: 100, visitor: 60, trapped: TRAPPED_TICKS + 30};
const MAX_TICKS = Math.max(...Object.values(LIMITS), BRAWLER_LIMIT) + 1;
process.chdir(__dirname);

const getFreePort = () => new Promise(resolve => {
	const srv = require('net').createServer();
	srv.listen(0, () => { const p = srv.address().port; srv.close(() => resolve(p)); });
});

// Runs inside the game. The creeps' role is unknown to the bot, so only this code moves them. It is hooked in before the
// bot runs its creeps, so the bot's traffic manager still resolves jams at the end of the tick.
const drive = `(() => {
	const {walker, pusher, blocker, traveller, trapped, visitor} = Game.creeps;
	if (!walker || !pusher || !blocker || !traveller || !trapped || !visitor) return;
	const result = Memory.movement = Memory.movement || {start: Game.time, done: {}, failedSearches: 0, visitorFailedSearches: 0};
	const ticks = Game.time - result.start;
	const at = (x, y, room = '${ROOM}') => new RoomPosition(x, y, room);
	const arrive = (creep, target) => {
		if (creep.pos.isEqualTo(target)) result.done[creep.name] = result.done[creep.name] || ticks;
		else creep.goTo(target);
	};

	arrive(walker, at(15, 5));
	arrive(pusher, at(35, 40));
	blocker.whenInRange(1, at(25, 40), () => {});
	if (!traveller.interRoomTravel(at(25, 25, '${NEXT_ROOM}')) && traveller.pos.roomName === '${NEXT_ROOM}') {
		result.done.traveller = result.done.traveller || ticks;
	}

	if (!result.done.visitor) {
		if (!visitor.interRoomTravel(at(25, 25, '${SPLIT_ROOM}')) && visitor.pos.roomName === '${SPLIT_ROOM}') {
			result.done.visitor = ticks;
		}
		const search = visitor.heapMemory._lastSearch;
		if (search && search.time === Game.time && search.incomplete) result.visitorFailedSearches++;
	}

	if (ticks < ${TRAPPED_TICKS}) {
		trapped.goTo(at(40, 10));
		const search = trapped.heapMemory._lastSearch;
		if (search && search.time === Game.time && search.incomplete) result.failedSearches++;
	}
	else arrive(trapped, at(30, 20));
})()`;

const main = `const bot = require('bot');
const {settings} = hivemind;
const get = settings.get.bind(settings);
settings.get = name => name === 'onTick' ? () => ${drive} : get(name);
module.exports.loop = bot.loop;`;

const fill = (terrain, x1, y1, x2, y2, value) => {
	for (let x = x1; x <= x2; x++) for (let y = y1; y <= y2; y++) terrain.set(x, y, value);
};

const buildRoom = terrain => {
	fill(terrain, 1, 1, 48, 48, 'plain');
	fill(terrain, 0, 20, 0, 30, 'plain'); // the exit to the next room
	fill(terrain, 10, 0, 10, 30, 'wall'); // the walker's wall
	fill(terrain, 38, 8, 42, 12, 'wall'); // the box around the trapped creep's target
	fill(terrain, 40, 10, 40, 10, 'plain');
	// The tunnel is the only way into the south-east corner.
	fill(terrain, 23, 35, 27, 49, 'wall');
	fill(terrain, 23, 35, 49, 35, 'wall');
	fill(terrain, 23, 49, 49, 49, 'wall');
	fill(terrain, 49, 35, 49, 49, 'wall');
	fill(terrain, 23, 40, 27, 40, 'plain');
};

const buildNextRoom = terrain => {
	fill(terrain, 1, 1, 48, 48, 'plain');
	fill(terrain, 49, 20, 49, 30, 'plain');
	fill(terrain, 0, 42, 0, 47, 'plain'); // the exit to the split room
};

const buildSplitRoom = terrain => {
	fill(terrain, 0, 0, 49, 49, 'wall');
	fill(terrain, 1, 1, 48, 48, 'plain');
	fill(terrain, 1, 10, 48, 40, 'wall'); // splits the room, nothing within range 15 of its center is free
	fill(terrain, 49, 42, 49, 47, 'plain'); // only the southern half has an exit
	terrain.set(SOURCE.x, SOURCE.y, 'wall');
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
		for (const [room, build] of [[ROOM, buildRoom], [NEXT_ROOM, buildNextRoom], [SPLIT_ROOM, buildSplitRoom]]) {
			const terrain = await server.world.getTerrain(room);
			build(terrain);
			await server.world.setTerrain(room, terrain);
		}
		await db['rooms.objects'].removeWhere({room: ROOM});
		await db.rooms.update({_id: ROOM}, {$set: {active: true}});
		await db['rooms.objects'].removeWhere({room: SPLIT_ROOM});
		await db.rooms.update({_id: SPLIT_ROOM}, {$set: {active: true}});

		const bot = await server.world.addBot({username: 'hivemind', room: HOME, x: 21, y: 18, cpu: 100, modules: {main, bot: code}});
		bot.on('console', logs => {
			for (const line of logs) {
				if (process.env.VERBOSE) console.log('[bot]', String(line).slice(0, 200));
				if (/error|exception|\bat .+:\d+/i.test(String(line))) errors.push(String(line).slice(0, 300));
			}
		});
		const starts = {walker: [5, 5], pusher: [20, 40], blocker: [25, 40], traveller: [5, 25], trapped: [30, 10]};
		const addCreep = (room, x, y, user, name, parts) => server.world.addRoomObject(room, 'creep', x, y, {user, name, body: parts.map(type => ({type, hits: 100})), store: {}, storeCapacity: 0, hits: 100 * parts.length, hitsMax: 100 * parts.length, spawning: false, fatigue: 0, ageTime: 10_000, notifyWhenAttacked: false});
		for (const [name, [x, y]] of Object.entries(starts)) {
			await addCreep(ROOM, x, y, bot.id, name, ['move']);
		}

		await addCreep(NEXT_ROOM, 25, 44, bot.id, 'visitor', ['move']);
		await server.world.addRoomObject(SPLIT_ROOM, 'source', SOURCE.x, SOURCE.y, {energy: 1500, energyCapacity: 1500, ticksToRegeneration: 300});
		await addCreep(NEXT_ROOM, 25, 10, bot.id, 'brawler', ['move', 'attack']);
		// An invader without move parts stays where it is.
		await addCreep(SPLIT_ROOM, SOURCE.x + 1, SOURCE.y, '2', 'invader', ['tough', 'tough', 'tough', 'tough', 'tough']);
		const brawler = {role: 'brawler', target: `${SPLIT_ROOM}@${SOURCE.x}x${SOURCE.y}`, operation: 'mine:' + SPLIT_ROOM};
		// A creep without a role would become a brawler or scout.
		await env.set(env.keys.MEMORY + bot.id, JSON.stringify({creeps: {...Object.fromEntries([...Object.keys(starts), 'visitor'].map(name => [name, {role: 'movementTest'}])), brawler}}));
		await server.start();

		let result;
		let brawlerTicks;
		for (let i = 1; i <= MAX_TICKS + 5; i++) {
			await server.tick();
			result = JSON.parse(await bot.memory).movement;
			const invader = await db['rooms.objects'].findOne({room: SPLIT_ROOM, type: 'creep', user: '2'});
			if (!brawlerTicks && invader?.hits < invader?.hitsMax) brawlerTicks = i;
			if (brawlerTicks && Object.keys(result?.done || {}).length === Object.keys(LIMITS).length) break;
		}

		const {done = {}, failedSearches, visitorFailedSearches} = result || {};
		if (brawlerTicks) done.brawler = brawlerTicks;
		// Must not start with {"ticks": tooling reads that line as the baseline result.
		console.log(JSON.stringify({scenario: 'movement', arrived: done, failedSearches, visitorFailedSearches, errors: errors.length}));

		const fails = [];
		if (errors.length > 0) fails.push(`${errors.length} errors, first: ${errors[0]}`);
		for (const [name, limit] of Object.entries({...LIMITS, brawler: BRAWLER_LIMIT})) {
			if (!done[name]) fails.push(`${name} did not arrive`);
			else if (done[name] > limit) fails.push(`${name} took ${done[name]} ticks, limit ${limit}`);
		}
		if (!(failedSearches > 0)) fails.push('trapped never searched for a path');
		if (failedSearches > MAX_FAILED_SEARCHES) fails.push(`trapped searched ${failedSearches} times in ${TRAPPED_TICKS} ticks, limit ${MAX_FAILED_SEARCHES}`);
		if (visitorFailedSearches !== 0) fails.push(`visitor had ${visitorFailedSearches} failed path searches`);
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
