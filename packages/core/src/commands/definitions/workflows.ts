import { z } from "incur";
import { FLOW_REPORTER_HELP } from "../../flows/reporters.ts";
import { handleAssert } from "../assert.ts";
import { handleAssertAi } from "../assert-ai.ts";
import { batchCommand } from "../batch.ts";
import { handleCrawl } from "../crawl/handler.ts";
import { handleDev } from "../dev.ts";
import { handleDiffUrl } from "../diff.ts";
import { handleDo } from "../do.ts";
import {
	flowArguments,
	flowOptions,
	handleFlow,
	initFlowFromTemplate,
	listFlows,
} from "../flow.ts";
import { handleFlowShare } from "../flow-share.ts";
import { handleForm } from "../form.ts";
import { handleHealthcheck, healthcheckOptions } from "../healthcheck.ts";
import { handleSnapshot } from "../snapshot.ts";
import { handleTestMatrix } from "../test-matrix.ts";
import { handleVrt, vrtList } from "../vrt.ts";
import { handleWatch } from "../watch.ts";
import { colorThreshold, screenshotDiffCommand } from "./artifacts.ts";
import {
	argvActions,
	argvPageCommand,
	argvSessionCommand,
	argvSessionPageCommand,
	callerPath,
	inspectCommand,
	invalidArguments,
	parsedContextCommand,
	parsedPageCommand,
	parsedSessionCommand,
	positionals,
	sessionCommandGroup,
} from "./definition.ts";
import {
	snapshotViewAliases,
	snapshotViewInput,
	snapshotViewOptions,
} from "./snapshot-options.ts";

function shareFlow(action: "export" | "import" | "publish" | "install") {
	return parsedSessionCommand({
		description: {
			export: "Copy a flow to the current directory",
			import: "Install a flow file globally",
			publish: "Install a project flow globally",
			install: "Install a flow from GitHub",
		}[action],
		args: z.object({
			target: action === "import" ? callerPath() : z.string().min(1),
		}),
		run: ({ request, config, signal, input }) =>
			handleFlowShare(
				[action, input.args.target],
				config?.projectDir,
				request.cwd,
				signal,
			),
	});
}
export const workflowsCommands = {
	batch: batchCommand,
	flow: sessionCommandGroup(
		{
			description: "Run, list, or scaffold reusable command flows",
			usage: `boathook --session NAME flow run <name|./file.json> [--var key=value ...] [--continue-on-error] [--reporter <format>] [--junit-property key=value ...] [--dry-run] [--stream] [--webhook <url>]
boathook --session NAME flow list [--shared]
boathook --session NAME flow export NAME
boathook --session NAME flow import PATH
boathook --session NAME flow install OWNER/REPO/FLOW
boathook --session NAME flow publish NAME
boathook --session NAME flow init <template> [name] [--force]

Each command step has a command and optional named input, tab, snapshotId, timeout, and json.
Use {"command":"plugin ID COMMAND"} to call an enabled plugin.
A global --timeout sets the whole flow's time budget. Steps can set shorter timeouts.
Named flows resolve in the session project's flows/ directory, then ~/.boathook/flows/.
Explicit paths and command file arguments are relative to the caller's directory.
The inventory lists page-command and captured-request flows with their source and executable status.
Use --var key=value for {{key}} placeholders. Flows support if/else and while.
Reporters: ${FLOW_REPORTER_HELP}, or a plugin-provided name.
Use --stream for newline-delimited step receipts after execution.
Built-in templates: smoke, login-smoke.`,
		},
		{
			list: inspectCommand({
				description:
					"List stored flows with their type, source, and executable status",
				options: z.object({ shared: z.boolean().optional() }),
				run: ({ input, config, request }) =>
					listFlows(config?.projectDir, request.json, input.options.shared),
			}),
			init: parsedSessionCommand({
				description: "Scaffold a reusable flow",
				args: z.object({ template: z.string(), name: z.string().optional() }),
				options: z.object({ force: z.boolean().optional() }),
				run: ({ input, config }) =>
					initFlowFromTemplate(
						input.args.template,
						input.args.name,
						input.options.force,
						config?.projectDir,
					),
			}),
			export: shareFlow("export"),
			import: shareFlow("import"),
			publish: shareFlow("publish"),
			install: shareFlow("install"),
			run: parsedSessionCommand({
				description: "Run a named flow or a JSON file",
				args: flowArguments,
				options: flowOptions,
				run: ({ request, config, customReporters, input, flowRuntime }) =>
					handleFlow(input.args, input.options, flowRuntime, {
						projectDir: config?.projectDir,
						cwd: request.cwd,
						json: request.json,
						reporters: customReporters,
					}),
			}),
		},
	),
	assert: argvPageCommand({
		description: "Assert a condition (PASS/FAIL)",
		usage: `boathook [--json] --session NAME assert <type> <args...>

Types:
  visible <selector|@ref>              Element is visible
  not-visible <selector|@ref>          Element is not visible
  text-contains <text>                 Page contains text
  text-not-contains <text>             Page does not contain text
  url-contains <substring>             URL contains substring
  url-pattern <regex>                  URL matches regex
  element-text <selector|@ref> <text>  Element text contains value
  element-count <selector|@ref> <n>    Element count matches
  permission <name> granted|denied [--var k=v ...]

Flags:
  --json (global)  Output as JSON`,
		args: positionals("type", "operands+"),
		options: z.object({ "--var": z.array(z.string()).optional() }),

		run: ({ page, target, request, config }) =>
			handleAssert(
				config,
				request.args[0] === "permission" ? page : target(),
				request.args,
			),
	}),
	healthcheck: parsedContextCommand({
		description: "Run healthcheck across configured pages",
		usage: `boathook --session NAME healthcheck [--var k=v ...] [--no-screenshots] [--reporter <format>] [--junit-property key=value ...] [--parallel] [--concurrency N] [--webhook <url>]

Flags:
  --var key=value       Pass variables for URL interpolation (repeatable)
  --no-screenshots      Skip screenshot capture
  --reporter <format>   Output format: junit (JUnit XML), json (structured JSON), markdown (human-readable Markdown)
  --junit-property k=v  Add JUnit testsuite metadata (repeatable, requires --reporter junit)
  --parallel            Check pages concurrently using separate browser tabs
  --concurrency <N>     Max pages to check in parallel (default: 5, requires --parallel)
  --webhook <url>       POST a JSON result payload to the URL on completion

Pages are defined in the session configuration.`,
		options: healthcheckOptions,
		negated: ["screenshots"],

		run: ({ input: { options }, config, signal, withPage, withScratchPage }) =>
			options.parallel
				? handleHealthcheck(config, options, { withScratchPage }, signal)
				: withPage(({ page, activeTabState: { consoleBuffer } }) =>
						handleHealthcheck(config, options, { page, consoleBuffer }, signal),
					),
	}),
	form: argvPageCommand({
		effect: "change",
		description: "Bulk fill form fields in one command",
		usage: `boathook --session NAME form --data '{"field":"value",...}'

Fills multiple form fields in a single command by matching field names/labels
to data keys. Supports text inputs, selects, checkboxes, and radio buttons.

Flags:
  --data <json>        JSON object mapping field names to values (required)

Examples:
  boathook --session NAME form --data '{"Email":"test@example.com","Password":"secret"}'
  boathook --session NAME form --data '{"Name":"John","Country":"US","Newsletter":true}'`,
		options: z.object({
			"--data": z.string().optional(),
		}),

		run: ({ target, request }) => handleForm(target(), request.args),
	}),
	"test-matrix": argvSessionCommand({
		description: "Run same flow across multiple roles in parallel",
		usage: `boathook --session NAME test-matrix --roles <role1,role2,...> --flow <flow-name> [--env <env>] [--reporter <format>] [--junit-property key=value ...]

Runs the same flow simultaneously across isolated sessions with different
authentication (roles/environments) and diffs the results. Each role maps
to an environment in the session configuration.

Flags:
  --roles <roles>      Comma-separated list of role names (required)
  --flow <name>        Flow to run for each role (required)
  --env <env>          Environment prefix (e.g., staging → looks for staging-admin, staging-viewer)
  --reporter <format>  Output format: ${FLOW_REPORTER_HELP}, or a plugin-provided reporter name
  --junit-property k=v Add JUnit testsuite metadata (repeatable, requires --reporter junit)

Examples:
  boathook --session NAME test-matrix --roles admin,viewer,guest --flow checkout
  boathook --session NAME test-matrix --roles admin,viewer --flow dashboard --reporter junit`,
		options: z.object({
			"--roles": z.string().optional(),
			"--flow": z.string().optional(),
			"--var": z.array(z.string()).optional(),
			"--env": z.string().optional(),
			"--reporter": z.string().optional(),
			"--junit-property": z.array(z.string()).optional(),
		}),

		timeoutExempt: true,
		run: ({ request, config, customReporters, runRole }) =>
			handleTestMatrix(config, request.args, {
				customReporters,
				cwd: request.cwd,
				runRole,
			}),
	}),
	"assert-ai": argvPageCommand({
		description: "AI-powered visual assertion using a vision model",
		usage: `boathook --session NAME assert-ai "<assertion>" [--model <model>] [--provider <anthropic|openai>] [--base-url <url>]

Takes a viewport screenshot and sends it to a vision model to evaluate
whether the assertion holds. Returns structured PASS/FAIL with reasoning.

Flags:
  --model <model>        Model to use (default: claude-sonnet-4-20250514 for Anthropic, gpt-4o for OpenAI)
  --provider <provider>  AI provider: anthropic (default), openai
  --base-url <url>       Custom API base URL for OpenAI-compatible providers
                         (OpenRouter, Groq, Ollama, Together, etc.)
                         Auto-selects openai provider when set.

Environment variables:
  ANTHROPIC_API_KEY      Required for Anthropic provider (default)
  OPENAI_API_KEY         Required for OpenAI provider (and compatible providers)
  OPENAI_BASE_URL        Custom base URL (alternative to --base-url flag)

Examples:
  boathook --session NAME assert-ai "the page should show a dashboard with 3 charts"
  boathook --session NAME assert-ai "there should be no error banners visible"
  boathook --session NAME assert-ai "the login form has email and password fields" --provider openai
  boathook --session NAME assert-ai "page looks correct" --base-url https://openrouter.ai/api/v1 --model anthropic/claude-sonnet-4-20250514`,
		args: positionals("assertion+"),
		options: z.object({
			"--model": z.string().optional(),
			"--provider": z.string().optional(),
			"--base-url": z.string().optional(),
		}),

		run: ({ page, request, environment }) =>
			handleAssertAi(page, request.args, environment.saveImage),
	}),
	diff: sessionCommandGroup(
		{
			description: "Compare snapshots, screenshots or page URLs",
			usage: "boathook --session NAME diff <snapshot|screenshot|url>",
		},
		{
			screenshot: screenshotDiffCommand,
			snapshot: parsedPageCommand({
				description: "Compare the current document to its latest snapshot",
				usage:
					"boathook [--json] --session NAME diff snapshot [--baseline FILE] [-s CSS] [-i] [-c] [-d N] [-u]\n\nOmitted options inherit the baseline view. Without a file, use the latest snapshot of the selected document. Save a file with --json snapshot --full. A successful comparison becomes the next baseline.",
				options: snapshotViewOptions.extend({
					baseline: callerPath().optional(),
				}),
				alias: { ...snapshotViewAliases, baseline: "b" },
				keepsSnapshot: true,
				run: ({
					target,
					request,
					identity,
					signal,
					executionDeadline,
					input: { options },
				}) =>
					handleSnapshot(target(), {
						...snapshotViewInput(options),
						compare: true,
						baselinePath: options.baseline,
						identity,
						signal,
						json: request.json,
						deadline: executionDeadline,
					}),
			}),
			url: parsedContextCommand({
				description:
					"Compare accessibility structure and optionally screenshots across URLs",
				usage:
					"boathook [--json] --session NAME diff url URL1 URL2 [--screenshot [--full] [--threshold 0..1]] [--flow FLOW] [--wait-until STRATEGY]\n\nCompare a pair of pages in a temporary tab. A Flow compares the paths from its goto steps on both deployments. Pass --var KEY=VALUE for Flow interpolation.",
				args: z.object({
					baseline: z.url({ protocol: /^https?$/ }),
					current: z.url({ protocol: /^https?$/ }),
				}),
				options: snapshotViewOptions.extend({
					screenshot: z.boolean().optional(),
					full: z.boolean().optional(),
					threshold: colorThreshold,
					flow: z.string().trim().min(1).optional(),
					var: z.array(z.string().regex(/^\w+=/)).optional(),
					waitUntil: z
						.enum(["load", "domcontentloaded", "networkidle"])
						.optional(),
				}),
				alias: snapshotViewAliases,
				keepsSnapshot: true,
				run: ({
					withScratchPage,
					request,
					config,
					executionDeadline,
					signal,
					input: { args, options },
				}) => {
					if (
						!options.screenshot &&
						(options.full || options.threshold !== undefined)
					)
						return invalidArguments(
							"--full and --threshold require --screenshot.",
						);
					if (options.var?.length && !options.flow)
						return invalidArguments("--var requires --flow.");
					return withScratchPage((page) =>
						handleDiffUrl(
							page,
							args.baseline,
							args.current,
							{
								...options,
								...snapshotViewInput(options),
								vars: options.var,
							},
							{
								config,
								cwd: request.cwd,
								json: request.json,
								deadline: executionDeadline,
								signal,
							},
						),
					);
				},
			}),
		},
	),
	crawl: argvPageCommand({
		description: "Multi-page crawl and scrape pipeline",
		usage: `boathook --session NAME crawl <url> [options]

Crawl multiple pages starting from a URL, extracting data from each page.
Uses BFS traversal with configurable depth, rate limiting, and filtering.
Discovered links stay on the starting origin by default.

Flags:
  --depth <N>              Max link-follow depth (default: 1)
  --extract <type>         Data to extract: text, links, table, meta (default: text)
  --paginate <selector>    CSS selector for pagination element (click to advance)
  --max-pages <N>          Maximum pages to visit (default: 100)
  --rate-limit <N/s>       Max requests per second (e.g., 2/s)
  --out <file>          Write JSON results to file
  --include <pattern>      Only crawl URLs matching glob pattern (repeatable)
  --exclude <pattern>      Skip URLs matching glob pattern (repeatable)
  --same-origin            Only follow links to the same origin (default)
  --allow-external         Allow following links to other public origins
  --allow-private-network  Allow external links to private-network hosts
  --dry-run                Collect URLs without extracting data
  --json (global)  Output as JSON

Examples:
  boathook --session NAME crawl https://example.com
  boathook --session NAME crawl https://example.com --depth 2 --extract links
  boathook --session NAME crawl https://example.com --depth 2 --allow-external
  boathook --session NAME crawl https://example.com --paginate ".next-page" --max-pages 10
  boathook --session NAME crawl https://example.com --rate-limit 2/s --out results.json
  boathook --session NAME crawl https://example.com --include "*blog*" --exclude "*admin*"
  boathook --session NAME crawl https://example.com --depth 3 --dry-run`,
		args: positionals("url"),
		options: z.object({
			"--depth": z.string().optional(),
			"--extract": z.string().optional(),
			"--paginate": z.string().optional(),
			"--max-pages": z.string().optional(),
			"--rate-limit": z.string().optional(),
			"--out": callerPath().optional(),
			"--include": z.string().optional(),
			"--exclude": z.string().optional(),
			"--same-origin": z.boolean().optional(),
			"--allow-external": z.boolean().optional(),
			"--allow-private-network": z.boolean().optional(),
			"--dry-run": z.boolean().optional(),
			"--robots": z.boolean().optional(),
		}),

		run: ({ page, request }) =>
			handleCrawl(page, request.args, {
				json: request.json,
			}),
	}),
	do: argvPageCommand({
		description: "Natural language browser automation via LLM",
		usage: `boathook --session NAME do "<instruction>" [--dry-run] [--provider <anthropic|openai>] [--model <model>] [--base-url <url>] [--verbose] [--env <name>]

Translates a natural language instruction into a sequence of boathook commands
using an LLM, then returns the planned commands for execution.

Flags:
  --dry-run              Show planned commands without executing
  --provider <provider>  AI provider: anthropic (default), openai
  --model <model>        Model to use (default: claude-sonnet-4-20250514 for Anthropic, gpt-4o for OpenAI)
  --base-url <url>       Custom API base URL for OpenAI-compatible providers
  --verbose              Show additional details
  --env <name>           Environment name for login steps

Environment variables:
  ANTHROPIC_API_KEY      Required for Anthropic provider (default)
  OPENAI_API_KEY         Required for OpenAI provider

Examples:
  boathook --session NAME do "go to example.com and click the login button"
  boathook --session NAME do "fill in the search box with hello and press Enter" --dry-run
  boathook --session NAME do "log in and navigate to settings" --env staging
  boathook --session NAME do "take a screenshot of the homepage" --provider openai`,
		args: positionals("instruction+"),
		options: z.object({
			"--dry-run": z.boolean().optional(),
			"--provider": z.string().optional(),
			"--model": z.string().optional(),
			"--base-url": z.string().optional(),
			"--verbose": z.boolean().optional(),
			"--env": z.string().optional(),
		}),

		run: ({ page, request }) => handleDo(page, request.args),
	}),
	vrt: argvSessionPageCommand({
		keepsSnapshot: true,
		description: "Visual regression testing workflow",
		usage: `boathook --session NAME vrt <init|baseline|check|update|list>

Subcommands:
  init                  Initialize VRT directory structure and config
  baseline [--url ...]  Capture baseline screenshots for configured pages
  check [--threshold N] Compare current screenshots against baselines
  update [--all]        Accept current screenshots as new baselines
  list                  List current baseline screenshots

Flags:
  --url <url>        URL to capture (repeatable, for baseline)
  --threshold <n>    Diff threshold percentage (default: from config, typically 5)
  --all              Update all baselines (for update)
  --only <names>     Update specific baselines (for update)
  --json (global)  Output results as JSON (for check)

Configuration is stored in .boathook/vrt/config.json. Captures run on a temporary page.
For ad hoc baselines, pass the same --url when checking.

Examples:
  boathook --session NAME vrt init
  boathook --session NAME vrt baseline --url https://example.com
  boathook --session NAME vrt check --threshold 3
  boathook --session NAME vrt update --all
  boathook --session NAME vrt list`,
		...argvActions({
			init: {},
			baseline: {
				options: z.object({ "--url": z.array(z.string()).optional() }),
			},
			check: {
				options: z.object({
					"--threshold": z.string().optional(),
					"--url": z.array(z.string()).optional(),
				}),
			},
			update: {
				options: z.object({
					"--all": z.boolean().optional(),
					"--only": z.string().optional(),
				}),
			},
			list: { inspect: ({ request }) => vrtList(request.json ?? false) },
		}),
		run: ({ page, request, withScratchPage }) => {
			const execute = (target: typeof page) =>
				handleVrt(target, request.args, { json: request.json });
			return request.args[0] === "baseline" || request.args[0] === "check"
				? withScratchPage(execute)
				: execute(page);
		},
	}),
	watch: argvPageCommand({
		description: "Watch a flow file and re-run on changes",
		usage: `boathook --session NAME watch <flow-file.json> [--var key=value]

Watches a flow file for changes and re-runs it automatically.`,
		args: z.object({ flowFile: callerPath() }),
		options: z.object({ "--var": z.array(z.string()).optional() }),

		timeoutExempt: true,
		run: ({ page, request }) => handleWatch(page, request.args),
	}),
	dev: argvSessionCommand({
		description: "Manage dev server lifecycle",
		usage: `boathook --session NAME dev <start|stop|status>

Configure in the session configuration:
  { "devServer": { "command": "npm run dev", "url": "http://localhost:3000" } }

Subcommands:
  start    Start the dev server and wait for readiness
  stop     Stop the dev server
  status   Check if dev server is running`,
		...argvActions({
			start: {},
			stop: {},
			status: { inspect: ({ config }) => handleDev(["status"], { config }) },
		}),
		run: ({ request, config }) =>
			handleDev(request.args, {
				config,
			}),
	}),
};
