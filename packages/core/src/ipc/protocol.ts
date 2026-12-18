import { isAbsolute } from "node:path";
import { t } from "@boathook/i18n";
import { z } from "incur";
import { MAX_TIMEOUT_MS } from "../runtime/timeout.ts";
import type { Response } from "./result.ts";

export const callSchema = z.object({
	command: z
		.string()
		.min(1)
		.regex(/^\S+(?: \S+)*$/),
	input: z
		.record(
			z.string(),
			z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
		)
		.optional(),
});
export const inputHoldId = z.uuid({ version: "v4" });
export const pluginInfoCommand =
	/* i18n-technical: Machine-readable syntax or value */ "boathook:plugins";
export const runtimeConfigCommand =
	/* i18n-technical: Machine-readable syntax or value */ "boathook:config:inspect";
export const shutdownCommand =
	/* i18n-technical: Machine-readable syntax or value */ "boathook:shutdown";
export const idleShutdownCommand =
	/* i18n-technical: Machine-readable syntax or value */ "boathook:shutdown-if-idle";
export const instanceCommand =
	/* i18n-technical: Machine-readable syntax or value */ "boathook:instance";
export const shutdownReceiptSchema = z.object({
	checkpoint: z.enum(["saved", "retained"]),
});
export const shutdownFailureSchema = shutdownReceiptSchema.extend({
	issues: z
		.array(
			z.object({
				code: z.literal("PLUGIN_DISPOSE_FAILED"),
				plugin: z.string(),
				scope: z.enum(["page", "context"]),
				tab: z.string().optional(),
			}),
		)
		.min(1),
});
export type ShutdownFailure = z.infer<typeof shutdownFailureSchema>;
export type ShutdownReceipt = z.infer<typeof shutdownReceiptSchema>;

export type CommandFields = {
	args: Record<string, unknown>;
	options: Record<string, unknown>;
};
export type Request = {
	fields?: CommandFields;
	cmd: string;
	args: string[];
	cwd?: string;
	tab?: string;
	snapshotId?: string;
	inputHold?: string;
	observe?: boolean;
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

export type WireRequest = Omit<Request, "cmd" | "args" | "fields"> &
	z.infer<typeof callSchema> & { language?: "en" | "zh-CN" };
function parseCommandRequest(obj: Record<string, unknown>): WireRequest {
	const call = callSchema.safeParse(obj);
	if (
		!call.success ||
		"cmd" in obj ||
		"args" in obj ||
		("observe" in obj && typeof obj.observe !== "boolean") ||
		("inputHold" in obj && !inputHoldId.safeParse(obj.inputHold).success)
	)
		throw new Error(t("ipc.protocol.expectedCommandPathAndNamedInput"));
	const common = parseCommonFields(obj);
	return {
		...call.data,
		...((obj.language === "en" || obj.language === "zh-CN") && {
			language: obj.language,
		}),
		...(obj.observe === true && { observe: true }),
		...(typeof obj.cwd === "string" && isAbsolute(obj.cwd) && { cwd: obj.cwd }),
		...(typeof obj.tab === "string" && { tab: obj.tab }),
		...(typeof obj.inputHold === "string" && { inputHold: obj.inputHold }),
		...(typeof obj.snapshotId === "string" && { snapshotId: obj.snapshotId }),
		timeout: common.timeout,
		session: common.session,
		json: common.json,
		token: common.token,
		...queueTimeoutField(obj),
	};
}

export function parseRequest(raw: string): WireRequest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(t("ipc.protocol.invalidJson"));
	}

	if (typeof parsed !== "object" || parsed === null) {
		throw new Error(t("ipc.protocol.missingCommandField"));
	}

	return parseCommandRequest(parsed as Record<string, unknown>);
}

export function serialiseResponse(response: Response): string {
	return `${JSON.stringify(response)}\n`;
}
