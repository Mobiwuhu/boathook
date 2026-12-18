import { connect } from "node:net";
import { getLanguage, t } from "@boathook/i18n";
import type { Response } from "./protocol.ts";

export const probeTimeoutMs = 2_000;

function noListener(error: NodeJS.ErrnoException): boolean {
	return error.code === "ECONNREFUSED" || error.code === "ENOENT";
}

/** Even a daemon that is starting, busy or draining keeps its socket bound. */
export function socketListening(path: string): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const client = connect(path);
		client.once("connect", () => {
			client.destroy();
			resolve(true);
		});
		client.once("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ECONNRESET") resolve(true);
			else if (noListener(error)) resolve(false);
			else reject(error);
		});
		client.setTimeout(probeTimeoutMs, () => {
			client.destroy(new Error(t("ipc.client.daemonSocketProbeTimedOut")));
		});
	});
}

export function sendPayload(
	socketPath: string,
	payload: Record<string, unknown>,
	waitMs?: number,
): Promise<Response> {
	const language = getLanguage();
	return new Promise((resolve, reject) => {
		let settled = false;
		const settle = (fn: () => void) => {
			if (!settled) {
				settled = true;
				fn();
			}
		};

		const client = connect(socketPath, () => {
			client.write(`${JSON.stringify({ ...payload, language })}\n`);
		});

		client.setEncoding("utf8");
		if (waitMs) {
			client.setTimeout(waitMs, () => {
				settle(() => reject(new Error("DAEMON_TIMEOUT")));
				client.destroy();
			});
		}

		let buffer = "";
		client.on("data", (chunk) => {
			buffer += chunk.toString();
			const newlineIndex = buffer.indexOf("\n");
			if (newlineIndex === -1) return;
			const line = buffer.slice(0, newlineIndex).trim();
			client.end();
			settle(() => {
				try {
					resolve(JSON.parse(line));
				} catch {
					reject(new Error(t("ipc.client.failedParseDaemonResponse")));
				}
			});
		});
		client.on("end", () => {
			if (!settled) {
				settle(() =>
					reject(new Error(t("ipc.client.failedParseDaemonResponse"))),
				);
			}
		});
		client.on("error", (err) => {
			settle(() => {
				if (noListener(err)) {
					reject(new Error("DAEMON_NOT_RUNNING"));
				} else {
					reject(new Error(t("ipc.client.daemonConnectionLost")));
				}
			});
		});
	});
}
