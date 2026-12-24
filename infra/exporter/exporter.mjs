// Screeps → Prometheus + Loki. No dependencies (Node 24: fetch, WebSocket, zlib).
// Reads Memory.stats (written by src/utils/export-stats.ts) and streams the bot console into Loki.
//
// Env: SCREEPS_TOKEN (required), SCREEPS_SHARD (default shard3), SCREEPS_HOST (default https://screeps.com),
//      LOKI_URL (default http://loki:3100), PORT (default 9101), POLL_SECONDS (default 60).
import http from 'node:http';
import zlib from 'node:zlib';

const env = process.env;
const host = env.SCREEPS_HOST || 'https://screeps.com';
const shard = env.SCREEPS_SHARD || 'shard3';
const lokiUrl = env.LOKI_URL || 'http://loki:3100';
// ponytail: GET /api/user/memory is rate-limited to 1440/day, so once a minute is the floor.
const pollMs = Number(env.POLL_SECONDS || 60) * 1000;

export function decodeMemory(data) {
	if (typeof data !== 'string') return data;
	if (!data.startsWith('gz:')) return JSON.parse(data);
	return JSON.parse(zlib.gunzipSync(Buffer.from(data.slice(3), 'base64')).toString());
}

// Hivemind logs colored HTML: strip tags and decode entities for readable log lines.
export function cleanLine(line) {
	return String(line)
		.replace(/&#x([\da-f]+);/gi, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)))
		.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
		.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
		.replace(/<[^>]*>/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

export function isErrorLine(line) {
	return /(error|exception)\b|\bat .+:\d+:\d+/i.test(line);
}

const esc = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

export function toMetrics(stats, extra = {}) {
	const base = {shard, env: 'live'};
	const out = [];
	const add = (name, value, labels = {}) => {
		if (typeof value !== 'number' || !Number.isFinite(value)) return;
		const l = Object.entries({...base, ...labels}).map(([k, v]) => `${k}="${esc(v)}"`).join(',');
		out.push(`screeps_${name}{${l}} ${value}`);
	};

	add('up', extra.up ?? 0);
	add('console_lines_total', extra.consoleLines ?? 0);
	add('console_errors_total', extra.consoleErrors ?? 0);
	add('last_poll_timestamp_seconds', extra.lastPoll ?? 0);
	if (!stats) return out.join('\n') + '\n';

	add('tick', stats.time);
	add('cpu_used', stats.cpu?.used);
	add('cpu_limit', stats.cpu?.limit);
	add('cpu_bucket', stats.cpu?.bucket);
	add('gcl_level', stats.gcl?.level);
	add('gcl_progress', stats.gcl?.progress);
	add('gcl_progress_total', stats.gcl?.progressTotal);
	add('credits', stats.credits);
	for (const [role, n] of Object.entries(stats.creeps ?? {})) add('creeps', n, {role});
	for (const [room, r] of Object.entries(stats.rooms ?? {})) {
		add('room_rcl', r.rcl, {room});
		add('room_progress', r.progress, {room});
		add('room_progress_total', r.progressTotal, {room});
		add('room_energy_available', r.energyAvailable, {room});
		add('room_energy_capacity', r.energyCapacity, {room});
		add('room_stored_energy', r.storedEnergy, {room});
		add('room_towers', r.towers, {room});
		add('room_tower_energy_min', r.towerEnergyMin, {room});
		add('room_safe_mode_ticks', r.safeMode, {room});
		add('room_safe_mode_cooldown_ticks', r.safeModeCooldown, {room});
		add('room_safe_mode_available', r.safeModeAvailable, {room});
		add('room_ramparts_sealed', r.rampartsSealed, {room});
		add('room_rampart_hits_min', r.rampartHitsMin, {room});
	}

	for (const [process, cpu] of Object.entries(stats.processes ?? {})) add('process_cpu', cpu, {process});
	// Recent fights: one series per room, value = strength; the ops loop pushes when one appears or ends.
	for (const kind of ['defense', 'offense']) {
		for (const [room, f] of Object.entries(stats.fights?.[kind] ?? {})) {
			add(`fight_${kind}`, f.strength, {room, players: (f.players ?? []).join(',')});
		}
	}

	return out.join('\n') + '\n';
}

async function api(path) {
	const response = await fetch(host + path, {headers: {'X-Token': env.SCREEPS_TOKEN, 'X-Username': 'exporter'}});
	if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
	return response.json();
}

function main() {
	if (!env.SCREEPS_TOKEN) {
		console.error('SCREEPS_TOKEN is not set');
		process.exit(1);
	}

	const state = {stats: null, up: 0, consoleLines: 0, consoleErrors: 0, lastPoll: 0};

	const poll = async () => {
		try {
			const result = await api(`/api/user/memory?path=stats&shard=${shard}`);
			state.stats = decodeMemory(result.data);
			state.up = 1;
			state.lastPoll = Date.now() / 1000;
		}
		catch (error) {
			state.up = 0;
			console.error('poll failed:', error.message);
		}
	};

	poll();
	setInterval(poll, pollMs);

	http.createServer((request, response) => {
		response.writeHead(200, {'Content-Type': 'text/plain; version=0.0.4'});
		response.end(toMetrics(state.stats, state));
	}).listen(Number(env.PORT || 9101), '127.0.0.1');

	// Console → Loki, batched every 5 s.
	let batch = [];
	setInterval(async () => {
		if (batch.length === 0) return;
		const values = batch;
		batch = [];
		const streams = ['log', 'error'].map(level => ({
			stream: {job: 'screeps-console', shard, env: 'live', level},
			values: values.filter(v => v.level === level).map(v => [v.ns, v.line]),
		})).filter(s => s.values.length > 0);
		try {
			await fetch(`${lokiUrl}/loki/api/v1/push`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({streams})});
		}
		catch (error) {
			console.error('loki push failed:', error.message);
		}
	}, 5000);

	const connect = async () => {
		const me = await api('/api/auth/me');
		const ws = new WebSocket(host.replace(/^http/, 'ws') + '/socket/websocket');
		ws.addEventListener('open', () => ws.send(`auth ${env.SCREEPS_TOKEN}`));
		ws.addEventListener('message', ({data}) => {
			let text = String(data);
			if (text.startsWith('gz:')) text = zlib.inflateSync(Buffer.from(text.slice(3), 'base64')).toString();
			if (text.startsWith('auth ok')) ws.send(`subscribe user:${me._id}/console`);
			if (!text.startsWith('[')) return;
			const [, payload] = JSON.parse(text);
			if (payload?.shard && payload.shard !== shard) return;
			const lines = [...(payload?.messages?.log ?? []), ...(payload?.error ? [payload.error] : [])];
			for (const raw of lines) {
				const line = cleanLine(raw);
				const level = payload?.error === raw || isErrorLine(line) ? 'error' : 'log';
				state.consoleLines++;
				if (level === 'error') state.consoleErrors++;
				batch.push({ns: String(BigInt(Date.now()) * 1_000_000n), line, level});
			}
		});
		ws.addEventListener('close', () => setTimeout(() => connect().catch(reconnect), 10_000));
	};

	const reconnect = error => {
		console.error('console stream failed:', error.message);
		setTimeout(() => connect().catch(reconnect), 30_000);
	};

	connect().catch(reconnect);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
