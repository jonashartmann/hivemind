// A whole raid in the real engine. We have an RCL 5 room, the neighbour is a second bot that does nothing.
// Default: the neighbour is weak and has no towers. With raiding off nothing happens, a dry run only
// plans, and the real raid destroys the neighbour's spawn.
// `towers`: the neighbour has a loaded tower. No squad may be created.
// `safe-mode`: the neighbour activates safe mode once our squad arrives. The squad has to come home.
// Usage: node raid.js [towers|safe-mode]   (build first: npm run build in the repo root)
const fs = require('fs');
const path = require('path');
const {ScreepsServer} = require('screeps-server-mockup');

const CASE = process.argv[2] || 'default';
const ROOM = 'W0N1';
const TARGET = 'W1N1';
const CPU_LIMIT = 100; // the average CPU depends on the machine and must not block raids
const STORED_ENERGY = 200_000;
const EXTENSIONS = 30;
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
	const ticks = {};
	let exitCode = 1;
	let failure;
	try {
		await server.world.stubWorld();
		const bot = await server.world.addBot({username: 'hivemind', room: ROOM, x: 21, y: 18, cpu: CPU_LIMIT, modules: {main: code}});
		const neighbour = await server.world.addBot({username: 'neighbour', room: TARGET, x: 25, y: 25, modules: {main: 'module.exports.loop = () => {};'}});
		bot.on('console', logs => {
			for (const line of logs) {
				if (process.env.VERBOSE) console.log('[bot]', String(line).slice(0, 200));
				if (/error|exception|\bat .+:\d+/i.test(String(line))) errors.push(String(line).slice(0, 300));
			}
		});

		const {db} = await server.world.load();
		const objects = db['rooms.objects'];
		const start = await server.world.gameTime;
		const downgradeTime = start + 40_000;
		// Start safe modes are removed before the first scan, intel is only refreshed every 500 ticks.
		await objects.update({room: ROOM, type: 'controller'}, {$set: {level: 5, safeMode: null, downgradeTime}});
		await objects.update({room: TARGET, type: 'controller'}, {$set: {level: CASE === 'towers' ? 3 : 2, safeMode: null, safeModeAvailable: 0, downgradeTime}});
		if (CASE === 'towers') {
			await server.world.addRoomObject(TARGET, 'tower', 27, 25, {user: neighbour.id, store: {energy: 1000}, storeCapacityResource: {energy: 1000}, hits: 3000, hitsMax: 3000, notifyWhenAttacked: false});
		}

		await server.start();

		const tick = async () => {
			// Saves the ticks our haulers would need.
			await objects.update({room: ROOM, type: 'spawn'}, {$set: {store: {energy: 300}}});
			await objects.update({room: ROOM, type: 'extension'}, {$set: {store: {energy: 50}}});
			await server.tick();
		};
		const memory = async () => JSON.parse(await bot.memory);
		// Runs ticks until `check` returns something, at most `limit`.
		const until = async (phase, limit, check) => {
			for (let i = 1; i <= limit; i++) {
				await tick();
				const result = await check(await memory());
				if (!result) continue;
				ticks[phase] = i;
				if (process.env.VERBOSE) console.log('[phase]', phase, i);
				return result;
			}
			const {strategy, squads} = await memory();
			throw new Error(`${phase}: not done after ${limit} ticks, plan: ${strategy?.raidPlan}, raid: ${JSON.stringify(strategy?.raid)}, squad: ${JSON.stringify(squads?.raid)}`);
		};
		const assert = (condition, message) => {
			if (!condition) throw new Error(message);
		};
		const assertNoRaid = ({strategy, squads}, keys) => {
			const found = keys.filter(key => strategy?.[key] !== undefined);
			assert(found.length === 0 && !squads?.raid, `unexpected ${squads?.raid ? 'raid squad' : found.join(', ')}`);
		};
		// Waits until the raid process ran twice more.
		const twoRaidRuns = async phase => {
			const runs = new Set();
			const lastRun = state => state.hivemind.process['strategy.raid']?.lastRun || 0;
			const first = lastRun(await memory());
			await until(phase, 500, state => {
				if (lastRun(state) > first) runs.add(lastRun(state));
				return runs.size >= 2;
			});
		};
		const setSetting = (name, value) => bot.console(`hivemind.settings.set('${name}', ${value})`);

		// Wait for the room plan, then add the storage and extensions where the planner wants them.
		await bot.console('_.set(Memory, "history.cpu_total.1000", {currentValues: [10], previousValues: []})');
		const [storage, extensions] = await until('layout', 500, async state => {
			await bot.console(`Memory.layout = Game.rooms.${ROOM}.roomPlanner?.isPlanningFinished() && ['storage', 'extension'].map(type => Game.rooms.${ROOM}.roomPlanner.getLocations(type))`);
			return state.layout?.[1]?.length >= EXTENSIONS && state.layout;
		});
		const addStructure = async (type, {x, y}, attributes) => {
			await objects.removeWhere({room: ROOM, type: 'constructionSite', x, y});
			await server.world.addRoomObject(ROOM, type, x, y, {user: bot.id, notifyWhenAttacked: false, ...attributes});
		};
		await addStructure('storage', storage[0], {store: {energy: STORED_ENERGY}, storeCapacity: 1_000_000, hits: 10_000, hitsMax: 10_000});
		for (const position of extensions.slice(0, EXTENSIONS)) {
			await addStructure('extension', position, {store: {energy: 50}, storeCapacityResource: {energy: 50}, hits: 1000, hitsMax: 1000});
		}

		const scouted = async () => {
			await bot.console(`Memory.scouted = getRoomIntel('${TARGET}').isOwned()`);
			return (await memory()).scouted;
		};

		if (CASE === 'default') {
			await until('scout', 2000, scouted);
			await twoRaidRuns('off');
			assertNoRaid(await memory(), ['raidTargets', 'raidPlan', 'raid']);

			await setSetting('allowRaiding', true);
			await until('dryRun', 1000, ({strategy}) => strategy.raidPlan?.startsWith(TARGET + ' '));
			await twoRaidRuns('dryRunStays');
			assertNoRaid(await memory(), ['raid']);
			await setSetting('raidDryRun', false);
		}
		else {
			await setSetting('allowRaiding', true);
			await setSetting('raidDryRun', false);
		}

		if (CASE === 'towers') {
			await until('plan', 2000, state => {
				assertNoRaid(state, ['raid']);
				return state.strategy.raidPlan?.includes(TARGET + ': more tower damage than healing');
			});
			await twoRaidRuns('stays');
			assertNoRaid(await memory(), ['raid']);
		}
		else {
			const squadCreeps = async ({creeps}) => (await objects.find({type: 'creep', user: bot.id}))
				.filter(creep => creeps?.[creep.name]?.squadName === 'raid');

			await until('gather', 2000, ({strategy}) => strategy.raid?.phase === 'gather');
			const launched = await until('launch', 1000, async state => {
				assert(state.strategy.raid, 'raid ended while gathering');
				return state.strategy.raid.phase === 'raid' && squadCreeps(state);
			});
			assert(launched.length === 3, `launched with ${launched.length} creeps`);

			if (CASE === 'default') {
				await until('destroy', 1000, async () => !await objects.findOne({room: TARGET, type: 'spawn'}));
			}
			else {
				await until('arrive', 600, async state => (await squadCreeps(state)).some(creep => creep.room === TARGET));
				await objects.update({room: TARGET, type: 'controller'}, {$set: {safeMode: await server.world.gameTime + 20_000}});
				await until('retreat', 100, ({strategy}) => strategy.raid?.phase === 'retreat');
				const {reason} = (await memory()).strategy.raid;
				assert(reason === 'safe mode in target room', `retreat reason: ${reason}`);
				await until('home', 600, ({strategy}) => !strategy.raid);

				await tick(); // a creep on the border would be in the other room now
				const state = await memory();
				const survivors = (await objects.find({type: 'creep', user: bot.id}))
					.filter(creep => launched.some(other => other.name === creep.name));
				assert(survivors.length > 0, 'no raid creep survived');
				const away = survivors.filter(creep => creep.room !== ROOM);
				assert(away.length === 0, `not home: ${away.map(creep => `${creep.name} in ${creep.room}`).join(', ')}`);
				assert(state.strategy.raidCooldowns?.[TARGET] > await server.world.gameTime, 'target is not on cooldown');
			}
		}

		// Engine errors land in the processor log, not the bot console.
		const procLog = path.join(__dirname, 'server/logs/engine_processor.log');
		if (fs.existsSync(procLog)) errors.push(...fs.readFileSync(procLog, 'utf8').split('\n').filter(line => line.startsWith('Error processing')));
	}
	catch (error) {
		failure = error.message;
	}

	failure ||= errors.length > 0 && `${errors.length} errors, first: ${errors[0]}`;
	// Must not start with {"ticks": tooling reads that line as the baseline result.
	console.log(JSON.stringify({scenario: CASE === 'default' ? 'raid' : 'raid-' + CASE, passed: !failure, ticks}));
	if (failure) console.error('FAIL', failure);
	else exitCode = 0;
	server.stop();
	process.exit(exitCode); // ponytail: mockup storage has no clean shutdown
})();
