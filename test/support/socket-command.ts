import { pluginError } from "@boathook/plugin-sdk";
import { commandCall } from "../../packages/core/src/commands/call.ts";
export function socketCall({
	cmd,
	args = [],
	...rest
}: Record<string, unknown>) {
	const name = String(cmd);
	const words = args as string[];
	if (name.startsWith("boathook:")) return { ...rest, command: name };
	if (name.includes(":"))
		return { ...rest, command: `plugin ${name.replaceAll(":", " ")}` };
	if (name === "status" && !words.length) return { ...rest, command: name };
	return { ...rest, ...commandCall([name, ...words]) };
}

import { mkdtempSync } from "node:fs";
import { connect } from "node:net";

export function socketTestDirectory(): string {
	return mkdtempSync("/tmp/boathook-test-");
}

export function sendSocketRequest<T = unknown>(
	socketPath: string,
	payload: Record<string, unknown>,
	timeoutMs = 5_000,
): Promise<T> {
	let call: Record<string, unknown>;
	try {
		call = socketCall(payload);
	} catch (error) {
		return Promise.resolve(pluginError(error) as T);
	}
	return new Promise((resolve, reject) => {
		let settled = false;
		const settle = (fn: () => void) => {
			if (!settled) {
				settled = true;
				fn();
			}
		};

		const client = connect(socketPath, () => {
			client.write(`${JSON.stringify(call)}\n`);
		});

		const timer = setTimeout(() => {
			settle(() => {
				client.destroy();
				reject(
					new Error(
						`Timed out waiting for socket response after ${timeoutMs}ms`,
					),
				);
			});
		}, timeoutMs);

		let buffer = "";
		client.on("data", (chunk) => {
			buffer += chunk.toString();
			const newlineIndex = buffer.indexOf("\n");
			if (newlineIndex === -1) return;
			const line = buffer.slice(0, newlineIndex).trim();
			client.end();
			clearTimeout(timer);
			settle(() => {
				try {
					resolve(JSON.parse(line) as T);
				} catch {
					reject(new Error(`Failed to parse response: ${buffer}`));
				}
			});
		});

		client.on("end", () => {
			clearTimeout(timer);
			if (!settled) {
				settle(() => reject(new Error(`Failed to parse response: ${buffer}`)));
			}
		});

		client.on("error", (err) => {
			clearTimeout(timer);
			settle(() => reject(err));
		});
	});
}
