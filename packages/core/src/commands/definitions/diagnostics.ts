import { z } from "incur";
import { jsonResponse } from "../../ipc/result.ts";
import { positiveDurationMs } from "../../runtime/duration.ts";
import { handleA11y } from "../a11y/handler.ts";
import { handleApiAssert as handleApiAssertCmd } from "../api-assert.ts";
import { handleBenchmark } from "../benchmark.ts";
import { handleCompliance } from "../compliance/handler.ts";
import { handleConsole } from "../console.ts";
import { handleDesignAudit } from "../design-audit.ts";
import { handleI18n } from "../i18n.ts";
import { runMonitorChecks, showHistory, showStatus } from "../monitor.ts";
import { listErrors, listNetwork, networkDetail } from "../network.ts";
import { handlePerf } from "../perf.ts";
import { handleResponsive } from "../responsive.ts";
import { handleSecurity } from "../security.ts";
import { handleSecurityScan } from "../security-scan.ts";
import { handleSeo } from "../seo.ts";
import {
	handleSubscribe,
	SUBSCRIBE_DEFAULT_IDLE_SECONDS,
	SUBSCRIBE_MAX_CAPTURE_SECONDS,
} from "../subscribe.ts";
import {
	argvActions,
	argvContextCommand,
	argvPageCommand,
	argvSessionPageCommand,
	callerPath,
	inspectCommand,
	invalidArguments,
	parsedPageCommand,
	positionals,
	sessionCommandGroup,
} from "./definition.ts";

export const diagnosticsCommands = {
	output: sessionCommandGroup(
		{
			description: "Read a previous truncated command result",
			usage:
				"boathook [--json] [--max-output N] --session NAME output read TOKEN [--offset N]",
		},
		{
			read: inspectCommand({
				description: "Read a retained result without repeating its command",
				args: z.object({ token: z.uuid() }),
				options: z.object({
					offset: z.coerce
						.number()
						.int()
						.min(0)
						.max(Number.MAX_SAFE_INTEGER)
						.optional(),
				}),
				run: ({ input, readOutput, request }) =>
					request.tab || request.snapshotId || request.observe
						? invalidArguments(
								"Output tokens identify a stored result in the session.",
							)
						: readOutput(input.args.token, input.options.offset ?? 0),
			}),
		},
	),
	console: argvPageCommand({
		content: { source: "mixed" },
		description: "Show console messages",
		usage: `boathook [--json] --session NAME console [--level <level>] [--clear]

Flags:
  --level <level>   Filter by level: log, info, warning, error, debug
  --clear            Read and clear this tab’s console buffer (without --level)
  --json (global)  Output as JSON`,
		options: z.object({
			"--level": z.string().optional(),
			"--clear": z.boolean().optional(),
		}),

		keepsSnapshot: true,
		run: ({ request, activeTabState }) =>
			handleConsole(activeTabState.consoleBuffer, request.args, {
				json: request.json,
			}),
	}),
	network: sessionCommandGroup(
		{
			description: "Inspect requests and capture per-tab HAR files",
			usage: "boathook --session NAME network <requests|request|har>",
		},
		{
			requests: parsedPageCommand({
				content: { source: "mixed" },
				description: "List recorded requests with optional combined filters",
				usage:
					"boathook --session NAME network requests [--filter <url>] [--type <types>] [--method <method>] [--status <code|2xx|400-499>] [--clear]",
				options: z.object({
					filter: z.string().optional(),
					type: z.string().optional(),
					method: z.string().optional(),
					status: z.string().optional(),
					clear: z.boolean().default(false),
				}),
				keepsSnapshot: true,
				run: ({ activeTabState, input, request }) =>
					listNetwork(activeTabState.diagnostics, input.options, request.json),
			}),
			request: parsedPageCommand({
				content: { source: "mixed" },
				description: "Show redacted request and response metadata by ID",
				usage:
					"boathook --session NAME network request <id> [--content <none|text|all>]",
				args: z.object({ id: z.string().min(1) }),
				options: z.object({
					content: z.enum(["none", "text", "all"]).default("none"),
				}),
				keepsSnapshot: true,
				run: ({ activeTabState, input }) =>
					networkDetail(
						activeTabState.diagnostics,
						input.args.id,
						input.options.content,
					),
			}),
			har: sessionCommandGroup(
				{
					description: "Capture a HAR on the selected tab",
					usage: "boathook --session NAME network har <start|stop|cancel>",
				},
				{
					start: parsedPageCommand({
						description: "Start recording (content defaults to none)",
						usage:
							"boathook --session NAME network har start [--content <none|text|all>]",
						options: z.object({
							content: z.enum(["none", "text", "all"]).default("none"),
						}),
						keepsSnapshot: true,
						run: ({ activeTabState, input }) =>
							activeTabState.diagnostics.startHar(input.options.content)
								? { ok: true, data: "HAR capture started." }
								: {
										ok: false,
										error:
											"A HAR capture already exists. Stop or cancel it first.",
									},
					}),
					stop: parsedPageCommand({
						description: "Stop capture and export it to a HAR file",
						args: z.object({ path: callerPath() }),
						keepsSnapshot: true,
						run: async ({ activeTabState, input, signal }) => {
							try {
								const result = await activeTabState.diagnostics.stopHar(
									input.args.path,
									signal,
								);
								return result
									? jsonResponse(result)
									: { ok: false, error: "No active HAR capture for this tab." };
							} catch (error) {
								return {
									ok: false,
									error:
										"Could not export HAR. Retry stop with a writable path. " +
										String(error),
								};
							}
						},
					}),
					cancel: parsedPageCommand({
						description: "Discard the selected tab’s HAR capture",
						keepsSnapshot: true,
						run: ({ activeTabState }) =>
							activeTabState.diagnostics.cancelHar()
								? { ok: true, data: "HAR capture canceled." }
								: { ok: false, error: "No active HAR capture for this tab." },
					}),
				},
			),
		},
	),
	errors: parsedPageCommand({
		content: { source: "mixed" },
		description: "Show uncaught page errors, with optional clearing",
		usage: "boathook --session NAME errors [--clear]",
		options: z.object({ clear: z.boolean().default(false) }),
		keepsSnapshot: true,
		run: ({ activeTabState, input, request }) =>
			listErrors(activeTabState.diagnostics, input.options.clear, request.json),
	}),
	a11y: argvPageCommand({
		description: "Run accessibility audit (axe-core)",
		usage: `boathook a11y [options] [@ref]

Flags:
  --standard <std>   WCAG standard: wcag2a, wcag2aa, wcag21a, wcag21aa, wcag22aa, best-practice
  --json (global)  Output results as JSON (for CI)
  --include <sel>    Scope audit to a CSS selector
  --exclude <sel>    Exclude a CSS selector from audit

Scoping:
  boathook a11y @e5                    Audit a specific element by ref
  boathook a11y --include ".main"      Audit a CSS selector region
  boathook a11y --exclude ".ads"       Exclude a region

Examples:
  boathook a11y                        Full page audit
  boathook a11y --standard wcag2aa     WCAG 2.0 AA only
  boathook a11y --standard wcag21aa    WCAG 2.1 AA
  boathook --json --session NAME a11y                 Machine-readable output`,
		args: positionals("ref?"),
		options: z.object({
			"--standard": z.string().optional(),
			"--include": z.string().optional(),
			"--exclude": z.string().optional(),
		}),

		keepsSnapshot: true,
		run: ({ page, request }) =>
			handleA11y(page, request.args, undefined, {
				json: request.json,
			}),
	}),
	benchmark: argvContextCommand({
		description: "Measure command latency",
		usage: `boathook [--json] --session NAME benchmark [--iterations N]

Flags:
  --iterations N   Number of iterations (default: 10)
  --json (global)  Emit structured benchmark output for automation`,
		options: z.object({ "--iterations": z.string().optional() }),

		timeoutExempt: true,
		run: ({ request, sessionContext, withScratchPage }) =>
			withScratchPage(
				(scratchPage) =>
					handleBenchmark(
						{
							context: sessionContext,
							scratchPage,
						},
						request.args,
						{
							json: request.json,
						},
					),
				{ reuse: true },
			),
	}),
	perf: argvPageCommand({
		description: "Measure page performance (Core Web Vitals)",
		usage: `boathook [--json] --session NAME perf [--budget <spec>]

Collects Core Web Vitals and performance timing metrics for the current page.

Metrics: TTFB, FCP, LCP, CLS, DOM Content Loaded, Page Load, resource count, transfer size.

Flags:
  --budget <spec>   Performance budget check. Comma-separated metric=threshold pairs.
                    Metrics: ttfb, fcp, lcp (ms), cls (score), dcl, load (ms).
  --json (global)  Output as JSON

Examples:
  boathook --session NAME perf
  boathook --session NAME perf --budget lcp=2500,cls=0.1,fcp=1800
  boathook --json --session NAME perf`,
		options: z.object({ "--budget": z.string().optional() }),

		keepsSnapshot: true,
		run: ({ page, request }) =>
			handlePerf(page, request.args, {
				json: request.json,
			}),
	}),
	security: argvSessionPageCommand({
		description: "Run security audit (headers, cookies, mixed content)",
		usage: `boathook [--json] --session NAME security

Audits the current page for common security issues:
  - Security headers (HSTS, CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy)
  - Cookie security flags (Secure, HttpOnly, SameSite)
  - Mixed content detection (HTTP resources on HTTPS pages)

Flags:
  --json (global)  Output as JSON

Examples:
  boathook --session NAME security
  boathook --json --session NAME security`,
		keepsSnapshot: true,
		run: ({ page, request, activeTabState, sessionContext }) =>
			handleSecurity(
				page,
				request.args,
				{
					context: sessionContext,
					networkBuffer: activeTabState.diagnostics,
				},
				{ json: request.json },
			),
	}),
	responsive: argvSessionPageCommand({
		keepsSnapshot: true,
		description: "Capture screenshots across viewport breakpoints",
		usage: `boathook [--json] --session NAME responsive [--breakpoints <spec>] [--url <url>] [--out <dir>]

Captures full-page screenshots at multiple viewport sizes for responsive testing.

Default breakpoints: mobile (375x667), tablet (768x1024), desktop (1440x900), wide (1920x1080).

Flags:
  --breakpoints <spec>   Custom breakpoints as comma-separated WxH (e.g. 320x568,768x1024,1920x1080)
  --url <url>            URL to test (defaults to current URL, loaded on a temporary page)
  --out <dir>            Output directory (default: the session artifacts/responsive directory)
  --json (global)  Output as JSON

Examples:
  boathook --session NAME responsive
  boathook --session NAME responsive --breakpoints 320x568,768x1024,1920x1080
  boathook --session NAME responsive --url https://example.com --out ./screenshots`,
		options: z.object({
			"--breakpoints": z.string().optional(),
			"--url": z.string().optional(),
			"--out": callerPath().optional(),
		}),

		run: ({ page, request, withScratchPage }) =>
			withScratchPage((scratch) =>
				handleResponsive(scratch, request.args, {
					url: page.url(),
					json: request.json,
				}),
			),
	}),
	seo: argvPageCommand({
		description: "Run SEO audit on the current page",
		usage: `boathook [--json] --session NAME seo [url] [--check <categories>] [--score]

Audits: meta tags, headings, images, links, structured data, Open Graph.

Flags:
  --check <list>   Audit specific categories (meta,headings,images,links)
  --score          Include a numeric score
  --json (global)  Output as JSON

Examples:
  boathook --session NAME seo
  boathook --json --session NAME seo https://example.com`,
		args: positionals("url?"),
		options: z.object({
			"--check": z.string().optional(),
			"--score": z.boolean().optional(),
		}),

		run: ({ page, request }) =>
			handleSeo(page, request.args, {
				json: request.json,
			}),
	}),
	subscribe: parsedPageCommand({
		description: "Collect browser events until the page goes quiet",
		usage: `boathook --session NAME [--timeout <ms>] subscribe [--events <types>] [--level <level>] [--status <code>] [--idle-timeout <s>]

Returns captured events as NDJSON when capture ends. Capture runs until the
tab closes, the quiet interval elapses, or a limit is reached. The capture
limit is the command timeout or ${SUBSCRIBE_MAX_CAPTURE_SECONDS} seconds, whichever comes first.

Event types: navigation, console, network, dialog, download, error

Flags:
  --events <types>       Comma-separated event types (default: navigation,console,network)
  --level <level>        Filter console events by level
  --status <code>        Filter network response status
  --idle-timeout <s>     Stop after N quiet seconds (default: ${SUBSCRIBE_DEFAULT_IDLE_SECONDS})
  --timeout <ms>        Command deadline. Put this option before subscribe.`,
		options: z.object({
			events: z.string().optional(),
			level: z.string().optional(),
			status: z.string().optional(),
			idleTimeout: z
				.number()
				.min(0.001)
				.max(SUBSCRIBE_MAX_CAPTURE_SECONDS)
				.default(SUBSCRIBE_DEFAULT_IDLE_SECONDS),
		}),
		keepsSnapshot: true,
		run: ({ page, activeTabState, input, executionDeadline }) =>
			handleSubscribe(
				page,
				activeTabState.consoleBuffer,
				input.options,
				executionDeadline,
			),
	}),
	compliance: argvSessionPageCommand({
		description: "Run cookie consent and privacy compliance audit",
		usage: `boathook [--json] --session NAME compliance [url] [--standard <gdpr|ccpa|eprivacy>]

Checks: pre-consent cookies, consent banner, third-party trackers, privacy policy links.

Flags:
  --standard <std>   Compliance standard (default: gdpr)
  --json (global)  Output as JSON

Examples:
  boathook --session NAME compliance https://example.com
  boathook --json --session NAME compliance --standard gdpr`,
		args: positionals("url?"),
		options: z.object({
			"--standard": z.string().optional(),
			"--check": z.string().optional(),
		}),

		run: ({
			page,
			request,
			activeTabState,
			sessionContext,
			withTemporaryContext,
		}) =>
			handleCompliance(
				page,
				request.args,
				{
					context: sessionContext,
					networkBuffer: activeTabState.diagnostics,
					withTemporaryContext,
				},
				{ json: request.json },
			),
	}),
	"security-scan": argvPageCommand({
		description: "Run active security scans (XSS, CSRF, clickjacking)",
		usage: `boathook [--json] --session NAME security-scan [--checks <types>] [--verbose]

Active security testing: XSS probing, CSP analysis, clickjacking, form security.

Flags:
  --checks <types>   Comma-separated scan types: xss,redirect,clickjack,csp,forms
  --verbose          Show every payload tested
  --json (global)  Output as JSON

Note: Only run against applications you have permission to test.`,
		options: z.object({
			"--checks": z.string().optional(),
			"--verbose": z.boolean().optional(),
		}),

		run: ({ page, request }) =>
			handleSecurityScan(page, request.args, {
				json: request.json,
			}),
	}),
	i18n: argvPageCommand({
		description: "Multi-locale testing and translation checks",
		usage: `boathook [--json] --session NAME i18n locales --locales <en,fr,de,...> [--url <url>]

Subcommands:
  check-keys --url <url> --pattern <regex>   Check for untranslated strings
  rtl-check --url <url> --locale <locale>    Verify RTL layout

Flags:
  --locales <list>     Comma-separated locale codes
  --url <url>          URL to test
  --pattern <regex>    Regex for untranslated keys (default: UPPER_SNAKE_CASE)
  --json (global)  Output as JSON`,
		...argvActions({
			locales: {
				options: z.object({
					"--locales": z.string(),
					"--url": z.string().optional(),
				}),
			},
			"check-keys": {
				options: z.object({
					"--url": z.string(),
					"--pattern": z.string(),
				}),
			},
			"rtl-check": {
				options: z.object({
					"--url": z.string(),
					"--locale": z.string(),
				}),
			},
		}),
		run: ({ page, request }) =>
			handleI18n(page, request.args, {
				json: request.json,
			}),
	}),
	"api-assert": argvPageCommand({
		description: "Assert on API request/response from the browser",
		usage: `boathook [--json] --session NAME api-assert <url-pattern> [--status <code>] [--timing "<Nms"] [--schema <path>]

Waits for a matching network request and validates assertions.

Flags:
  --status <code>            Expected HTTP status code
  --method <method>          Match HTTP method
  --schema <path>            JSON Schema file for response validation
  --timing "<Nms"            Max response time
  --body-contains <string>   Response must contain string
  --max-size <size>          Max response size (e.g., 500kb)
  --header <name: value>     Expected response header
  --timeout <ms>             Global command deadline

Examples:
  boathook --session NAME api-assert /api/users --status 200 --timing "<500ms"
  boathook --session NAME api-assert /api/submit --method POST --status 201`,
		args: positionals("pattern"),
		options: z.object({
			"--status": z.string().optional(),
			"--method": z.string().optional(),
			"--schema": callerPath().optional(),
			"--timing": z.string().optional(),
			"--body-contains": z.string().optional(),
			"--body-not-contains": z.string().optional(),
			"--max-size": z.string().optional(),
			"--header": z.array(z.string()).optional(),
		}),

		run: ({ page, request }) =>
			handleApiAssertCmd(page, request.args, {
				json: request.json,
			}),
	}),
	"design-audit": argvPageCommand({
		description: "Compare page styles against design tokens",
		usage: `boathook [--json] --session NAME design-audit --tokens <tokens.json> [--check colors,fonts] [--selector <sel>]
boathook [--json] --session NAME design-audit --extract

Flags:
  --tokens <path>      Design tokens JSON file
  --check <list>       Audit categories (colors, fonts)
  --selector <sel>     Scope to CSS selector
  --extract            Extract styles only (no comparison)
  --json (global)  Output as JSON`,
		options: z.object({
			"--tokens": callerPath().optional(),
			"--check": z.string().optional(),
			"--selector": z.string().optional(),
			"--extract": z.boolean().optional(),
		}),

		run: ({ page, request }) =>
			handleDesignAudit(page, request.args, {
				json: request.json,
			}),
	}),
	monitor: sessionCommandGroup(
		{
			description: "Scheduled site monitoring with alerts",
			usage: `boathook --session NAME monitor check [--config monitor.json]
boathook --session NAME monitor history [--last 24h] [--site NAME]
boathook --session NAME monitor status [--config monitor.json]

Flags:
  --config <path>      Monitor config file (default: monitor.json)
  --last <duration>    Filter by elapsed time (e.g., 30m, 24h, 7d)
  --site <name>        Filter by site name
  --json (global)      Format monitor results as JSON`,
			timeoutExempt: true,
		},
		{
			check: parsedPageCommand({
				description: "Run all site checks once",
				options: z.object({ config: callerPath().optional() }),
				run: ({ page, request, input }) =>
					runMonitorChecks(
						page,
						request.json ?? false,
						input.options.config ?? "monitor.json",
					),
			}),
			history: inspectCommand({
				description: "View recent check history",
				options: z.object({
					last: positiveDurationMs.optional(),
					site: z.string().optional(),
				}),
				run: ({ input, request }) => showHistory(input.options, request.json),
			}),
			status: inspectCommand({
				description: "Show monitor configuration",
				options: z.object({ config: callerPath().optional() }),
				run: ({ input }) => showStatus(input.options.config ?? "monitor.json"),
			}),
		},
	),
};
