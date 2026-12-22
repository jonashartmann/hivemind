// Rung 1 lint: run xo on changed src files, but only fail on problems in changed lines.
// Upstream code has thousands of legacy lint errors; this keeps new code clean without fixing them all.
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const shim = fileURLToPath(new URL('node-compat.cjs', import.meta.url));

const git = (...args) => execFileSync('git', args, {encoding: 'utf8'});
let base;
try {
	base = git('merge-base', 'HEAD', 'origin/master').trim();
}
catch {
	base = 'origin/master';
}

// Changed line numbers per file, from a zero-context diff against base (includes uncommitted work).
const changed = new Map();
let file;
for (const line of git('diff', '-U0', base, '--', 'src').split('\n')) {
	if (line.startsWith('+++ ')) file = line.startsWith('+++ b/') ? line.slice(6) : undefined;
	const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
	if (file?.endsWith('.ts') && hunk) {
		const start = Number(hunk[1]);
		const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
		if (!changed.has(file)) changed.set(file, new Set());
		for (let i = start; i < start + count; i++) changed.get(file).add(i);
	}
}

for (const f of git('ls-files', '--others', '--exclude-standard', '--', 'src').split('\n').filter(f => f.endsWith('.ts'))) {
	changed.set(f, null); // New file: every line counts.
}

if (changed.size === 0) {
	console.log('lint: no changed src files');
	process.exit(0);
}

let output;
try {
	output = execFileSync('npx', ['xo', '--reporter=json', ...changed.keys()], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env:{...process.env, NODE_OPTIONS: `--require ${shim}`}});
}
catch (error) {
	output = error.stdout; // Xo exits non-zero when it finds anything.
}

let problems = 0;
for (const result of JSON.parse(output.split('\n')[0])) {
	const rel = result.filePath.slice(process.cwd().length + 1);
	const lines = changed.get(rel);
	for (const m of result.messages) {
		if (lines && !lines.has(m.line)) continue;
		problems++;
		console.log(`${rel}:${m.line}:${m.column} ${m.message} (${m.ruleId})`);
	}
}

console.log(`lint: ${problems} problem(s) in changed lines of ${changed.size} file(s)`);
process.exit(problems > 0 ? 1 : 0);
