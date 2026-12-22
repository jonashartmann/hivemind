// Picks the first spawn's room and tile on the live server. Read-only: it never places anything.
// Called by ops.sh with SCREEPS_TOKEN in its environment. Prints {choices: up to 5, best first,
// upcoming: zones that open later}. Scans the whole shard (about 24 map-stats calls).
export function parseRoom(name) {
	const [, we, x, ns, y] = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
	return {x: we === 'W' ? -Number(x) - 1 : Number(x), y: ns === 'N' ? -Number(y) - 1 : Number(y)};
}

export function roomName({x, y}) {
	return (x < 0 ? `W${-x - 1}` : `E${x}`) + (y < 0 ? `N${-y - 1}` : `S${y}`);
}

// Highways (coordinate ending in 0) and the 3x3 sector centre (both ending in 4-6) have no controller.
export function hasController(name) {
	const [x, y] = name.match(/\d+/g).map(n => Number(n) % 10);
	return x !== 0 && y !== 0 && !(x >= 4 && x <= 6 && y >= 4 && y <= 6);
}

const isWall = (terrain, x, y) => terrain[(y * 50) + x] === '1' || terrain[(y * 50) + x] === '3';
const around = (x, y) => [-1, 0, 1].flatMap(dx => [-1, 0, 1].map(dy => [x + dx, y + dy])).filter(([ax, ay]) => (ax !== x || ay !== y) && ax >= 0 && ay >= 0 && ax < 50 && ay < 50);

// Hivemind's distance matrices (room/planner/matrix-generator.ts): walls 255, seeds 1, then +1 per step.
function distanceMatrix(terrain, isSeed) {
	const m = new Array(2500).fill(0);
	let frontier = [];
	for (let y = 0; y < 50; y++) for (let x = 0; x < 50; x++) {
		if (isWall(terrain, x, y)) m[(y * 50) + x] = 255;
		else if (isSeed(x, y)) {
			m[(y * 50) + x] = 1;
			frontier.push([x, y]);
		}
	}

	for (let d = 2; frontier.length > 0; d++) {
		const next = [];
		for (const [x, y] of frontier) for (const [ax, ay] of around(x, y)) if (m[(ay * 50) + ax] === 0) {
			m[(ay * 50) + ax] = d;
			next.push([ax, ay]);
		}

		frontier = next;
	}

	return m;
}

// Hivemind's exit centres (utils/room-info.ts): middle of each run of open edge tiles.
export function exitCenters(terrain) {
	const centers = [];
	for (const side of [i => [0, i], i => [49, i], i => [i, 0], i => [i, 49]]) {
		let start = null;
		let previous = null;
		for (let i = 1; i < 49; i++) {
			const pos = side(i);
			if (isWall(terrain, ...pos)) continue;
			start ||= pos;
			if (previous && Math.max(Math.abs(pos[0] - previous[0]), Math.abs(pos[1] - previous[1])) > 1) {
				centers.push({x: Math.ceil((previous[0] + start[0]) / 2), y: Math.ceil((previous[1] + start[1]) / 2)});
				start = pos;
			}

			previous = pos;
		}

		if (start) centers.push({x: Math.ceil((previous[0] + start[0]) / 2), y: Math.ceil((previous[1] + start[1]) / 2)});
	}

	return centers;
}

// Hivemind's room centre (room/planner/variation-generator.ts chooseCorePosition): the open tile 3+
// from walls and 9+ from exits that is closest to the average of controller, exits, minerals, sources.
export function roomCenter(terrain, {controller, sources, minerals}) {
	const wall = distanceMatrix(terrain, (x, y) => around(x, y).some(([ax, ay]) => isWall(terrain, ax, ay)));
	const exit = distanceMatrix(terrain, (x, y) => x === 0 || y === 0 || x === 49 || y === 49);
	const points = [controller, ...exitCenters(terrain), ...minerals, ...sources];
	const cx = Math.floor(points.reduce((a, p) => a + p.x, 0) / points.length);
	const cy = Math.floor(points.reduce((a, p) => a + p.y, 0) / points.length);
	let best = null;
	for (let x = 0; x < 50; x++) for (let y = 0; y < 50; y++) {
		const w = wall[(y * 50) + x];
		if (isWall(terrain, x, y) || w < 3 || w >= 255 || exit[(y * 50) + x] <= 8) continue;
		const range = Math.max(Math.abs(x - cx), Math.abs(y - cy));
		if (!best || range < best.range) best = {x, y, range};
	}

	return best && {x: best.x, y: best.y};
}

// Spawn tile: 3 from Hivemind's room centre (outside the core, where its first bay goes), with all
// 8 neighbours open, nearest to the sources and controller.
export function pickTile(terrain, objects) {
	const center = roomCenter(terrain, objects);
	if (!center) return null;
	const targets = [objects.controller, ...objects.sources];
	let best = null;
	for (let x = center.x - 3; x <= center.x + 3; x++) for (let y = center.y - 3; y <= center.y + 3; y++) {
		if (Math.max(Math.abs(x - center.x), Math.abs(y - center.y)) !== 3 || x < 2 || y < 2 || x > 47 || y > 47) continue;
		if ([[x, y], ...around(x, y)].some(([ax, ay]) => isWall(terrain, ax, ay))) continue;
		const cost = targets.reduce((a, t) => a + Math.max(Math.abs(t.x - x), Math.abs(t.y - y)), 0);
		if (!best || cost < best.cost) best = {x, y, cost, center};
	}

	return best;
}

async function main() {
	const host = process.env.SCREEPS_HOST || 'https://screeps.com';
	const shard = process.env.SCREEPS_SHARD || 'shard3';
	const headers = {'X-Token': process.env.SCREEPS_TOKEN, 'Content-Type': 'application/json'};
	const api = async (path, body) => {
		const r = await fetch(`${host}/api/${path}`, body ? {method: 'POST', headers, body: JSON.stringify(body)} : {headers});
		if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
		return r.json();
	};

	const {width, height} = await api(`game/world-size?shard=${shard}`);
	const rooms = [];
	for (let y = -height / 2; y < height / 2; y++) for (let x = -width / 2; x < width / 2; x++) {
		const r = roomName({x, y});
		if (hasController(r)) rooms.push(r);
	}

	const stats = {};
	for (let i = 0; i < rooms.length; i += 400) Object.assign(stats, (await api('game/map-stats', {rooms: rooms.slice(i, i + 400), statName: 'owner0', shard})).stats);

	// Novice zones (walled, new players only) are safest, then respawn zones, then anything free.
	const now = Date.now();
	const zone = r => stats[r]?.novice > now ? 2 : (stats[r]?.respawnArea > now ? 1 : 0);
	const owned = rooms.filter(r => stats[r]?.own).map(r => ({...parseRoom(r), level: stats[r].own.level}));
	const free = rooms.filter(r => stats[r]?.status === 'normal' && !stats[r].own && !(stats[r].openTime > now));
	const freeSet = new Set(free);
	const candidates = free.map(r => {
		const p = parseRoom(r);
		let nearest = {d: 99, level: 0};
		for (const o of owned) {
			const d = Math.max(Math.abs(o.x - p.x), Math.abs(o.y - p.y));
			if (d < nearest.d || (d === nearest.d && o.level > nearest.level)) nearest = {d, level: o.level};
		}

		let freeNearby = 0; // room to expand into (GCL allows more rooms)
		for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) if ((dx || dy) && freeSet.has(roomName({x: p.x + dx, y: p.y + dy}))) freeNearby++;
		const rank = (zone(r) * 100) + (Math.min(nearest.d, 4) * 10) + (Math.min(freeNearby, 8) * 3);
		return {room: r, zone: zone(r), playerDistance: Math.min(nearest.d, 6), neighbourRcl: nearest.level, freeNearby, rank};
	}).sort((a, b) => b.rank - a.rank).slice(0, 20);

	const choices = [];
	for (const cand of candidates) {
		const {objects} = await api(`game/room-objects?room=${cand.room}&shard=${shard}`);
		const sources = objects.filter(o => o.type === 'source');
		const controller = objects.find(o => o.type === 'controller');
		if (!controller || sources.length < (cand.zone ? 1 : 2)) continue; // one source is acceptable inside a protected zone
		const terrain = (await api(`game/room-terrain?room=${cand.room}&shard=${shard}&encoded=1`)).terrain[0].terrain;
		const swamp = Math.round([...terrain].filter(t => t === '2').length / 25);
		const tile = pickTile(terrain, {controller, sources, minerals: objects.filter(o => o.type === 'mineral')});
		if (tile) choices.push({...cand, x: tile.x, y: tile.y, sources: sources.length, swamp, score: cand.rank - swamp - (sources.length < 2 ? 30 : 0)});
	}

	// Walled rooms that open later: future novice or respawn zones.
	const opening = {};
	for (const r of rooms.filter(r => stats[r]?.openTime > now)) {
		const s = stats[r];
		const key = Math.round(s.openTime / 3_600_000);
		opening[key] ||= {room: r, opens: new Date(s.openTime).toISOString().slice(0, 16), type: s.novice > s.openTime ? 'novice' : (s.respawnArea > s.openTime ? 'respawn' : 'normal'), rooms: 0};
		opening[key].rooms++;
	}

	if (choices.length === 0) throw new Error('no free room with a controller and enough sources');
	console.log(JSON.stringify({
		choices: choices.sort((a, b) => b.score - a.score).slice(0, 5),
		upcoming: Object.keys(opening).sort().slice(0, 3).map(k => opening[k]),
	}));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(error => {
	console.error(error.message);
	process.exit(1);
});
