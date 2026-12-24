// Another player attacks our unsealed RCL 4 room without towers.
// Default: a boosted melee creep and healer walk up. Safe mode has to be active before they are
// anywhere near what matters, and no defender may be spawned before that.
// `weak`: one unboosted creep waits at the room edge. A brawler has to be spawned.
// `cooldown`: the boosted pair comes while safe mode is on cooldown. No defender may be spawned,
// builders have to get away and rebuild the spawn in our other room.
// Usage: node boosted-attack.js [weak|cooldown]   (build first: npm run build in the repo root)
const fs = require('fs');
const path = require('path');
const {ScreepsServer} = require('screeps-server-mockup');

const WARMUP = 100; // lets the bot set up its room objects and planner
const ATTACK_TICKS = 100;
const MIN_RANGE = 4; // without the early trigger, safe mode only comes at range 2
const ROOM = 'W0N1';
const WEAK = process.argv[2] === 'weak';
const COOLDOWN = process.argv[2] === 'cooldown';
const SECOND_ROOM = 'W0N2'; // ours in `cooldown`, without a spawn
const WAIT_TICKS = 150; // long enough to spawn builders before the raiders walk in
const REBUILD_TICKS = 1500;
const SPAWN_PROGRESS_LEFT = 300; // the builders are tiny
process.chdir(__dirname);

const raiderCode = `module.exports.loop = () => {
	const {melee, healer} = Game.creeps;
	if (!melee || !healer) return;
	Memory.since = Memory.since || Game.time;
	if (Game.time - Memory.since < ${COOLDOWN ? WAIT_TICKS : 0}) return;
	const spawn = melee.room.find(FIND_HOSTILE_SPAWNS)[0];
	melee.moveTo(spawn);
	melee.attack(spawn);
	healer.moveTo(melee);
	if (healer.heal(melee) !== OK) healer.rangedHeal(melee);
};`;

const getFreePort = () => new Promise(resolve => {
	const srv = require('net').createServer();
	srv.listen(0, () => { const p = srv.address().port; srv.close(() => resolve(p)); });
});

const range = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

const watchRebuild = async (server, db, user) => {
	const mine = type => db['rooms.objects'].find({type, user});
	// Brawlers are named `F_*`, guardians `FE_*`.
	const defenders = async () => (await mine('creep')).map(c => c.name).filter(name => /^FE?_/.test(name));
	const before = new Set(await defenders());
	let evacuated = false;
	let lost = false;
	let ticks = 0;
	const done = failure => ({ticks, evacuated, failure});
	while (ticks < REBUILD_TICKS) {
		await server.tick();
		ticks++;
		const defender = (await defenders()).find(name => !before.has(name));
		if (defender) return done(`${defender} spawned`);
		evacuated ||= (await mine('creep')).some(c => c.room === SECOND_ROOM && c.name.startsWith('BR_'));

		const spawns = await mine('spawn');
		lost ||= !spawns.some(s => s.name === 'Spawn1');
		if (lost && spawns.length > 0) return done(evacuated ? null : 'no builder reached the second room');

		// The bot places the site itself, we only speed up building it.
		const site = (await mine('constructionSite')).find(s => s.structureType === 'spawn');
		const progress = site && site.progressTotal - SPAWN_PROGRESS_LEFT;
		if (site && site.progress < progress) await db['rooms.objects'].update({_id: site._id}, {$set: {progress}});
	}

	return done(lost ? 'no spawn rebuilt' : 'the first spawn survived');
};

(async () => {
	const code = fs.readFileSync(path.join(__dirname, '../../dist/main.js'), 'utf8');
	fs.rmSync(path.join(__dirname, 'server'), {recursive: true, force: true});
	const server = new ScreepsServer({port: await getFreePort()});
	let exitCode = 1;
	try {
		await server.world.stubWorld();
		const bot = await server.world.addBot({username: 'hivemind', room: ROOM, x: 21, y: 18, cpu: 20, modules: {main: code}});
		const raider = await server.world.addBot({username: 'raider', room: 'W1N1', x: 25, y: 25, modules: {main: raiderCode}});
		if (process.env.VERBOSE) bot.on('console', logs => logs.forEach(line => console.log('[bot]', String(line).slice(0, 200))));

		const {db} = await server.world.load();
		const start = await server.world.gameTime;
		const safeModeCooldown = COOLDOWN ? start + 50000 : null;
		await db['rooms.objects'].update({room: ROOM, type: 'controller'}, {$set: {level: 4, safeMode: null, safeModeAvailable: 2, safeModeCooldown, downgradeTime: start + 40000}});
		if (COOLDOWN) {
			await db['rooms.objects'].update({room: SECOND_ROOM, type: 'controller'}, {$set: {user: bot.id, level: 2, progress: 0, downgradeTime: start + 40000}});
			await db.rooms.update({_id: SECOND_ROOM}, {$set: {active: true}});
		}
		await server.start();
		for (let i = 0; i < WARMUP; i++) await server.tick();

		const ageTime = await server.world.gameTime + 1500;
		const addRaider = (name, y, parts) => {
			const body = parts.flatMap(([count, type, boost]) => Array.from({length: count}, () => ({type, boost, hits: 100})));
			return server.world.addRoomObject(ROOM, 'creep', 1, y, {user: raider.id, name, body, hits: body.length * 100, hitsMax: body.length * 100, spawning: false, fatigue: 0, store: {}, storeCapacity: 0, ageTime, notifyWhenAttacked: false});
		};
		if (WEAK) {
			// The raider code only moves `melee` and `healer`, so this one stays put.
			await addRaider('weak', 20, [[1, 'attack'], [1, 'move']]);
		}
		else {
			await addRaider('melee', 20, [[10, 'tough', 'XGHO2'], [30, 'attack', 'XUH2O'], [10, 'move', 'XZHO2']]);
			await addRaider('healer', 21, [[10, 'tough', 'XGHO2'], [30, 'heal', 'XLHO2'], [10, 'move', 'XZHO2']]);
		}

		if (COOLDOWN) {
			const {failure, ...result} = await watchRebuild(server, db, bot.id);
			// Must not start with {"ticks": either.
			console.log(JSON.stringify({scenario: 'cooldown-attack', rebuilt: !failure, ...result}));
			if (failure) console.error('FAIL', failure);
			exitCode = failure ? 1 : 0;
			return;
		}

		let failure = WEAK ? 'no brawler spawned' : 'safe mode never activated';
		let closest;
		let ticks = 0;
		while (ticks < ATTACK_TICKS) {
			await server.tick();
			ticks++;
			const objects = await server.world.roomObjects(ROOM);
			// Brawlers are named `F_*`, guardians `FE_*`.
			const defender = objects.find(o => o.type === 'creep' && o.user === bot.id && /^FE?_/.test(o.name));
			if (WEAK) {
				if (!defender?.name.startsWith('F_')) continue;
				failure = null;
				break;
			}

			const core = objects.filter(o => ['controller', 'spawn', 'storage'].includes(o.type));
			const raiders = objects.filter(o => o.type === 'creep' && o.user === raider.id);
			closest = Math.min(...raiders.flatMap(creep => core.map(structure => range(creep, structure))));
			const attacked = core.some(o => o.hits < o.hitsMax || o.upgradeBlocked);
			const {safeMode} = core.find(o => o.type === 'controller');
			if (defender) failure =`${defender.name} spawned before safe mode`;
			else if (raiders.length < 2) failure = 'attackers are gone';
			else if (attacked || closest <= MIN_RANGE) failure = `attackers got to range ${closest} before safe mode`;
			else if (safeMode > await server.world.gameTime) failure = null;
			else continue;
			break;
		}

		// Must not start with {"ticks": tooling reads that line as the baseline result.
		console.log(JSON.stringify(WEAK
			? {scenario: 'weak-attack', brawler: !failure, ticks}
			: {scenario: 'boosted-attack', safeMode: !failure, ticks, closest}));
		if (failure) console.error('FAIL', failure);
		exitCode = failure ? 1 : 0;
	}
	catch (error) {
		console.error(error);
	}
	finally {
		server.stop();
		process.exit(exitCode); // ponytail: mockup storage has no clean shutdown
	}
})();
