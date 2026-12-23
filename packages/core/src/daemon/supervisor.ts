import { t } from "@boathook/i18n";
import type { Response } from "../ipc/protocol.ts";
import { Operation, type Work } from "../runtime/operation.ts";
import { CommandTimeout, SessionStop } from "../runtime/timeout.ts";
import type { Reservation } from "./scheduler.ts";

export type CommandExecution = {
	signal: AbortSignal;
	executionDeadline?: number;
	tryRead?: Reservation["tryBorrow"];
};
export type ExecuteCommand = (
	command: string,
	run: (execution: CommandExecution) => Promise<Response>,
	timeout?: number,
) => Promise<Response>;
type Invocation = {
	name: string;
	startedAt: number;
	tab?: string;
	scope: Operation;
};
export class CommandSupervisor {
	private readonly running = new Set<Invocation>();
	constructor(
		private readonly watch?: (deadline: number | undefined) => void,
	) {}

	get activeCommand() {
		let current: Invocation | undefined;
		for (const invocation of this.running) {
			const phase = invocation.scope.status;
			if (!current || phase !== "running") current = invocation;
			if (phase === "draining") break;
		}
		if (!current) return undefined;
		const phase = current.scope.status;
		return {
			command: current.name,
			phase,
			tabId: current.tab,
			elapsedMs: Math.floor(performance.now() - current.startedAt),
		};
	}

	cancelAll() {
		for (const { scope } of this.running) scope.cancel(new SessionStop());
	}

	private publishDeadline() {
		if (!this.watch) return;
		let earliest = Infinity;
		for (const { scope } of this.running)
			earliest = Math.min(earliest, scope.earliest);
		this.watch(earliest === Infinity ? undefined : earliest);
	}

	// An early reply may outlive or precede settlement. The queue joins only
	// the operation. A disconnected client may have no invocation at all.
	start = (
		serve: (execute: ExecuteCommand) => Promise<void>,
		resources: Reservation,
	): Work<void> => {
		const done = Promise.withResolvers<void>();
		let available = true;
		const execute: ExecuteCommand = async (name, run, timeout) => {
			if (!available)
				throw new Error(t("daemon.supervisor.reservationAlreadyUsed"));
			available = false;
			const scope = new Operation(() => this.publishDeadline());
			const invocation = {
				name,
				startedAt: performance.now(),
				tab: resources.tab,
				scope,
			};
			this.running.add(invocation);
			const work = scope.start(
				undefined,
				timeout,
				(signal, executionDeadline) =>
					run({ signal, executionDeadline, tryRead: resources.tryBorrow }),
			);
			done.resolve(
				work.settled.then(() => {
					this.running.delete(invocation);
				}),
			);
			try {
				return await work.result;
			} catch (error) {
				if (!(error instanceof CommandTimeout)) throw error;
				return {
					ok: false,
					code: "COMMAND_OUTCOME_UNKNOWN",
					error: t("daemon.supervisor.commandStartedButResultTimeoutExceeded", {
						ms: error.ms,
					}),
					exitCode: 3,
				};
			}
		};
		const result = Promise.try(serve, execute).finally(() => {
			if (available) {
				available = false;
				done.resolve();
			}
		});
		return { result, settled: done.promise };
	};
}
