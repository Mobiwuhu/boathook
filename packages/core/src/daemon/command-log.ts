import { randomUUID } from "node:crypto";
import { t } from "@boathook/i18n";
import type { ActionContext } from "../commands/definitions/definition.ts";
import type { Response } from "../ipc/result.ts";
import type { ActionSink, ActionTiming } from "../runtime/action.ts";
import type { createLogger } from "../runtime/logger.ts";
import { sessionEventData } from "../session/events.ts";

type ActionObserver = (context: ActionContext) => ActionSink | undefined;

// One trace spans the queue and the operation, even when cleanup outlives the reply.
export function commandLogger(
	logger: ReturnType<typeof createLogger>,
	instanceId: string,
	observers: readonly ActionObserver[],
) {
	const slowCommandMs = Number.parseInt(
		process.env.BOATHOOK_SLOW_COMMAND_MS ?? "750",
		10,
	);
	return (command: string) => {
		const trace = {
			traceId: randomUUID(),
			cmd: command.includes(":") ? "plugin" : command,
		};
		let started = false;
		function phase(
			event: "queued" | "not-started" | "executing" | "draining" | "settled",
		) {
			logger.info(
				t("daemon.execute.commandPhase"),
				sessionEventData(instanceId, { ...trace, event }),
			);
		}
		phase("queued");
		return {
			bindAction(context: ActionContext) {
				const sinks: ActionSink[] = [];
				for (const bind of observers) {
					try {
						const sink = bind(context);
						if (sink) sinks.push(sink);
					} catch {
						// A failed subscription must not block the action or other observers.
					}
				}
				return ({ startedAt, completedAt }: ActionTiming) => {
					const event = Object.freeze({ ...trace, startedAt, completedAt });
					logger.event(
						/* i18n-technical: Structured event key */ "action.completed",
						{
							instanceId,
							...trace,
							durationMs: Math.round(completedAt - startedAt),
						},
						sinks.map((sink) => () => sink(event)),
					);
				};
			},
			notStarted() {
				if (!started) phase("not-started");
			},
			cleanup: (event: "draining" | "settled") => phase(event),
			start() {
				started = true;
				const startedAt = performance.now();
				const startCpu = process.cpuUsage();
				phase("executing");
				return (response: Response) => {
					const durationMs = Math.round(performance.now() - startedAt);
					if (durationMs >= slowCommandMs) {
						const cpuDelta = process.cpuUsage(startCpu);
						const mem = process.memoryUsage();
						logger.warn(t("daemon.execute.slowCommandProfiled"), {
							...trace,
							instanceId,
							durationMs,
							cpuUserMicros: cpuDelta.user,
							cpuSystemMicros: cpuDelta.system,
							rssMb: Math.round(mem.rss / 1024 / 1024),
							heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
						});
					}
					logger.info(
						t("daemon.execute.commandResponse"),
						sessionEventData(instanceId, {
							...trace,
							event: "response",
							ok: response.ok,
							durationMs,
							...(!response.ok &&
								response.code === "COMMAND_OUTCOME_UNKNOWN" && {
									outcomeUnknown: true,
								}),
						}),
					);
					return response;
				};
			},
		};
	};
}
