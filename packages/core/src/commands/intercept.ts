import type { Page, Route } from "playwright";
import type { TabState } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export async function handleIntercept(
	{
		page,
		interceptState: rules,
	}: Pick<TabState, "interceptState"> & { page: Page },
	args: string[],
	json = false,
): Promise<Response> {
	const subcommand = args[0];

	if (!subcommand) {
		return {
			ok: false,
			error:
				"Usage: boathook --session NAME intercept <add|remove|list|clear> [url-pattern] [--status N] [--body data] [--content-type type]",
		};
	}

	switch (subcommand) {
		case "add": {
			const pattern = args[1];
			if (!pattern) {
				return {
					ok: false,
					error:
						"Missing URL pattern. Usage: boathook --session NAME intercept add <url-pattern> [--status N] [--body data] [--content-type type]",
				};
			}

			let status = 200;
			let body = "";
			let contentType = "application/json";

			for (let i = 2; i < args.length; i++) {
				const value = args[i + 1];
				if (args[i] === "--status" && value) {
					const parsed = Number.parseInt(value, 10);
					if (!Number.isInteger(parsed) || parsed < 100 || parsed > 599) {
						return {
							ok: false,
							error: `Invalid HTTP status code: ${args[i + 1]}. Must be 100–599.`,
						};
					}
					status = parsed;
					i++;
				} else if (args[i] === "--body" && value) {
					body = value;
					i++;
				} else if (args[i] === "--content-type" && value) {
					contentType = value;
					i++;
				}
			}

			const existing = rules.get(pattern);
			if (existing) {
				await page.unroute(pattern, existing.handler);
				rules.delete(pattern);
			}

			// Requests can be cancelled during navigation or page closure.
			const handler = (route: Route) =>
				route.fulfill({ status, body, contentType }).catch(() => {});
			await page.route(pattern, handler);
			rules.set(pattern, { status, contentType, handler });

			return {
				ok: true,
				data: `Intercept added: ${pattern} -> ${status} (${contentType})`,
			};
		}
		case "remove": {
			const pattern = args[1];
			if (!pattern) {
				return {
					ok: false,
					error:
						"Missing URL pattern. Usage: boathook --session NAME intercept remove <url-pattern>",
				};
			}

			const rule = rules.get(pattern);
			if (!rule) {
				return {
					ok: false,
					error: `No intercept rule for: ${pattern}`,
				};
			}

			await page.unroute(pattern, rule.handler);
			rules.delete(pattern);

			return {
				ok: true,
				data: `Intercept removed: ${pattern}`,
			};
		}
		case "list": {
			if (json)
				return jsonResponse(
					Array.from(rules, ([pattern, rule]) => ({
						pattern,
						status: rule.status,
						contentType: rule.contentType,
					})),
				);
			if (rules.size === 0) {
				return { ok: true, data: "No intercept rules." };
			}
			const lines: string[] = [];
			for (const [pattern, rule] of rules) {
				lines.push(`  ${pattern} -> ${rule.status} (${rule.contentType})`);
			}
			return { ok: true, data: lines.join("\n") };
		}
		case "clear": {
			for (const [pattern, rule] of rules) {
				await page.unroute(pattern, rule.handler);
				rules.delete(pattern);
			}
			return { ok: true, data: "All intercept rules cleared." };
		}
		default:
			return {
				ok: false,
				error: `Unknown intercept subcommand: ${subcommand}. Use add, remove, list, or clear.`,
			};
	}
}
