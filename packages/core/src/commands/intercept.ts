import { MIMEType } from "node:util";
import { t } from "@boathook/i18n";
import type { Interception } from "../browser/interception.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { httpMethod, resourceTypes } from "./network.ts";
import { httpOrigin } from "./web-origin.ts";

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
	method?: string;
	handler?: string;
	abort?: boolean;
	status?: string;
	body?: string;
	contentType?: string;
	resourceType?: string;
	allowOrigin?: string;
};

export function prepareInterceptRule(options: RuleOptions) {
	const {
		abort,
		status,
		body,
		contentType,
		resourceType,
		allowOrigin,
		handler,
	} = options;
	const method = httpMethod(options.method);
	if (
		handler !== undefined &&
		(!/\.(js|ts)$/i.test(handler) ||
			abort ||
			[status, body, contentType].some((value) => value !== undefined))
	)
		throw new Error(t("commands.intercept.handlerOptions"));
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
	if (
		types?.has("websocket") &&
		(types.size !== 1 ||
			method ||
			allowOrigin !== undefined ||
			(!handler && !abort))
	)
		throw new Error(t("commands.intercept.socketOptions"));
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
		method,
		handler,
		abort,
		status: Number(code),
		body: body ?? "",
		contentType: type,
		types,
		allowOrigin,
	};
}

export async function addInterceptRule(
	rules: Interception,
	pattern: string,
	options: ReturnType<typeof prepareInterceptRule>,
	json?: boolean,
	signal?: AbortSignal,
): Promise<Response> {
	const result = await rules.add(pattern, options, signal);
	if (json) return jsonResponse(result);
	const behavior =
		options.handler ??
		(options.abort ? "abort" : `${options.status} (${options.contentType})`);
	return {
		ok: true,
		data:
			t("commands.intercept.interceptAdded", { pattern, behavior }) +
			" [" +
			result.ruleId +
			"]" +
			(result.replacedRuleId
				? ` ${t("commands.intercept.replaced", { id: result.replacedRuleId })}`
				: "") +
			closedIds(result.closedConnectionIds),
	};
}
function closedIds(ids: string[]) {
	return ids.length
		? ` ${t("commands.intercept.connectionsClosed", { ids: ids.join(", ") })}`
		: "";
}
export async function removeInterceptRule(
	rules: Interception,
	pattern?: string,
	json?: boolean,
): Promise<Response> {
	const result = await rules.remove(pattern);
	if (json) return jsonResponse(result);
	return {
		ok: true,
		data:
			(pattern
				? t("commands.intercept.interceptRemoved", { pattern })
				: t("commands.intercept.allInterceptRulesCleared")) +
			(result.ruleIds.length ? ` [${result.ruleIds.join(", ")}]` : "") +
			closedIds(result.closedConnectionIds),
	};
}
export function listInterceptRules(
	rules: Interception,
	json = false,
): Response {
	const entries = rules.list();
	if (json) return jsonResponse(entries);
	const lines = entries.map((rule) =>
		[
			rule.ruleId,
			rule.state,
			rule.method,
			rule.pattern,
			"->",
			"handler" in rule
				? rule.handler
				: "abort" in rule
					? "abort"
					: `${rule.status} (${rule.contentType})`,
			rule.resourceTypes && `[${rule.resourceTypes.join(",")}]`,
			rule.allowOrigin && `origin=${rule.allowOrigin}`,
			...(
				[
					"matched",
					"pending",
					"mocked",
					"fetched",
					"continued",
					"fallback",
					"aborted",
					"failed",
				] as const
			).map((key) => `${key}=${rule[key]}`),
			rule.messages && `messages=${JSON.stringify(rule.messages)}`,
			rule.lastRequestId && `lastRequestId=${rule.lastRequestId}`,
			rule.lastError && `lastError=${JSON.stringify(rule.lastError)}`,
		]
			.filter(Boolean)
			.join(" "),
	);
	return {
		ok: true,
		data: lines.join("\n") || t("commands.intercept.noRules"),
	};
}
