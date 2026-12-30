import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import test from 'node:test';
import {selectScenarios} from '../../scripts/select-scenarios.mjs';

const {scripts} = JSON.parse(readFileSync(new URL('../scenario/package.json', import.meta.url), 'utf8'));
const all = scripts.test.split(' && ');
const base = ['node run.js', 'node movement.js'];
const attacks = ['node boosted-attack.js', 'node boosted-attack.js weak', 'node boosted-attack.js cooldown'];
const select = (...changed) => selectScenarios(scripts.test, changed);

test('the suite only names scenarios that exist', () => {
	for (const command of all) assert.ok(existsSync(new URL(`../scenario/${command.split(' ')[1]}`, import.meta.url)), command);
});

test('master and changes to shared parts run everything', () => {
	assert.deepEqual(select(), all);
	for (const file of ['package-lock.json', 'scripts/validate.mjs', 'src/main.ts', 'src/settings.default.ts', 'test/scenario/package.json']) {
		assert.deepEqual(select('README.md', file), all, file);
	}
});

test('any other code change runs the base only', () => {
	for (const file of ['src/prototype/creep.movement.ts', 'src/spawn-role/upgrader.ts', 'src/new-file.ts']) {
		const selected = select(file);
		for (const command of base) assert.ok(selected.includes(command), `${file}: ${command}`);
		assert.ok(!selected.some(command => attacks.includes(command) || command.startsWith('node raid.js')), file);
	}
});

test('an area adds its scenarios to the base', () => {
	const defense = select('src/room-defense.ts');
	for (const command of [...base, ...attacks]) assert.ok(defense.includes(command), command);
	assert.ok(!defense.includes('node raid.js'));

	const raid = select('src/process/strategy/raid.ts');
	for (const command of [...base, 'node raid.js']) assert.ok(raid.includes(command), command);
	assert.ok(!raid.includes(attacks[0]));

	const recovery = 'node spawn-recovery.js';
	for (const file of ['src/spawn-manager.ts', 'src/role/transporter.ts', 'src/dispatcher/resource-source/drop.ts']) assert.ok(select(file).includes(recovery), file);
	assert.ok(!select('src/prototype/creep.movement.ts').includes(recovery));

	const stuck = 'node stuck.js';
	for (const file of ['utils/creep-progress', 'utils/avoided-targets', 'creep/traffic-manager', 'prototype/creep.movement', 'creep-manager', 'dispatcher/dispatcher', 'role/builder.remote', 'role/transporter']) {
		assert.ok(select(`src/${file}.ts`).includes(stuck), file);
	}

	assert.ok(!select('src/room-defense.ts').includes(stuck));
});

test('a changed scenario runs itself, docs and unit tests run none', () => {
	assert.deepEqual(select('test/scenario/raid.js'), ['node raid.js']);
	assert.deepEqual(select('CLAUDE.md', 'test/unit/safe-mode.test.mjs', '.github/workflows/nodejs.yml'), []);
});
