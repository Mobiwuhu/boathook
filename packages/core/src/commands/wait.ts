import { setTimeout as sleep } from "node:timers/promises";
import { callerPath, isCommandError } from "@boathook/plugin-sdk";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { z } from "incur";
import { errors } from "playwright";
import { requireLiveDocument } from "../browser/document.ts";
import {
	requireAttachedRef,
	requireCurrentRefs,
	targetLocator,
} from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { browserTimeout, MAX_TIMEOUT_MS } from "../runtime/timeout.ts";
import { downloadOptions } from "./download.ts";

const POLL_MS = 100;
const textValue = z.string().min(1).optional();
export const waitArguments = z.object({ target: textValue });
export const waitOptions = downloadOptions.extend({
	download: callerPath().optional().meta({
		implicitValue: "",
		callerPath: true,
		description: "Claim a download in this tab, optionally saving to a path",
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
			error:
				"Provide exactly one selector, duration, --text, --url, --load, or --fn.",
		};
	const numeric = operand !== undefined && /^[+-]?\d+(?:\.\d+)?$/.test(operand);
	if (state && (operand === undefined || numeric))
		return { error: "--state requires a selector or element reference." };
	if (urlMatch && url === undefined)
		return { error: "--url-match requires --url." };
	if (operand !== undefined && !operand.trim())
		return { error: "Provide a non-empty selector or duration." };
	if (fn !== undefined && !fn.trim())
		return { error: "Provide a non-empty JavaScript expression." };
	if (numeric) {
		const duration = Number(operand);
		if (!/^[0-9]+$/.test(operand) || duration > MAX_TIMEOUT_MS)
			return {
				error: `Duration must be a whole number from 0 to ${MAX_TIMEOUT_MS} milliseconds.`,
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
	budgetMs: number,
	signal?: AbortSignal,
	json = false,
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
		json ? jsonResponse(data) : { ok: true, data: message };
	const timedOut = (condition: string): Response => ({
		ok: false,
		code: "WAIT_TIMEOUT",
		exitCode: 3,
		error: `Timed out waiting for ${condition}`,
	});
	// Leave time for the daemon to report a condition timeout before the enclosing
	// execution deadline. Short browser waits let cancellation stop polling.
	const remaining = browserTimeout(performance.now() + budgetMs);
	const deadline = performance.now() + remaining;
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
			await sleep(timeout, undefined, { signal });
		}
	};

	try {
		signal?.throwIfAborted();
		if (condition.duration !== undefined) {
			const ms = condition.duration;
			if (ms >= budgetMs) {
				await sleep(Math.max(1, Math.floor(remaining)), undefined, { signal });
				return timedOut(`a ${ms}ms delay`);
			}
			await sleep(ms, undefined, { signal });
			return success(`Waited ${ms}ms`, { waited: "timeout", ms });
		}
		if (operand !== undefined) {
			const selector = operand;
			const expected = state ?? "visible";
			const isRef = selector.startsWith("@");
			let checkRef = isRef;
			const description = `element "${selector}" to become ${expected}`;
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
				await locator.waitFor({
					state: expected,
					timeout: Math.min(timeout, left),
				});
				requireLiveDocument(root);
				if (isRef) await requireCurrentRefs();
				return success(`Element "${selector}" is ${expected}`, {
					waited: "selector",
					selector,
					state: expected,
				});
			});
		}
		if (load) {
			return await poll(`load state ${load}`, async (timeout) => {
				await target().waitForLoadState(load, { timeout });
				return success(`Reached load state ${load}`, { state: load });
			});
		}
		if (url !== undefined) {
			const pattern = url;
			const match = urlMatch ?? (pattern.includes("*") ? "glob" : "substring");
			const { regex } = condition;
			return await poll(`URL to match "${pattern}" (${match})`, async () => {
				const actual = target().url();
				const matched = regex
					? regex.test(actual)
					: match === "glob"
						? matchesGlob(actual, pattern)
						: actual.includes(pattern);
				if (matched) return success(actual, { url: actual });
			});
		}
		if (text !== undefined) {
			return await poll(`page text to contain "${text}"`, async (timeout) => {
				const body = await target().innerText("body", { timeout });
				if (body.includes(text))
					return success(`Page contains "${text}"`, { waited: "text", text });
			});
		}
		return await poll(
			"JavaScript expression to become truthy",
			async (timeout) => {
				// Anchor evaluation to the selected document even while a subframe's
				// initial main-world context is being reported by Chrome.
				const result = await target()
					.locator(":root")
					.evaluate(
						(root, source) => {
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
										error:
											"--fn requires a synchronous expression. Check a page value that records async completion.",
									};
								}
								return !!value;
							} catch (error) {
								return { error: String(error) };
							}
						},
						fn,
						{ timeout },
						false,
					);
				if (typeof result === "object")
					return {
						ok: false,
						code: "WAIT_EXPRESSION_ERROR",
						error: result.error,
					};
				if (result)
					return success("JavaScript expression is truthy", { result: true });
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
			error: "Wait cancelled.",
		};
	}
}
