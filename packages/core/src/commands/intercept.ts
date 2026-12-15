import type { Page, Route } from "playwright";
import type { TabState } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { resourceTypes } from "./network.ts";

function invalid(error: string): Response {
	return { ok: false, code: "INVALID_ARGUMENTS", exitCode: 2, error };
}

type Interception = Pick<TabState, "interceptState"> & { page: Page };

async function addRule(
	{ page, interceptState: rules }: Interception,
	pattern: string,
	args: string[],
): Promise<Response> {
	const flags = new Map<string, string>();
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		if (flag) flags.set(flag, flag === "--abort" ? "true" : (args[++i] ?? ""));
	}
	const abort = flags.has("--abort");
	if (
		abort &&
		["--status", "--body", "--content-type", "--allow-origin"].some((flag) =>
			flags.has(flag),
		)
	)
		return invalid("--abort cannot be combined with mock response options.");
	const code = flags.get("--status") ?? "200";
	if (!/^[1-5][0-9]{2}$/.test(code))
		return invalid("Expected an HTTP status from 100 to 599.");
	const status = Number(code);
	const body = flags.get("--body") ?? "";
	const contentType = flags.get("--content-type") ?? "application/json";
	const typeList = flags.get("--resource-type");
	const types = typeList === undefined ? undefined : resourceTypes(typeList);
	if (typeList !== undefined && !types)
		return invalid("Invalid resource type list.");
	const allowOrigin = flags.get("--allow-origin");
	if (allowOrigin !== undefined) {
		const url = URL.parse(allowOrigin);
		if (
			!url ||
			!["http:", "https:"].includes(url.protocol) ||
			url.origin !== allowOrigin
		)
			return invalid(
				"--allow-origin expects an exact HTTP(S) origin, with no path or wildcard.",
			);
	}

	const handler = async (route: Route) => {
		// Navigation and page closure can cancel a route in any branch.
		const request = route.request();
		if (types && !types.has(request.resourceType()))
			return route.fallback().catch(() => {});
		if (abort) return route.abort().catch(() => {});
		// Playwright reflects Origin automatically unless an explicit header is
		// present. An empty value makes browsers deny cross-origin reads.
		const headers = {
			"access-control-allow-origin":
				allowOrigin && request.headers().origin === allowOrigin
					? allowOrigin
					: "",
			vary: "Origin",
		};
		return route
			.fulfill({ status, body, contentType, headers })
			.catch(() => {});
	};
	const existing = rules.get(pattern);
	await page.route(pattern, handler);
	if (existing) {
		try {
			await page.unroute(pattern, existing.handler);
		} catch (error) {
			await page.unroute(pattern, handler).catch(() => {});
			throw error;
		}
	}
	rules.set(pattern, {
		...(abort ? { abort: true } : { status, contentType, allowOrigin }),
		resourceTypes: types && [...types],
		handler,
	});
	const behavior = abort ? "abort" : `${status} (${contentType})`;
	return { ok: true, data: `Intercept added: ${pattern} -> ${behavior}` };
}

export async function handleIntercept(
	context: Interception,
	args: string[],
	json = false,
): Promise<Response> {
	const { page, interceptState: rules } = context;
	const [subcommand, pattern, ...options] = args;
	switch (subcommand) {
		case "add":
			return pattern
				? addRule(context, pattern, options)
				: invalid("Missing URL pattern.");
		case "remove": {
			if (!pattern) return invalid("Missing URL pattern.");
			const rule = rules.get(pattern);
			if (!rule)
				return { ok: false, error: `No intercept rule for: ${pattern}` };
			await page.unroute(pattern, rule.handler);
			rules.delete(pattern);
			return { ok: true, data: `Intercept removed: ${pattern}` };
		}
		case "list": {
			const entries = Array.from(
				rules,
				([pattern, { handler: _handler, ...rule }]) => ({ pattern, ...rule }),
			);
			if (json) return jsonResponse(entries);
			const lines = entries.map(
				(rule) =>
					"  " +
					rule.pattern +
					" -> " +
					(rule.abort ? "abort" : `${rule.status} (${rule.contentType})`) +
					(rule.resourceTypes ? ` [${rule.resourceTypes.join(",")}]` : "") +
					(rule.allowOrigin ? ` origin=${rule.allowOrigin}` : ""),
			);
			return {
				ok: true,
				data: lines.join(String.fromCharCode(10)) || "No intercept rules.",
			};
		}
		case "clear": {
			for (const [pattern, rule] of rules) {
				await page.unroute(pattern, rule.handler);
				rules.delete(pattern);
			}
			return { ok: true, data: "All intercept rules cleared." };
		}
		default:
			return invalid("Choose intercept add, remove, list, or clear.");
	}
}
