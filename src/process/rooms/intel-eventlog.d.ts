export declare function applyEventLogToEnemies(
	enemies: {safe: boolean; expires?: number},
	eventLog: Array<{event: number; objectId: string; data?: unknown}>,
	getObjectById: (id: string) => {body?: unknown[]; my?: boolean; owner?: {username: string}} | null | undefined,
	isAlly: (username: string) => boolean,
	now: number
): void;
