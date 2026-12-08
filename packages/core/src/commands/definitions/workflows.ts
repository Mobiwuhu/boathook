import { z } from "incur";
import { FLOW_REPORTER_HELP } from "../../flows/reporters.ts";
import type { Response } from "../../ipc/result.ts";
import { handleAssert } from "../assert.ts";
import { handleAssertAi } from "../assert-ai.ts";
import { handleCrawl } from "../crawl.ts";
import { handleDev } from "../dev.ts";
import { handleDiff } from "../diff.ts";
import { handleDo } from "../do.ts";
import { handleFlow } from "../flow.ts";
import { handleFlowShare } from "../flow-share.ts";
import { handleForm } from "../form.ts";
import { handleHealthcheck } from "../healthcheck.ts";
import { handleTestMatrix } from "../test-matrix.ts";
import { handleVrt } from "../vrt.ts";
import { handleWatch } from "../watch.ts";
import {
	argvPageCommand,
	positionals,
	type SessionInvocation,
} from "./definition.ts";

function flowSetup({
	request,
	config,
	flowSources,
	flowLoadErrors,
	customReporters,
	reloadFlows,
}: SessionInvocation): Promise<Response> | undefined {
	const action = request.args[0];
	if (action !== "list" && action !== "init") return undefined;
	return handleFlow(
		config,
		undefined,
		request.args,
		undefined,
		flowSources,
		flowLoadErrors,
		customReporters,
	).then((response) => {
		if (response.ok && action === "init") reloadFlows?.();
		return response;
	});
}

export const workflowsCommands = {
	flow: argvPageCommand({
		description: "Execute or scaffold flows",
		usage: `boathook --session NAME flow list                          List defined flows
boathook --session NAME flow init <template> [name] [--force]
boathook --session NAME flow <name> [--var k=v ...] [--continue-on-error] [--reporter <format>] [--junit-property key=value ...] [--dry-run] [--stream] [--webhook <url>]

Flags:
  --force              Overwrite an existing generated flow when using init
  --var key=value       Pass variables to flow (repeatable)
  --continue-on-error   Continue running steps even if one fails
  --reporter <format>   Output format: ${FLOW_REPORTER_HELP}, or a plugin-provided reporter name
  --junit-property k=v  Add JUnit testsuite metadata (repeatable, requires --reporter junit)
  --dry-run             Preview step plan without executing
  --stream              Emit step results as NDJSON as they complete
  --webhook <url>       POST a JSON result payload to the URL on completion

Flows can be defined in the startup JSON or as files in the project flows/ directory. Global flows in ~/.boathook/flows/
are also loaded. Inline flows take precedence over file-based flows.
Flows support conditional logic (if/else) and loops (while) with condition
expressions.

Built-in templates:
  smoke        Open a URL and verify expected text
  login-smoke  Sign in to an environment and verify a post-login cue`,
		args: positionals("actionOrName", "templateOrName?", "outputName?"),
		options: z.object({
			"--var": z.array(z.string()).optional(),
			"--continue-on-error": z.boolean().optional(),
			"--reporter": z.string().optional(),
			"--junit-property": z.array(z.string()).optional(),
			"--dry-run": z.boolean().optional(),
			"--stream": z.boolean().optional(),
			"--force": z.boolean().optional(),
			"--webhook": z.string().optional(),
		}),

		subcommands: ["list", "init"],
		withoutPage: flowSetup,
		run: ({
			page,
			request,
			activeTabState,
			config,
			wipeSession,
			flowSources,
			flowLoadErrors,
			customReporters,
		}) =>
			handleFlow(
				config,
				page,
				request.args,
				{
					consoleBuffer: activeTabState.consoleBuffer,
					networkBuffer: activeTabState.networkBuffer,
					performWipe: wipeSession,
				},
				flowSources,
				flowLoadErrors,
				customReporters,
			),
	}),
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

		run: ({ page, request, config }) =>
			handleAssert(config, page, request.args),
	}),
	healthcheck: argvPageCommand({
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
		options: z.object({
			"--var": z.array(z.string()).optional(),
			"--no-screenshots": z.boolean().optional(),
			"--reporter": z.string().optional(),
			"--junit-property": z.array(z.string()).optional(),
			"--parallel": z.boolean().optional(),
			"--concurrency": z.string().optional(),
			"--webhook": z.string().optional(),
		}),

		run: ({
			page,
			request,
			activeTabState,
			sessionContext,
			config,
			managedTabs,
		}) =>
			handleHealthcheck(
				config,
				page,
				request.args,
				{
					consoleBuffer: activeTabState.consoleBuffer,
					networkBuffer: activeTabState.networkBuffer,
					newScratchPage: () =>
						managedTabs?.newScratchPage() ?? sessionContext.newPage(),
				},
				sessionContext,
			),
	}),
	form: argvPageCommand({
		description: "Bulk fill form fields in one command",
		usage: `boathook --session NAME form --data '{"field":"value",...}' [--auto-snapshot]

Fills multiple form fields in a single command by matching field names/labels
to data keys. Supports text inputs, selects, checkboxes, and radio buttons.

Flags:
  --data <json>        JSON object mapping field names to values (required)
  --auto-snapshot      Take a snapshot after filling to refresh refs

Examples:
  boathook --session NAME form --data '{"Email":"test@example.com","Password":"secret"}'
  boathook --session NAME form --data '{"Name":"John","Country":"US","Newsletter":true}'`,
		options: z.object({
			"--data": z.string().optional(),
			"--auto-snapshot": z.boolean().optional(),
		}),

		run: ({ page, request }) => handleForm(page, request.args),
	}),
	"test-matrix": argvPageCommand({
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
			"--env": z.string().optional(),
			"--reporter": z.string().optional(),
			"--junit-property": z.array(z.string()).optional(),
		}),

		timeoutExempt: true,
		run: ({
			request,
			sessionContext,
			config,
			customReporters,
			stealthOpts,
			proxyConfig,
		}) =>
			handleTestMatrix(config, request.args, sessionContext, {
				stealthOpts,
				proxy: proxyConfig,
				customReporters,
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

		run: ({ page, request }) => handleAssertAi(page, request.args),
	}),
	diff: argvPageCommand({
		description: "Visual diff between two deployments",
		usage: `boathook --session NAME diff --baseline <url> --current <url> [--flow <name>] [--threshold <n>]

Takes screenshots at each page on both deployments and produces a visual
diff report showing what changed. Useful for PR review workflows.

Flags:
  --baseline <url>     Base deployment URL (e.g., https://main.example.com)
  --current <url>      Current deployment URL (e.g., http://localhost:3000)
  --flow <name>        Flow defining which pages to compare (uses goto steps)
  --threshold <n>      Pixel diff threshold 0-255 (default: 10)
  --var key=value      Pass variables for URL interpolation
  --no-screenshots     Skip saving individual screenshots

Examples:
  boathook --session NAME diff --baseline https://staging.app --current http://localhost:3000
  boathook --session NAME diff --baseline https://main.app --current https://feature.app --flow smoke`,
		options: z.object({
			"--baseline": z.string().optional(),
			"--current": z.string().optional(),
			"--flow": z.string().optional(),
			"--threshold": z.string().optional(),
			"--var": z.array(z.string()).optional(),
			"--no-screenshots": z.boolean().optional(),
		}),

		timeoutExempt: true,
		run: async ({
			page,
			request,
			activeTabState,
			sessionContext,
			config,
			getScratchPage,
		}) =>
			handleDiff(
				config,
				page,
				request.args,
				{
					consoleBuffer: activeTabState.consoleBuffer,
					networkBuffer: activeTabState.networkBuffer,
					scratchPage: await getScratchPage(sessionContext),
				},
				sessionContext,
			),
	}),
	"flow-share": argvPageCommand({
		description: "Export, import, and share flow definitions",
		usage: `boathook --session NAME flow-share export <name>              Export a flow to .flow.json
boathook --session NAME flow-share import <path>              Import a .flow.json file
boathook --session NAME flow-share list                       List installed shared flows
boathook --session NAME flow-share install <user/repo/flow>   Install from GitHub
boathook --session NAME flow-share publish <name>             Publish to local registry

Examples:
  boathook --session NAME flow-share export checkout
  boathook --session NAME flow-share import ./checkout.flow.json
  boathook --session NAME flow-share install acme/qa-flows/checkout
  boathook --session NAME flow-share list`,
		args: positionals("action", "target"),

		subcommands: ["export", "import", "list", "install", "publish"],
		timeoutExempt: true,
		run: ({ request, config }) => handleFlowShare(config, request.args),
	}),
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
  --output <file>          Write JSON results to file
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
  boathook --session NAME crawl https://example.com --rate-limit 2/s --output results.json
  boathook --session NAME crawl https://example.com --include "*blog*" --exclude "*admin*"
  boathook --session NAME crawl https://example.com --depth 3 --dry-run`,
		args: positionals("url"),
		options: z.object({
			"--depth": z.string().optional(),
			"--extract": z.string().optional(),
			"--paginate": z.string().optional(),
			"--max-pages": z.string().optional(),
			"--rate-limit": z.string().optional(),
			"--output": z.string().optional(),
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
	vrt: argvPageCommand({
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

Configuration is stored in .boathook/vrt/config.json.

Examples:
  boathook --session NAME vrt init
  boathook --session NAME vrt baseline --url https://example.com
  boathook --session NAME vrt check --threshold 3
  boathook --session NAME vrt update --all
  boathook --session NAME vrt list`,
		args: positionals("action", "name?"),
		options: z.object({
			"--url": z.string().optional(),
			"--threshold": z.string().optional(),
			"--all": z.boolean().optional(),
			"--only": z.string().optional(),
		}),

		subcommands: ["init", "baseline", "check", "update", "list"],
		run: ({ page, request }) =>
			handleVrt(page, request.args, {
				json: request.json,
			}),
	}),
	watch: argvPageCommand({
		description: "Watch a flow file and re-run on changes",
		usage: `boathook --session NAME watch <flow-file.json> [--var key=value]

Watches a flow file for changes and re-runs it automatically.`,
		args: positionals("flowFile"),
		options: z.object({ "--var": z.array(z.string()).optional() }),

		timeoutExempt: true,
		run: ({ page, request }) => handleWatch(page, request.args),
	}),
	dev: argvPageCommand({
		description: "Manage dev server lifecycle",
		usage: `boathook --session NAME dev <start|stop|status> [--flow <name>]

Configure in the session configuration:
  { "devServer": { "command": "npm run dev", "url": "http://localhost:3000" } }

Subcommands:
  start    Start the dev server and wait for readiness
  stop     Stop the dev server
  status   Check if dev server is running`,
		args: positionals("action"),
		options: z.object({ "--flow": z.string().optional() }),

		subcommands: ["start", "stop", "status"],
		run: ({ page, request, config }) =>
			handleDev(page, request.args, {
				config,
			}),
	}),
};
