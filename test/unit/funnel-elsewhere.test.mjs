import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import {roomsHaveTerminalConnection} from '../../src/utils/terminal-connection.ts';

globalThis.Game = {map: {hasTerminalConnection: (from, to) => from === 'connected' && to === 'target'}};

const source = readFileSync(new URL('../../src/empire/funnel-manager.ts', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
const stubs = {
	'utils/container': {default: {get: () => ({})}},
	'utils/terminal-connection': {roomsHaveTerminalConnection},
};
const module = {exports: {}};
new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);

function isFunnelingElsewhere(roomName, {funneled = ['target'], terminal = {}} = {}) {
	const funnelManager = new module.exports.default();
	funnelManager.getRoomsToFunnel = () => funneled;
	return funnelManager.isFunnelingElsewhere({name: roomName, terminal});
}

test('only rooms that can send to a funneled room are funneling elsewhere', () => {
	globalThis.STRUCTURE_TERMINAL_NODE = 'terminalNode';
	assert.equal(isFunnelingElsewhere('connected'), true);
	assert.equal(isFunnelingElsewhere('connected', {funneled: ['unreachable', 'target']}), true);
	assert.equal(isFunnelingElsewhere('unconnected'), false);
	assert.equal(isFunnelingElsewhere('target'), false);
	assert.equal(isFunnelingElsewhere('connected', {terminal: null}), false);
	assert.equal(isFunnelingElsewhere('connected', {funneled: []}), false);
});

test('without terminal connections any other terminal room is funneling elsewhere', () => {
	delete globalThis.STRUCTURE_TERMINAL_NODE;
	assert.equal(isFunnelingElsewhere('unconnected'), true);
	assert.equal(isFunnelingElsewhere('target'), false);
});
