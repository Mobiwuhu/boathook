export type ActionTiming = Readonly<{ startedAt: number; completedAt: number }>;
export type ActionCompleted = ActionTiming &
	Readonly<{ traceId: string; cmd: string }>;
export type ActionSink = (event: ActionCompleted) => void;
