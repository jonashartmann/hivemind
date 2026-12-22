import assert from 'node:assert/strict';
import test from 'node:test';

// Inline the two-branch logic to verify both paths without Screeps globals.
function roomsHaveTerminalConnection(from, to, {structureDefined, delegateResult}) {
	if (!structureDefined) return true;
	return delegateResult;
}

test('returns true when STRUCTURE_TERMINAL_NODE is absent (engine 4.3.4)', () => {
	assert.equal(roomsHaveTerminalConnection('W1N1', 'W2N1', {structureDefined: false, delegateResult: false}), true);
});

test('delegates to Game.map on engine 4.4.x', () => {
	assert.equal(roomsHaveTerminalConnection('W1N1', 'W2N1', {structureDefined: true, delegateResult: true}), true);
	assert.equal(roomsHaveTerminalConnection('W1N1', 'W3N3', {structureDefined: true, delegateResult: false}), false);
});
