import { isAbsolute } from "node:path";
import { BUILTIN_COMMANDS } from "../commands/catalog.ts";
import { MAX_TIMEOUT_MS } from "../runtime/timeout.ts";
import type { Response } from "./result.ts";

export const pluginInfoCommand = "boathook:plugins";
export const runtimeConfigCommand = "boathook:config:inspect";
export const shutdownCommand = "boathook:shutdown";
export const instanceCommand = "boathook:instance";

export type Request = {
	cmd: string;
	args: string[];
	cwd?: string;
	tab?: string;
	snapshotId?: string;
	timeout?: number;
	/** An unsupported in-daemon session target, validated by the dispatcher */
	session?: string;
	/** Request JSON output format */
	json?: boolean;
	/** Authentication token for socket security */
	token?: string;
	queueTimeout?: number;
};

export type { CommandFailure } from "@boathook/plugin-sdk";
export type { CommandSuccess, Response } from "./result.ts";

function parseCommonFields(obj: Record<string, unknown>): {
	timeout: number | undefined;
	session: string | undefined;
	json: boolean;
	token: string | undefined;
} {
	const timeout =
		typeof obj.timeout === "number" &&
		Number.isSafeInteger(obj.timeout) &&
		obj.timeout > 0 &&
		obj.timeout <= MAX_TIMEOUT_MS
			? obj.timeout
			: undefined;

	const rawSession =
		typeof obj.session === "string" ? obj.session.trim() : undefined;
	const session = rawSession && rawSession.length > 0 ? rawSession : undefined;

	const json = obj.json === true;

	const rawToken = typeof obj.token === "string" ? obj.token.trim() : undefined;
	const token = rawToken && rawToken.length > 0 ? rawToken : undefined;

	return { timeout, session, json, token };
}

function queueTimeoutField(obj: Record<string, unknown>) {
	const ms = obj.queueTimeout;
	return typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0
		? { queueTimeout: Math.min(ms, MAX_TIMEOUT_MS) }
		: {};
}

function parseCommandRequest(
	obj: Record<string, unknown>,
	extraCommands?: ReadonlySet<string>,
): Request {
	if (typeof obj.cmd !== "string") {
		throw new Error("Missing cmd field");
	}

	if (!Array.isArray(obj.args)) {
		throw new Error("Missing args field");
	}
	if (!obj.args.every((arg) => typeof arg === "string"))
		throw new Error("Command args must be strings");

	const cmd = obj.cmd;
	if (
		cmd !== shutdownCommand &&
		cmd !== instanceCommand &&
		!BUILTIN_COMMANDS.has(cmd) &&
		!extraCommands?.has(cmd)
	) {
		throw new Error(`Unknown command: ${cmd}`);
	}

	const common = parseCommonFields(obj);

	return {
		cmd,
		args: obj.args as string[],
		...(typeof obj.cwd === "string" && isAbsolute(obj.cwd) && { cwd: obj.cwd }),
		...(typeof obj.tab === "string" && { tab: obj.tab }),
		...(typeof obj.snapshotId === "string" && { snapshotId: obj.snapshotId }),
		timeout: common.timeout,
		session: common.session,
		json: common.json,
		token: common.token,
		...queueTimeoutField(obj),
	};
}

export function parseRequest(
	raw: string,
	extraCommands?: ReadonlySet<string>,
): Request {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("Invalid JSON");
	}

	if (typeof parsed !== "object" || parsed === null) {
		throw new Error("Missing cmd field");
	}

	return parseCommandRequest(parsed as Record<string, unknown>, extraCommands);
}

export function serialiseResponse(response: Response): string {
	return `${JSON.stringify(response)}\n`;
}
