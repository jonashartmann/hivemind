import assert from 'node:assert/strict';
import test from 'node:test';
import {roomsHaveTerminalConnection} from '../../src/utils/terminal-connection.ts';

test('returns true when STRUCTURE_TERMINAL_NODE is absent (engine 4.3.4)', () => {
	assert.equal(roomsHaveTerminalConnection('W1N1', 'W2N1'), true);
});

test('delegates to Game.map on engine 4.4.x', () => {
	globalThis.STRUCTURE_TERMINAL_NODE = 'terminalNode';
	globalThis.Game = {map: {hasTerminalConnection: (from, to) => from === 'W1N1' && to === 'W2N1'}};

	assert.equal(roomsHaveTerminalConnection('W1N1', 'W2N1'), true);
	assert.equal(roomsHaveTerminalConnection('W1N1', 'W3N3'), false);
});
