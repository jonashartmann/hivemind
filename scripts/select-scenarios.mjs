// Decides which scenarios a change needs. The full list is the `test` script in test/scenario/package.json,
// which CI runs as a whole.

// Scenarios for one area only. All others are the base and run on every code change.
const areas = {
	'boosted-attack.js': /defen[cs]e|safe-?mode|brawler|guardian|combat|intel|provocation|safe-room|role\/builder|spawn-role\/builder|room-manager/,
	'raid.js': /raid|squad|combat|brawler/,
	'spawn-recovery.js': /spawn|energy|transporter|harvester|dispatcher|manager\.source|room\.resources|bay/,
	'stuck.js': /creep-progress|avoided-targets|traffic-manager|creep\.movement|creep-manager|dispatcher|role\/(builder\.remote|transporter)/,
};

// Changes that can affect any scenario.
const everything = /^(package(-lock)?\.json|tsconfig\.json|rollup\.config\.js|scripts\/|test\/scenario\/package(-lock)?\.json|src\/(main|settings[^/]*)\.ts)/;

/**
 * @param {string} suite Commands joined by `&&`.
 * @param {string[]} changed Paths changed since master. None means we are on master: run everything.
 * @return {string[]} The commands to run.
 */
export function selectScenarios(suite, changed) {
	const commands = suite.split('&&').map(command => command.trim());
	if (changed.length === 0 || changed.some(file => everything.test(file))) return commands;

	const code = changed.filter(file => file.startsWith('src/'));
	return commands.filter(command => {
		const script = command.split(' ')[1];
		if (changed.includes(`test/scenario/${script}`)) return true;

		return code.some(file => !areas[script] || areas[script].test(file));
	});
}
