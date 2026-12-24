// Runs the validation steps with full output in validate.log and a short summary on stdout, so
// agents do not read rollup warnings and scenario logs into their context. VERBOSE=1 streams all.
import {spawnSync} from 'node:child_process';
import {appendFileSync, writeFileSync} from 'node:fs';

const steps = [
	['typecheck', 'npm run typecheck'],
	['lint', 'npm run lint:changed'],
	['unit tests', 'node --test \'test/unit/*.test.mjs\''],
	['build', 'npm run build'],
	['scenario', 'npm run scenario'],
];
const log = 'validate.log';
writeFileSync(log, '');

for (const [name, cmd] of steps) {
	const start = Date.now();
	const r = spawnSync(cmd, {shell: true, encoding: 'utf8', maxBuffer: 1 << 28, stdio: process.env.VERBOSE ? 'inherit' : 'pipe'});
	const out = `${r.stdout || ''}${r.stderr || ''}`;
	appendFileSync(log, `\n===== ${name}: ${cmd}\n${out}`);
	const secs = Math.round((Date.now() - start) / 1000);
	const lines = out.split('\n');
	if (r.status === 0) {
		const summary = name === 'lint' ? lines.find(l => l.startsWith('lint:')) : '';
		console.log(`ok   ${name} (${secs}s)${summary ? ' ' + summary : ''}`);
		for (const l of lines) if (l.startsWith('{"ticks"') || l.startsWith('{"gate"')) console.log(l);
		continue;
	}

	console.log(`FAIL ${name} (${secs}s), last lines (full output in ${log}):`);
	console.log(lines.filter(l => l.trim()).slice(-30).join('\n'));
	process.exit(r.status || 1);
}
