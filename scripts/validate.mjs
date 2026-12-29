// Runs the validation steps with full output in validate.log and a short summary on stdout, so
// agents do not read rollup warnings and scenario logs into their context. VERBOSE=1 streams all.
// Only runs the scenarios that the change needs, see select-scenarios.mjs. `--all` runs all of them.
import {execFileSync, spawnSync} from 'node:child_process';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import {selectScenarios} from './select-scenarios.mjs';

const git = (...args) => execFileSync('git', args, {encoding: 'utf8'}).split('\n').filter(Boolean);
const changedFiles = () => {
	const [base] = git('merge-base', 'HEAD', 'origin/master');
	return [...git('diff', '--name-only', '--no-renames', base), ...git('ls-files', '--others', '--exclude-standard')];
};

const suite = JSON.parse(readFileSync('test/scenario/package.json', 'utf8')).scripts.test;
const all = selectScenarios(suite, []);
const scenarios = process.argv.includes('--all') ? all : selectScenarios(suite, changedFiles());

const steps = [
	['typecheck', 'npm run typecheck'],
	['lint', 'npm run lint:changed'],
	['unit tests', 'node --test \'test/unit/*.test.mjs\''],
	['build', 'npm run build'],
	...(scenarios.length > 0 ? [['scenario install', 'npm run scenario:install']] : []),
	...scenarios.map(command => [command.replace(/^node /, 'scenario '), `cd test/scenario && ${command}`]),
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

const skipped = all.filter(command => !scenarios.includes(command));
if (skipped.length > 0) console.log(`skipped, not affected by this change: ${skipped.map(command => command.replace(/^node /, '')).join(', ')}`);
// Tells the validator that there are no numbers to compare on purpose.
if (!scenarios.includes('node run.js')) console.log('{"gate":"skipped"}');
