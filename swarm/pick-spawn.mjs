// Picks the first spawn's room and tile on the live server. Read-only: it never places anything.
// Called by ops.sh with SCREEPS_TOKEN in its environment. Prints up to 3 choices, best first:
// [{room,x,y,zone,swamp,playerDistance}]. Scans the whole shard (about 24 map-stats calls).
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

// Best tile: itself and all 8 neighbours walkable, 4+ tiles from the edge, 3+ from every source and
// the controller, and the smallest sum of distances to them.
export function pickTile(terrain, targets) {
	const wall = (x, y) => terrain[(y * 50) + x] === '1' || terrain[(y * 50) + x] === '3';
	let best = null;
	for (let y = 4; y <= 45; y++) {
		for (let x = 4; x <= 45; x++) {
			let open = true;
			for (let dy = -1; dy <= 1 && open; dy++) for (let dx = -1; dx <= 1 && open; dx++) open = !wall(x + dx, y + dy);
			if (!open) continue;
			const d = targets.map(t => Math.max(Math.abs(t.x - x), Math.abs(t.y - y)));
			if (Math.min(...d) < 3) continue;
			const cost = d.reduce((a, b) => a + b, 0);
			if (!best || cost < best.cost) best = {x, y, cost};
		}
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
	const owned = rooms.filter(r => stats[r]?.own).map(parseRoom);
	const free = rooms.filter(r => stats[r]?.status === 'normal' && !stats[r].own && !(stats[r].openTime > now));
	const candidates = free.map(r => {
		const p = parseRoom(r);
		const playerDistance = Math.min(6, ...owned.map(o => Math.max(Math.abs(o.x - p.x), Math.abs(o.y - p.y))));
		return {room: r, zone: zone(r), playerDistance};
	}).sort((a, b) => (b.zone - a.zone) || (b.playerDistance - a.playerDistance)).slice(0, 15);

	const choices = [];
	for (const cand of candidates) {
		const {objects} = await api(`game/room-objects?room=${cand.room}&shard=${shard}`);
		const sources = objects.filter(o => o.type === 'source');
		const controller = objects.find(o => o.type === 'controller');
		if (sources.length < 2 || !controller) continue;
		const terrain = (await api(`game/room-terrain?room=${cand.room}&shard=${shard}&encoded=1`)).terrain[0].terrain;
		const swamp = Math.round([...terrain].filter(t => t === '2').length / 25);
		const tile = pickTile(terrain, [...sources, controller]);
		if (tile) choices.push({...cand, x: tile.x, y: tile.y, swamp, score: (cand.zone * 100) + (Math.min(cand.playerDistance, 4) * 10) - swamp});
	}

	if (choices.length === 0) throw new Error('no free room with 2 sources and a controller');
	console.log(JSON.stringify(choices.sort((a, b) => b.score - a.score).slice(0, 3)));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(error => {
	console.error(error.message);
	process.exit(1);
});
