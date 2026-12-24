import { writeSync } from "node:fs";
import { z } from "incur";

// The same schema constrains producers and strips all other fields on export.
const version = z.string().regex(/^\d{1,4}(?:\.\d{1,6}){2,3}$/);
const identity = { ts: z.iso.datetime(), instanceId: z.uuid() };
const command = { ...identity, traceId: z.uuid(), cmd: z.string().max(64) };
export const sessionEvent = z.discriminatedUnion("event", [
	z.object({
		...identity,
		event: z.literal("ready"),
		boathook: version,
		chrome: version.optional(),
		patchright: version,
	}),
	z.object({
		...identity,
		event: z.enum([
			"startup-failed",
			"chrome-disconnected",
			"watchdog",
			"stop-rejected",
		]),
	}),
	z.object({
		...identity,
		event: z.enum(["stopping", "stopped"]),
		reason: z.enum(["request", "idle", "signal", "chrome-disconnected"]),
		ok: z.boolean().optional(),
	}),
	z.object({
		...command,
		event: z.enum([
			"queued",
			"not-started",
			"executing",
			"draining",
			"settled",
		]),
	}),
	z.object({
		...command,
		event: z.literal("response"),
		ok: z.boolean(),
		durationMs: z.int().nonnegative(),
		outcomeUnknown: z.boolean().optional(),
	}),
]);

type Event = z.infer<typeof sessionEvent>;
type Details<T> = T extends Event ? Omit<T, "ts" | "instanceId"> : never;
export function sessionEventData(instanceId: string, details: Details<Event>) {
	return { ts: new Date().toISOString(), instanceId, ...details };
}

// process.exit and SIGKILL do not flush the daemon's async stderr stream.
export function recordFinalEvent(instanceId: string, details: Details<Event>) {
	try {
		writeSync(2, `${JSON.stringify(sessionEventData(instanceId, details))}\n`);
	} catch {
		/* Disk errors must not block shutdown. */
	}
}
