// Our bot's settings overrides (see settings.local.example.ts). Committed in this fork so every
// worktree and release build runs the same configuration.
const settings: Partial<SettingsObject> = {
	remoteMiningCheckInterval: 50,
};

export default settings;
