// Single typeof guard so callers don't repeat it on every use site.
export function roomsHaveTerminalConnection(from: string, to: string): boolean {
	if (typeof STRUCTURE_TERMINAL_NODE === 'undefined') return true;
	return Game.map.hasTerminalConnection(from, to);
}
