import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import {cleanLine, decodeMemory, isErrorLine, toMetrics} from './exporter.mjs';

test('decodes gz memory from the API', () => {
	const data = 'gz:' + zlib.gzipSync(JSON.stringify({time: 5})).toString('base64');
	assert.deepEqual(decodeMemory(data), {time: 5});
});

test('turns Hivemind HTML log lines into plain text', () => {
	const raw = '&#x3C;font color=&#x22;#ff8080&#x22;&#x3E;       CPU&#x3C;/font&#x3E;]         High CPU: 32.5/20';
	assert.equal(cleanLine(raw), 'CPU] High CPU: 32.5/20');
	assert.ok(isErrorLine('TypeError: x is undefined'));
	assert.ok(!isErrorLine('High CPU: 32.5/20'));
});

test('renders stats as Prometheus metrics', () => {
	const text = toMetrics({
		time: 100,
		cpu: {used: 12.5, limit: 20, bucket: 9000},
		gcl: {level: 1, progress: 10, progressTotal: 1_000_000},
		credits: 0,
		creeps: {harvester: 2},
		rooms: {W1N1: {rcl: 2, progress: 5, progressTotal: 45_000, energyAvailable: 300, energyCapacity: 550, storedEnergy: 0}},
		processes: {creeps: 3.2},
		fights: {defense: {W1N1: {strength: 3, players: ['Bob'], lastSeen: 99}}, offense: {}},
	}, {up: 1});
	assert.match(text, /^screeps_up\{shard="shard3",env="live"\} 1$/m);
	assert.match(text, /^screeps_cpu_bucket\{shard="shard3",env="live"\} 9000$/m);
	assert.match(text, /^screeps_creeps\{shard="shard3",env="live",role="harvester"\} 2$/m);
	assert.match(text, /^screeps_room_rcl\{shard="shard3",env="live",room="W1N1"\} 2$/m);
	assert.match(text, /^screeps_fight_defense\{shard="shard3",env="live",room="W1N1",players="Bob"\} 3$/m);
	assert.match(text, /^screeps_process_cpu\{shard="shard3",env="live",process="creeps"\} 3.2$/m);
});

test('renders tower, safe mode and rampart metrics, and none for stats without them', () => {
	const fields = {
		towers: ['towers', 1],
		towerEnergyMin: ['tower_energy_min', 0],
		safeMode: ['safe_mode_ticks', 20_000],
		safeModeCooldown: ['safe_mode_cooldown_ticks', 0],
		safeModeAvailable: ['safe_mode_available', 2],
		rampartsSealed: ['ramparts_sealed', 1],
		rampartHitsMin: ['rampart_hits_min', 300_000],
	};
	const room = Object.fromEntries(Object.entries(fields).map(([field, [, value]]) => [field, value]));
	const text = toMetrics({rooms: {W1N1: {rcl: 3, ...room}}});
	const old = toMetrics({rooms: {W1N1: {rcl: 3}}});
	assert.match(old, /^screeps_room_rcl\{shard="shard3",env="live",room="W1N1"\} 3$/m);
	for (const [name, value] of Object.values(fields)) {
		assert.ok(text.includes(`\nscreeps_room_${name}{shard="shard3",env="live",room="W1N1"} ${value}\n`), name);
		assert.ok(!old.includes(`screeps_room_${name}{`), name);
	}
});
