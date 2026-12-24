// Another player attacks our unsealed RCL 4 room without towers.
// Default: a boosted melee creep and healer walk up. Safe mode has to be active before they are
// anywhere near what matters, and no defender may be spawned before that.
// `weak`: one unboosted creep waits at the room edge. A brawler has to be spawned.
// Usage: node boosted-attack.js [weak]   (build first: npm run build in the repo root)
const fs = require('fs');
const path = require('path');
const {ScreepsServer} = require('screeps-server-mockup');

const WARMUP = 100; // lets the bot set up its room objects and planner
const ATTACK_TICKS = 100;
const MIN_RANGE = 4; // without the early trigger, safe mode only comes at range 2
const ROOM = 'W0N1';
const WEAK = process.argv[2] === 'weak';
process.chdir(__dirname);

const raiderCode = `module.exports.loop = () => {
	const {melee, healer} = Game.creeps;
	if (!melee || !healer) return;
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
		await db['rooms.objects'].update({room: ROOM, type: 'controller'}, {$set: {level: 4, safeMode: null, safeModeAvailable: 2, downgradeTime: start + 40000}});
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

		// Must not start with {"ticks": the swarm scripts read that line as the baseline result.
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
