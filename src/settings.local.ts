// Our bot's settings overrides (see settings.local.example.ts). Committed in this fork so every
// worktree and release build runs the same configuration.

// Rooms we do not remote-mine or expand into (hivemind-queue#23, #37).
const avoidRooms = new Set(['E52S44', 'E52S46']);
const allowRoom = (roomName: string) => !avoidRooms.has(roomName);

const settings: Partial<SettingsObject> = {
	remoteMiningCheckInterval: 50,
	disableMapVisuals: true,
	disableRoomVisuals: true,
	visualizeRemoteMines: false,
	visualizeCreepMovement: false,
	visualizeSpawnQueue: false,
	maxRoomPrioritizationCpuPerTick: 10,
	maxExpansionCpuPerTick: 10,
	remoteMineRoomFilter: allowRoom,
	expansionRoomFilter: allowRoom,
};

export default settings;
