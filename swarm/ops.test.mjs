import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

// ops.sh only ever runs against these stubs: the real tools could push to the phone or change live code.
const log = 'echo "${0##*/} ${*//$\'\\n\'/ }" >> "$FIX/calls"';
const stubs = {
	gh: 'case "$*" in "issue list"*release-candidate*) echo "7 task" ;; esac',
	git: `case "$*" in
	*rev-parse*) cat "$FIX/sha" ;;
	*" log "*) echo 0 ;;
	*"worktree add"*) mkdir -p "$STATE/worktrees/release" ;;
esac`,
	npm: 'mkdir -p dist; echo code > dist/main.js; echo map > dist/main.js.map.js',
	curl: `case "$*" in
	*/api/user/branches*) echo "{\\"list\\":[{\\"branch\\":\\"$(cat "$FIX/active")\\",\\"activeWorld\\":true}]}" ;;
	*/api/user/code*) echo "upload $(jq -r .branch "$STATE/ops/upload.json")" >> "$FIX/calls" ;;
	*/api/user/world-status*) echo '{"status":"normal"}' ;;
	*'query=up{job="screeps"}') echo '{"data":{"result":[{"value":[0,"1"]}]}}' ;;
	*screeps_room_safe_mode_ticks*) cat "$FIX/safe-mode" 2>/dev/null || echo '{"data":{"result":[]}}' ;;
	*query=*) echo '{"data":{"result":[]}}' ;;
esac`,
	// The slow release check: runs until the test creates $FIX/done (or 60 s pass).
	'slow-check': 'for _ in {1..600}; do [ -e "$FIX/done" ] && exit 0; sleep 0.1; done; exit 1',
};

function startOps(t, env = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), 'ops-test-'));
	const file = name => path.join(dir, name);
	for (const name of ['bin', 'home/.nvm', 'state']) mkdirSync(file(name), {recursive: true});
	for (const [name, body] of Object.entries(stubs)) {
		writeFileSync(file(`bin/${name}`), `#!/usr/bin/env bash\n${log}\n${body}\n`, {mode: 0o755});
	}

	writeFileSync(file('home/.nvm/nvm.sh'), 'nvm() { :; }\n');
	writeFileSync(file('env'), 'SCREEPS_TOKEN=dummy\nSCREEPS_HOST=http://screeps.invalid\nNTFY_URL=http://ntfy.invalid\nNTFY_TOPIC=topic\nNTFY_APPROVE_TOPIC=approve\n');
	writeFileSync(file('sha'), 'aaa1111\n');
	writeFileSync(file('active'), 'release-a\n');

	// Own process group, so that the background check is killed together with the loop.
	const child = spawn('bash', [fileURLToPath(new URL('ops.sh', import.meta.url))], {
		detached: true,
		stdio: 'ignore',
		env: {
			PATH: `${file('bin')}:${process.env.PATH}`,
			HOME: file('home'),
			STATE: file('state'),
			ENV_FILE: file('env'),
			FIX: dir,
			QUIET: '0',
			POLL: '1',
			RELEASE_CHECK: 'slow-check',
			...env,
		},
	});
	const exited = new Promise(resolve => {
		child.on('exit', resolve);
	});
	t.after(async () => {
		try {
			process.kill(-child.pid, 'SIGKILL');
		} catch {} // already gone

		await exited;
		rmSync(dir, {recursive: true, force: true});
	});

	const read = name => (existsSync(file(name)) ? readFileSync(file(name), 'utf8').trim() : '');
	const calls = pattern => read('calls').split('\n').filter(line => pattern.test(line));
	const until = async (what, condition) => {
		for (let i = 0; i < 200; i++) {
			if (condition()) return;
			await sleep(100);
		}

		assert.fail(`timed out waiting for ${what}`);
	};

	return {child, read, calls, until, write: (name, value) => writeFileSync(file(name), value)};
}

const uploads = /^upload /;
const validations = /^npm ci/;
const rollbackQueries = /^gh issue list .*--label rollback/;

test('other checks keep running during one validation, which then uploads to the inactive branch', async t => {
	const ops = startOps(t);
	await ops.until('the validation to start', () => ops.calls(validations).length > 0);
	ops.write('sha', 'bbb2222\n');
	ops.write('active', 'release-b\n');

	const since = pattern => {
		const lines = ops.calls(/./);
		return lines.slice(lines.findIndex(line => validations.test(line))).filter(line => pattern.test(line)).length;
	};

	await ops.until('3 rounds of checks', () => [rollbackQueries, /screeps_fight_defense/, /screeps_fight_offense/].every(pattern => since(pattern) >= 3));
	assert.equal(ops.calls(validations).length, 1);
	assert.equal(ops.calls(uploads).length, 0);

	ops.write('done', '');
	await ops.until('the upload', () => ops.read('state/ops/pending-sha') !== '');
	assert.deepEqual(ops.calls(uploads), ['upload release-a']);
	assert.match(ops.read('state/ops/pending'), /^aaa1111 release-a \d+$/);
	assert.equal(ops.read('state/ops/pending-sha'), 'aaa1111');
});

test('a failing check files one incident and is not retried', async t => {
	const ops = startOps(t, {RELEASE_CHECK: 'false'});
	const incidents = /^gh issue create .*--label incident/;
	await ops.until('the incident', () => ops.calls(incidents).length > 0);
	const rounds = ops.calls(rollbackQueries).length;
	await ops.until('2 more rounds', () => ops.calls(rollbackQueries).length >= rounds + 2);
	assert.equal(ops.calls(incidents).length, 1);
	assert.equal(ops.calls(validations).length, 1);
	assert.equal(ops.calls(uploads).length, 0);
});

test('ONCE=1 exits only after the upload', async t => {
	const ops = startOps(t, {ONCE: '1'});
	await ops.until('2 rounds', () => ops.calls(rollbackQueries).length >= 2);
	assert.equal(ops.child.exitCode, null);
	ops.write('done', '');
	await ops.until('the exit', () => ops.child.exitCode !== null);
	assert.equal(ops.calls(uploads).length, 1);
});

const pushes = /ntfy\.invalid\/topic$/;
const safeModeQueries = /screeps_room_safe_mode_ticks/;

test('a room whose safe mode ends soon gets exactly one push', async t => {
	const ops = startOps(t);
	ops.write('safe-mode', '{"data":{"result":[{"metric":{"room":"W1N1"},"value":[0,"1500"]}]}}');
	await ops.until('the push', () => ops.calls(pushes).length > 0);
	const rounds = ops.calls(safeModeQueries).length;
	await ops.until('3 more rounds', () => ops.calls(safeModeQueries).length >= rounds + 3);
	assert.equal(ops.calls(pushes).length, 1);
	assert.match(ops.calls(pushes)[0], /W1N1 -H Priority: urgent -d 1500 ticks left \(about 100 min\)/);
});

test('an empty safe mode result gives no push', async t => {
	const ops = startOps(t);
	await ops.until('3 rounds', () => ops.calls(safeModeQueries).length >= 3);
	assert.equal(ops.calls(pushes).length, 0);
});
