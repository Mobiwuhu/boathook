import { z } from "incur";
import {
	a11yStandards,
	auditCoverage,
	auditHeadings,
	auditTabOrder,
	auditTree,
	handleA11y,
} from "../a11y/handler.ts";
import {
	apiAssertOptions,
	handleApiAssert,
	prepareApiAssert,
} from "../api-assert.ts";
import { benchmarkOptions, handleBenchmark } from "../benchmark.ts";
import { handleCompliance } from "../compliance/handler.ts";
import { handleConsole, listExceptions } from "../console.ts";
import { handleDesignAudit, prepareDesignAudit } from "../design-audit.ts";
import {
	checkRtlLayout,
	checkTranslationKeys,
	compareLocales,
	i18nUrl,
	parseLocale,
	prepareTranslationPattern,
} from "../i18n.ts";
import {
	listNetwork,
	networkDetail,
	prepareRequestFilters,
} from "../network.ts";
import { handlePerf, parseBudget } from "../perf.ts";
import { handleResponsive, parseBreakpoints } from "../responsive.ts";
import { handleSecurity } from "../security.ts";
import { handleSecurityScan } from "../security-scan.ts";
import { handleSeo, parseSeoChecks } from "../seo.ts";
import {
	handleSubscribe,
	SUBSCRIBE_DEFAULT_IDLE_SECONDS,
	SUBSCRIBE_MAX_CAPTURE_SECONDS,
} from "../subscribe.ts";
import {
	callerPath,
	commandGroup,
	parsedContextCommand,
	parsedPageCommand,
} from "./definition.ts";

function accessibilityView(description: string, read: typeof auditTree) {
	return parsedContextCommand({
		description,
		keepsSnapshot: true,
		run: ({ request, withPage }) =>
			withPage(({ page }) => read(page, !!request.json)),
	});
}
export const diagnosticsCommands = {
	console: parsedPageCommand({
		description:
			"Read console messages or uncaught JavaScript exceptions on this tab",
		usage: `boathook [--json] --session NAME console [--level <level> | --exceptions] [--clear]

Flags:
  --level <level>  Filter console messages by log, info, warning, error or debug
  --exceptions     Read uncaught exceptions separately from console messages
  --clear          Read and clear the selected history (without --level)`,
		options: z.object({
			level: z.enum(["log", "info", "warning", "error", "debug"]).optional(),
			exceptions: z.boolean().default(false),
			clear: z.boolean().default(false),
		}),
		keepsSnapshot: true,
		plan: ({ options }) => {
			if (options.level && options.exceptions)
				throw new Error("Choose --level or --exceptions.");
			if (options.level && options.clear)
				throw new Error("Choose --level or --clear.");
			return { inspection: !options.clear };
		},
		run: ({ request, activeTabState, input: { options } }) =>
			options.exceptions
				? listExceptions(
						activeTabState.diagnostics,
						options.clear,
						request.json,
					)
				: handleConsole(activeTabState.consoleBuffer, {
						level: options.level,
						clear: options.clear,
						json: request.json,
					}),
	}),
	network: commandGroup(
		{
			description: "Inspect requests recorded for the selected tab",
			usage: "boathook --session NAME network <requests|request>",
		},
		{
			requests: parsedPageCommand({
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
				plan: ({ options }) => {
					const filters = prepareRequestFilters(options);
					return {
						inspection: !filters.clear,
						run: ({ activeTabState, request }) =>
							listNetwork(activeTabState.diagnostics, filters, request.json),
					};
				},
			}),
			request: parsedPageCommand({
				description: "Show redacted request and response metadata by ID",
				usage:
					"boathook --session NAME network request <id> [--content <none|text|all>]",
				args: z.object({ id: z.string().min(1) }),
				options: z.object({
					content: z.enum(["none", "text", "all"]).default("none"),
				}),
				keepsSnapshot: true,
				plan: () => ({ inspection: true }),
				run: ({ activeTabState, input }) =>
					networkDetail(
						activeTabState.diagnostics,
						input.args.id,
						input.options.content,
					),
			}),
		},
	),
	a11y: commandGroup(
		{
			description: "Inspect page accessibility",
			usage:
				"boathook --session NAME a11y <audit|coverage|tree|tab-order|headings>",
		},
		{
			audit: parsedContextCommand({
				description:
					"Run axe-core on the page or a CSS region or snapshot reference",
				details:
					"Use a selector or @ref in the top document. --standard accepts " +
					a11yStandards.join(", ") +
					".",
				args: z.object({ selector: z.string().trim().min(1).optional() }),
				options: z.object({
					standard: z.enum(a11yStandards).optional(),
					exclude: z.string().trim().min(1).optional(),
				}),
				keepsSnapshot: true,
				run: ({ withPage, input, request }) =>
					withPage(({ page }) =>
						handleA11y(page, { ...input.args, ...input.options }, undefined, {
							json: request.json,
						}),
					),
			}),
			coverage: accessibilityView(
				"Measure accessibility coverage",
				auditCoverage,
			),
			tree: accessibilityView("Read the accessibility tree", auditTree),
			"tab-order": accessibilityView(
				"Check keyboard traversal and restore focus",
				auditTabOrder,
			),
			headings: accessibilityView(
				"Check the page heading hierarchy",
				auditHeadings,
			),
		},
	),
	benchmark: parsedContextCommand({
		description: "Measure command latency",
		usage: `boathook [--json] --session NAME benchmark [--iterations N]

Flags:
  --iterations N   Number of iterations (default: 10)
  --json (global)  Emit structured benchmark output for automation`,
		options: benchmarkOptions,

		timeoutExempt: true,
		run: ({ request, sessionContext, input, withScratchPage }) =>
			withScratchPage(
				(scratchPage) =>
					handleBenchmark(
						{
							context: sessionContext,
							scratchPage,
						},
						{ iterations: input.options.iterations, json: request.json },
					),
				{ reuse: true },
			),
	}),
	perf: parsedPageCommand({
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
		options: z.object({ budget: z.string().optional() }),
		keepsSnapshot: true,
		plan: ({ options }) => {
			const budget = parseBudget(options.budget);
			return {
				run: ({ page, request }) =>
					handlePerf(page, budget, { json: request.json }),
			};
		},
	}),
	security: parsedContextCommand({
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
		run: ({ withPage, sessionContext, request }) =>
			withPage(({ page, activeTabState }) =>
				handleSecurity(
					page,
					{
						context: sessionContext,
						networkBuffer: activeTabState.diagnostics,
					},
					{ json: request.json },
				),
			),
	}),
	responsive: parsedContextCommand({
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
			breakpoints: z.string().optional(),
			url: z
				.string()
				.refine((value) => {
					const url = URL.parse(value);
					return (
						!!url &&
						["http:", "https:", "about:", "data:", "file:"].includes(
							url.protocol,
						)
					);
				}, "Expected an absolute page URL.")
				.optional(),
			out: callerPath().optional(),
		}),
		plan: ({ options }) => {
			const breakpoints = parseBreakpoints(options.breakpoints);
			return {
				run: ({ withPage, withScratchPage, request, executionDeadline }) =>
					withPage(({ page }) =>
						withScratchPage((scratch) =>
							handleResponsive(scratch, {
								url: options.url ?? page.url(),
								out: options.out,
								breakpoints,
								deadline: executionDeadline,
								json: request.json,
							}),
						),
					),
			};
		},
	}),
	seo: parsedContextCommand({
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
		args: z.object({ url: i18nUrl.optional() }),
		options: z.object({
			check: z.string().optional(),
			score: z.boolean().optional(),
		}),
		keepsSnapshot: true,
		plan: ({ args: { url }, options }) => {
			const checks = parseSeoChecks(options.check);
			return {
				run: ({ withScratchPage, withPage, request, executionDeadline }) =>
					url === undefined
						? withPage(({ page }) =>
								handleSeo(page, {
									checks,
									score: options.score,
									json: request.json,
								}),
							)
						: withScratchPage((page) =>
								handleSeo(page, {
									url,
									checks,
									score: options.score,
									json: request.json,
									deadline: executionDeadline,
								}),
							),
			};
		},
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
	compliance: parsedContextCommand({
		description: "Run cookie consent and privacy compliance audit",
		usage: `boathook [--json] --session NAME compliance [url] [--standard <gdpr|ccpa|eprivacy>]

Checks: pre-consent cookies, consent banner, third-party trackers, privacy policy links.

Flags:
  --standard <std>   Compliance standard (default: gdpr)
  --json (global)  Output as JSON

Examples:
  boathook --session NAME compliance https://example.com
  boathook --json --session NAME compliance --standard gdpr`,
		args: z.object({ url: z.url({ protocol: /^https?$/ }).optional() }),
		options: z.object({
			standard: z.enum(["gdpr", "ccpa", "eprivacy"]).default("gdpr"),
		}),
		keepsSnapshot: true,
		run: ({
			request,
			withPage,
			sessionContext,
			withTemporaryContext,
			input,
			executionDeadline,
		}) =>
			withPage(({ page, activeTabState }) =>
				handleCompliance(
					page,
					{ ...input.args, ...input.options },
					{
						context: sessionContext,
						networkBuffer: activeTabState.diagnostics,
						withTemporaryContext,
					},
					{ json: request.json, deadline: executionDeadline },
				),
			),
	}),
	"security-scan": parsedPageCommand({
		description: "Run active security scans (XSS, CSRF, clickjacking)",
		usage: `boathook [--json] --session NAME security-scan [--checks <types>] [--verbose]

Active security testing: XSS probing, CSP analysis, clickjacking, form security.

Flags:
  --checks <types>   Comma-separated scan types: xss,redirect,clickjack,csp,forms
  --verbose          Show every payload tested
  --json (global)  Output as JSON

Note: Only run against applications you have permission to test.`,
		options: z.object({
			checks: z.string().optional(),
			verbose: z.boolean().optional(),
		}),

		run: ({ page, request }) =>
			handleSecurityScan(page, request.args, {
				json: request.json,
			}),
	}),
	i18n: commandGroup(
		{
			description: "Check translated text and layout across requested locales",
			usage: `boathook [--json] --session NAME i18n locales --url <url> --locales <en,fr,de,...>
boathook [--json] --session NAME i18n check-keys --url <url> --pattern <regex>
boathook [--json] --session NAME i18n rtl-check --url <url> --locale <locale>

Locale checks send Accept-Language to the server in a temporary tab.`,
		},
		{
			locales: parsedContextCommand({
				description: "Compare translated text and layout across locales",
				options: z.object({ locales: z.string(), url: i18nUrl }),
				plan: ({ options }) => {
					const locales = options.locales.split(",").map(parseLocale);
					return {
						run: ({ withScratchPage, request, signal, executionDeadline }) =>
							withScratchPage((page) =>
								compareLocales(page, options.url, locales, {
									deadline: executionDeadline,
									signal,
									json: request.json,
								}),
							),
					};
				},
			}),
			"check-keys": parsedContextCommand({
				description: "Find visible text matching an untranslated-key regex",
				options: z.object({ url: i18nUrl, pattern: z.string().min(1) }),
				plan: ({ options }) => {
					const pattern = prepareTranslationPattern(options.pattern);
					return {
						run: ({ withScratchPage, request, signal, executionDeadline }) =>
							withScratchPage((page) =>
								checkTranslationKeys(page, options.url, pattern, {
									deadline: executionDeadline,
									signal,
									json: request.json,
								}),
							),
					};
				},
			}),
			"rtl-check": parsedContextCommand({
				description: "Read the computed direction and find text overflow",
				options: z.object({ url: i18nUrl, locale: z.string() }),
				plan: ({ options }) => {
					const locale = parseLocale(options.locale);
					return {
						run: ({ withScratchPage, request, signal, executionDeadline }) =>
							withScratchPage((page) =>
								checkRtlLayout(page, options.url, locale, {
									deadline: executionDeadline,
									signal,
									json: request.json,
								}),
							),
					};
				},
			}),
		},
	),
	"api-assert": parsedPageCommand({
		description: "Assert on API request/response from the browser",
		usage: `boathook [--json] --session NAME api-assert <url-pattern> [--status <code>] [--timing "<Nms"] [--schema <path>]

Waits for a matching network request and validates assertions.

Flags:
  --status <code>            Expected HTTP status code
  --method <method>          Match HTTP method
  --schema <path>            JSON Schema file (type, required, properties, items, enum, pattern)
  --timing "<Nms"            Max response time
  --body-contains <string>   Response must contain string
  --max-size <size>          Max response size (e.g., 500kb)
  --header <name: value>     Expected response header (repeatable, * tests presence)
  --timeout <ms>             Global command deadline

Examples:
  boathook --session NAME api-assert /api/users --status 200 --timing "<500ms"
  boathook --session NAME api-assert /api/submit --method POST --status 201`,
		args: z.object({ pattern: z.string().min(1) }),
		options: apiAssertOptions,
		plan: ({ args, options }) => {
			const prepared = prepareApiAssert(options);
			return {
				run: ({ page, request, executionDeadline }) =>
					handleApiAssert(page, args.pattern, prepared, {
						json: request.json,
						deadline: executionDeadline,
					}),
			};
		},
	}),
	"design-audit": parsedPageCommand({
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
			tokens: callerPath().optional(),
			check: z.string().optional(),
			selector: z.string().trim().min(1).optional(),
			extract: z.boolean().optional(),
		}),
		keepsSnapshot: true,
		plan: ({ options }) => {
			const audit = prepareDesignAudit(options);
			return {
				run: ({ target, request, executionDeadline }) =>
					handleDesignAudit(target(), audit, {
						json: request.json,
						deadline: executionDeadline,
					}),
			};
		},
	}),
};
