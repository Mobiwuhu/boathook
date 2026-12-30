import { setTimeout as sleep } from "node:timers/promises";
import { t } from "@boathook/i18n";
import { callerPath, isCommandError } from "@boathook/plugin-sdk";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { errors } from "playwright";
import { z } from "zod";
import { requireLiveDocument } from "../browser/document.ts";
import { driverOptions } from "../browser/driver.ts";
import {
	requireAttachedRef,
	requireCurrentRefs,
	targetLocator,
} from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import {
	type ExecutionScope,
	MAX_TIMEOUT_MS,
	remainingMs,
	stepSignal,
	stepTimeout,
	waitForResult,
} from "../runtime/timeout.ts";
import { downloadOptions } from "./download.ts";

const POLL_MS = 100;
const textValue = z.string().min(1).optional();
export const waitArguments = z.object({ target: textValue });
export const waitOptions = downloadOptions.extend({
	download: callerPath()
		.optional()
		.meta({
			implicitValue: "",
			callerPath: true,
			description: t("commands.wait.claimDownloadInThisTabOptionally"),
		}),
	state: z.enum(["visible", "hidden", "attached", "detached"]).optional(),
	text: textValue,
	url: textValue,
	urlMatch: z.enum(["glob", "substring", "regex"]).optional(),
	load: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
	fn: textValue,
});

type Options = z.infer<typeof waitOptions>;

// A wildcard spans any URL characters. The beginning and end are anchored
// unless a wildcard occurs there. Match segments without regex backtracking.
function matchesGlob(url: string, glob: string): boolean {
	const parts = glob.split("*");
	const first = parts.shift() ?? "";
	const last = parts.pop() ?? "";
	if (!glob.includes("*")) return url === first;
	if (!url.startsWith(first) || !url.endsWith(last)) return false;
	let offset = first.length;
	const end = url.length - last.length;
	for (const part of parts) {
		const index = url.indexOf(part, offset);
		if (index < 0) return false;
		offset = index + part.length;
	}
	return offset <= end;
}

export function parseWaitCondition(
	operand: string | undefined,
	{ state, text, url, urlMatch, load, fn }: Options,
): { duration?: number; regex?: RegExp } | { error: string } {
	if (
		[operand, text, url, load, fn].filter((value) => value !== undefined)
			.length !== 1
	)
		return {
			error: t("commands.wait.provideExactlyOneSelectorDurationText"),
		};
	const numeric = operand !== undefined && /^[+-]?\d+(?:\.\d+)?$/.test(operand);
	if (state && (operand === undefined || numeric))
		return {
			error: t("commands.wait.stateRequiresSelectorOrElementReference"),
		};
	if (urlMatch && url === undefined)
		return { error: t("commands.wait.urlMatchRequiresUrl") };
	if (operand !== undefined && !operand.trim())
		return { error: t("commands.wait.provideNonEmptySelectorOrDuration") };
	if (fn !== undefined && !fn.trim())
		return { error: t("commands.wait.provideNonEmptyJavascriptExpression") };
	if (numeric) {
		const duration = Number(operand);
		if (!/^[0-9]+$/.test(operand) || duration > MAX_TIMEOUT_MS)
			return {
				error: t("commands.wait.durationMustBeWholeNumberFrom", {
					MAX_TIMEOUT_MS,
				}),
			};
		return { duration };
	}
	if (url !== undefined && urlMatch === "regex") {
		try {
			return { regex: compileSafePattern(url) };
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
	}
	return {};
}

export async function handleWait(
	target: () => DocumentRoot,
	operand: string | undefined,
	options: Options,
	{ executionDeadline, signal }: ExecutionScope,
	request: { readonly json?: boolean } = {},
	condition = parseWaitCondition(operand, options),
): Promise<Response> {
	const { state, text, url, urlMatch, load, fn } = options;
	if ("error" in condition)
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: condition.error,
		};

	const success = (message: string, data: object): Response =>
		request.json ? jsonResponse(data) : { ok: true, data: message };
	const timedOut = (condition: string): Response => ({
		ok: false,
		code: "WAIT_TIMEOUT",
		exitCode: 3,
		error: t("commands.wait.timedOutWaiting", { condition }),
	});
	// Leave time for the daemon to report a condition timeout before the enclosing
	// execution deadline. Short browser waits let cancellation stop polling.
	const now = performance.now();
	const remaining = stepTimeout(executionDeadline);
	const deadline = now + remaining;
	const poll = async (
		condition: string,
		test: (timeout: number) => Promise<Response | undefined>,
	) => {
		while (true) {
			signal?.throwIfAborted();
			const left = deadline - performance.now();
			if (left <= 0) return timedOut(condition);
			const timeout = Math.max(1, Math.floor(Math.min(POLL_MS, left)));
			try {
				const result = await test(timeout);
				signal?.throwIfAborted();
				if (result) return result;
			} catch (error) {
				if (!(error instanceof errors.TimeoutError)) throw error;
				continue;
			}
			// A false probe can consume the remaining polling budget in Chrome.
			const pause = Math.min(timeout, deadline - performance.now());
			if (pause <= 0) return timedOut(condition);
			await sleep(pause, undefined, { signal });
		}
	};

	try {
		signal?.throwIfAborted();
		if (condition.duration !== undefined) {
			const ms = condition.duration;
			if (ms >= remainingMs(executionDeadline)) {
				await sleep(Math.max(1, Math.floor(remaining)), undefined, { signal });
				return timedOut(t("commands.wait.msDelay", { ms }));
			}
			await sleep(ms, undefined, { signal });
			return success(t("commands.wait.waitedMs", { ms }), {
				waited: "timeout",
				ms,
			});
		}
		if (operand !== undefined) {
			// A blocked renderer can deliver the last locator timeout after the
			// command deadline. Bound the whole read locally, never replay a probe.
			const limit = stepSignal({ executionDeadline, signal });
			const selector = operand;
			const expected = state ?? "visible";
			const isRef = selector.startsWith("@");
			let checkRef = isRef;
			const description = t("commands.wait.elementBecome", {
				selector,
				expected,
			});
			return await poll(description, async (timeout) => {
				const root = target();
				if (isRef) await requireCurrentRefs();
				const locator = targetLocator(root, selector);
				// A ref must identify an attached node when the wait starts.
				// That node may then detach while a negative wait is in progress.
				if (checkRef) {
					requireAttachedRef(await locator.count());
					checkRef = false;
				}
				signal?.throwIfAborted();
				const left = Math.floor(deadline - performance.now());
				if (left <= 0) return timedOut(description);
				try {
					await waitForResult(
						limit,
						locator.waitFor({
							state: expected,
							...driverOptions(Math.min(timeout, left)),
						}),
					);
				} catch (error) {
					signal?.throwIfAborted();
					if (limit.aborted) return timedOut(description);
					throw error;
				}
				requireLiveDocument(root);
				if (isRef) await requireCurrentRefs();
				return success(
					t("commands.wait.elementReachedState", { selector, expected }),
					{
						waited: "selector",
						selector,
						state: expected,
					},
				);
			});
		}
		if (load) {
			return await poll(
				t("commands.wait.loadState", { load }),
				async (timeout) => {
					await target().waitForLoadState(load, driverOptions(timeout));
					return success(t("commands.wait.reachedLoadState", { load }), {
						state: load,
					});
				},
			);
		}
		if (url !== undefined) {
			const pattern = url;
			const match = urlMatch ?? (pattern.includes("*") ? "glob" : "substring");
			const { regex } = condition;
			return await poll(
				t("commands.wait.urlMatch", { pattern, match }),
				async () => {
					const actual = target().url();
					const matched = regex
						? regex.test(actual)
						: match === "glob"
							? matchesGlob(actual, pattern)
							: actual.includes(pattern);
					if (matched) return success(actual, { url: actual });
				},
			);
		}
		if (text !== undefined) {
			return await poll(
				t("commands.wait.pageTextContain", { text }),
				async (timeout) => {
					const body = await target().innerText("body", driverOptions(timeout));
					if (body.includes(text))
						return success(t("commands.wait.pageContains", { text }), {
							waited: "text",
							text,
						});
				},
			);
		}
		return await poll(
			t("commands.wait.javascriptExpressionBecomeTruthy"),
			async (timeout) => {
				// Anchor evaluation to the selected document even while a subframe's
				// initial main-world context is being reported by Chrome.
				const result = await target()
					.locator(":root")
					.evaluate(
						(root, { source, synchronousExpressionRequired }) => {
							const view = root.ownerDocument.defaultView as
								| (Window & typeof globalThis)
								| null;
							if (!view) return false;
							try {
								const value: unknown = view.eval(`(\n${source}\n)`);
								if (
									value != null &&
									typeof (value as PromiseLike<unknown>).then === "function"
								) {
									// Consume rejection without awaiting a potentially pending condition.
									void Promise.resolve(value).catch(() => {});
									return {
										error: synchronousExpressionRequired,
									};
								}
								return !!value;
							} catch (error) {
								return { error: String(error) };
							}
						},
						{
							source: fn,
							synchronousExpressionRequired: t(
								"commands.wait.synchronousExpressionRequired",
							),
						},
						{ ...driverOptions(timeout), isolatedContext: false },
					);
				if (typeof result === "object")
					return {
						ok: false,
						code: "WAIT_EXPRESSION_ERROR",
						error: result.error,
					};
				if (result)
					return success(t("commands.wait.javascriptExpressionTruthy"), {
						result: true,
					});
			},
		);
	} catch (error) {
		if (!signal?.aborted) {
			if (isCommandError(error) && error.code === "STALE_REF")
				return { ok: false, code: error.code, error: error.message };
			throw error;
		}
		return {
			ok: false,
			code: "WAIT_CANCELLED",
			exitCode: 3,
			error: t("commands.wait.waitCancelled"),
		};
	}
}
