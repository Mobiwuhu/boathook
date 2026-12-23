import { getLanguage, t } from "@boathook/i18n";
import { pluginError } from "@boathook/plugin-sdk";
import type {
	openScriptChannel,
	WireMessage,
} from "../browser/script-channel.ts";
import type { Response } from "../ipc/result.ts";
import { compiledExecutable } from "../runtime/executables.ts";
import { createLogger } from "../runtime/logger.ts";
import { CommandTimeout } from "../runtime/timeout.ts";

export type Script =
	| { expression: string[] }
	| ({ args: { file: string; args?: string[] } } & (
			| { input: unknown }
			| { inputFile: string }
	  ));
export type ToScript =
	| { message: unknown }
	| { abort: true }
	| { guid: string; language: string; script: Script };
export type FromScript = { message: WireMessage } | { result: Response };

// The Worker and its driver channel are unique to this invocation. Never
// hand a late result or a queued action to the next owner of this tab.
export async function runScript(
	script: Script,
	open: (
		send: (message: unknown) => void,
	) => ReturnType<typeof openScriptChannel>,
	signal: AbortSignal,
	tabId: string,
	disconnected?: AbortSignal,
): Promise<Response> {
	signal.throwIfAborted();
	disconnected?.throwIfAborted();
	const worker = new Worker(
		compiledExecutable
			? "/$bunfs/root/script-worker.js"
			: new URL("./script-worker.ts", import.meta.url),
		{ smol: true },
	);
	const { promise, resolve, reject } = Promise.withResolvers<Response>();
	const { port1: port, port2: remote } = new MessageChannel();
	const send = (data: ToScript) => port.postMessage(data);
	const logger = createLogger();
	const invocation = crypto.randomUUID();
	const started = performance.now();
	const recordPhase = (
		phase: "started" | "finished" | "cancelled" | "disconnected" | "exited",
	) =>
		logger.debug(t("commands.run.scriptWorker"), {
			invocation,
			tabId,
			phase,
			elapsedMs: Math.round(performance.now() - started),
		});
	worker.addEventListener("close", () => recordPhase("exited"), { once: true });
	let channel: ReturnType<typeof openScriptChannel> | undefined;
	const stop = () => reject(disconnected?.reason ?? signal.reason);
	const abort = () => {
		// An explicit session stop has a separate, bounded graceful drain.
		if (signal.reason instanceof CommandTimeout) stop();
		else send({ abort: true });
	};
	const fail = () => reject(new Error(t("commands.run.workerExited")));
	try {
		worker.onerror = (event) => {
			event.preventDefault();
			reject(
				new Error(
					event.error instanceof Error
						? event.error.message
						: t("commands.run.workerExited"),
				),
			);
		};
		port.onmessageerror = fail;
		worker.addEventListener("close", fail, { once: true });
		port.onmessage = ({ data }: MessageEvent<FromScript>) => {
			if (
				!channel ||
				(signal.aborted && signal.reason instanceof CommandTimeout) ||
				disconnected?.aborted
			)
				return;
			if ("result" in data) resolve(data.result);
			else if (!signal.aborted)
				void channel.dispatch(data.message).catch(reject);
		};
		// User modules can use global postMessage without writing to the driver port.
		recordPhase("started");
		worker.postMessage(remote, [remote]);
		channel = open((message) => send({ message }));
		signal.addEventListener("abort", abort, { once: true });
		disconnected?.addEventListener("abort", stop, { once: true });
		send({ script, guid: channel.guid, language: getLanguage() });
		return await promise;
	} catch (error) {
		return pluginError(error);
	} finally {
		worker.removeEventListener("close", fail);
		port.onmessageerror = null;
		signal.removeEventListener("abort", abort);
		disconnected?.removeEventListener("abort", stop);
		port.onmessage = null;
		port.close();
		recordPhase(
			disconnected?.aborted
				? "disconnected"
				: signal.aborted
					? "cancelled"
					: "finished",
		);
		worker.terminate();
		channel?.dispose();
	}
}
