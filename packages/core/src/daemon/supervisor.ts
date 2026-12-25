import { t } from "@boathook/i18n";
import type { Response } from "../ipc/protocol.ts";
import { Operation, type Work } from "../runtime/operation.ts";
import {
	CommandTimeout,
	type ExecutionScope,
	SessionStop,
} from "../runtime/timeout.ts";
import type { Reservation } from "./scheduler.ts";

export type CommandExecution = ExecutionScope & {
	signal: AbortSignal;
	tryRead?: Reservation["tryBorrow"];
};
export type ExecuteCommand = (
	command: string,
	run: (execution: CommandExecution) => Promise<Response>,
	timeout?: number,
	onCleanup?: (phase: "draining" | "settled") => void,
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

	get activity() {
		const now = performance.now();
		const running = Array.from(
			this.running,
			({ name, scope, tab, startedAt }) => ({
				command: name,
				phase: scope.status,
				tabId: tab,
				elapsedMs: Math.floor(now - startedAt),
			}),
		);
		const activeCommand =
			running.find((entry) => entry.phase === "draining") ?? running[0];
		return { running, activeCommand };
	}
	get activeCommand() {
		return this.activity.activeCommand;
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
		const execute: ExecuteCommand = async (name, run, timeout, onCleanup) => {
			if (!available)
				throw new Error(t("daemon.supervisor.reservationAlreadyUsed"));
			available = false;
			let draining = false;
			const scope = new Operation(() => {
				this.publishDeadline();
				if (!draining && scope.status === "draining") {
					draining = true;
					onCleanup?.("draining");
				}
			});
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
					if (draining) onCleanup?.("settled");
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
