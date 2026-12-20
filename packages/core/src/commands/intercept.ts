import { MIMEType } from "node:util";
import { t } from "@boathook/i18n";
import type { Page, Route } from "playwright";
import type { TabState } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { resourceTypes } from "./network.ts";
import { httpOrigin } from "./web-origin.ts";

type Interception = Pick<TabState, "interceptState"> & { page: Page };

export function validInterceptPattern(pattern: string): boolean {
	if (!pattern.trim() || /[\r\n\0]/.test(pattern)) return false;
	let groups = 0;
	// Playwright treats unescaped braces as alternative groups.
	for (const [token] of pattern.matchAll(/\\[\s\S]|[{}]/g)) {
		if (token === "{") groups++;
		if (token === "}" && --groups < 0) return false;
	}
	return groups === 0;
}

type RuleOptions = {
	abort?: boolean;
	status?: string;
	body?: string;
	contentType?: string;
	resourceType?: string;
	allowOrigin?: string;
};

export function prepareInterceptRule(options: RuleOptions) {
	const { abort, status, body, contentType, resourceType, allowOrigin } =
		options;
	if (
		abort &&
		[status, body, contentType, allowOrigin].some(
			(value) => value !== undefined,
		)
	)
		throw new Error(t("commands.intercept.abortCannotBeCombinedMockResponse"));
	const code = status ?? "200";
	const type = contentType ?? "application/json";
	if (!/^[1-5][0-9]{2}$/.test(code))
		throw new Error(t("commands.intercept.expectedAnHttpStatusFrom"));
	const types =
		resourceType === undefined ? undefined : resourceTypes(resourceType);
	if (resourceType !== undefined && !types)
		throw new Error(t("commands.intercept.invalidResourceTypeList"));
	if (
		allowOrigin !== undefined &&
		httpOrigin(allowOrigin)?.origin !== allowOrigin
	)
		throw new Error(t("commands.intercept.allowOriginExpectsAnExactHttp"));
	try {
		new MIMEType(type);
	} catch {
		throw new Error(t("commands.intercept.contentTypeMustBeValidMime"));
	}
	if (/[\r\n\0]/.test(type))
		throw new Error(t("commands.intercept.contentTypeMustBeValidMime"));
	return {
		abort,
		status: Number(code),
		body: body ?? "",
		contentType: type,
		types,
		allowOrigin,
	};
}

export async function addInterceptRule(
	{ page, interceptState: rules }: Interception,
	pattern: string,
	{
		abort,
		status,
		body,
		contentType,
		types,
		allowOrigin,
	}: ReturnType<typeof prepareInterceptRule>,
): Promise<Response> {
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
	return {
		ok: true,
		data: t("commands.intercept.interceptAdded", { pattern, behavior }),
	};
}

export async function removeInterceptRule(
	{ page, interceptState: rules }: Interception,
	pattern: string,
): Promise<Response> {
	const rule = rules.get(pattern);
	if (!rule)
		return {
			ok: false,
			error: t("commands.intercept.noInterceptRule", { pattern }),
		};
	await page.unroute(pattern, rule.handler);
	rules.delete(pattern);
	return {
		ok: true,
		data: t("commands.intercept.interceptRemoved", { pattern }),
	};
}

export function listInterceptRules(
	rules: TabState["interceptState"],
	json = false,
): Response {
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
		data: lines.join("\n") || t("commands.intercept.noRules"),
	};
}

export async function clearInterceptRules({
	page,
	interceptState: rules,
}: Interception): Promise<Response> {
	for (const [pattern, rule] of rules) {
		await page.unroute(pattern, rule.handler);
		rules.delete(pattern);
	}
	return { ok: true, data: t("commands.intercept.allInterceptRulesCleared") };
}
