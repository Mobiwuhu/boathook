import { z } from "incur";
import { resolveTimeout } from "../../runtime/timeout.ts";
import { handleAttr } from "../attr.ts";
import { downloadOptions, handleDownload } from "../download.ts";
import { handleElementCount } from "../element-count.ts";
import { handleEval } from "../eval.ts";
import { handleExtract } from "../extract.ts";
import { handleGoto } from "../goto.ts";
import { navigateHistory, pushHistory } from "../history.ts";
import { handleHtml } from "../html.ts";
import { handlePageEval } from "../page-eval.ts";
import { handlePress } from "../press.ts";
import { handleRead } from "../read.ts";
import { httpReadOptions } from "../read-http.ts";
import { handleReload } from "../reload.ts";
import { handleRun, scriptArguments, scriptOptions } from "../run.ts";
import { handleScroll, handleScrollIntoView, parseScroll } from "../scroll.ts";
import { handleSnapshot } from "../snapshot.ts";
import { handleText } from "../text.ts";
import { handleTitle } from "../title.ts";
import { handleUpload } from "../upload.ts";
import { handleUrl } from "../url.ts";
import { describeDisplay, getViewport, resolveViewport } from "../viewport.ts";
import { handleWait, waitArguments, waitOptions } from "../wait.ts";
import {
	argvActions,
	argvPageCommand,
	argvSessionPageCommand,
	callerPath,
	invalidArguments,
	optionFlags,
	parsedPageCommand,
	positionals,
	sessionCommandGroup,
} from "./definition.ts";
import { domCommands } from "./dom.ts";
import { findCommands } from "./find.ts";
import { inputCommands } from "./input.ts";
import {
	snapshotViewAliases,
	snapshotViewInput,
	snapshotViewOptions,
} from "./snapshot-options.ts";

export const pageCommands = {
	...domCommands,
	goto: parsedPageCommand({
		content: { source: "destination", mediaType: "text/plain" },
		effect: "change",
		plan: ({ options }) => ({
			exclusive: Boolean(options.viewport || options.device || options.preset),
		}),
		description:
			"Navigate to a URL and report title, final URL, HTTP status and redirects",
		args: z.object({ url: z.string().min(1) }),
		options: z.object({
			viewport: z
				.string()
				.min(1)
				.optional()
				.describe("Set viewport before navigating (e.g. 320x568)"),
			device: z
				.string()
				.min(1)
				.optional()
				.describe('Use a Playwright device (e.g. "iPhone SE")'),
			preset: z
				.string()
				.min(1)
				.optional()
				.describe("Use the mobile, tablet, or desktop preset"),
		}),
		run: async ({ page, environment, input, request }) => {
			const { device, preset, viewport } = input.options;
			if (!device && !preset && !viewport)
				return handleGoto(page, input.args.url, undefined, request.json);
			const display = resolveViewport({ size: viewport, device, preset });
			await environment.setDisplay(display);
			return handleGoto(page, input.args.url, display, request.json);
		},
	}),
	text: parsedPageCommand({
		content: { source: "document", mediaType: "text/plain" },
		description: "Return visible text content",
		keepsSnapshot: true,
		run: ({ target, request }) =>
			handleText(target(), request.maxOutput !== undefined),
	}),
	read: parsedPageCommand({
		content: { source: "document", mediaType: "text/plain" },
		description:
			"Read the selected rendered document or fetch an HTTP document independently",
		usage:
			"boathook --session NAME read [--outline] [--filter <text>]\nboathook read URL [--raw] [--require-md]\nboathook read URL --llms index|full",
		details:
			"URL mode makes a direct credential-free HTTP GET outside Chrome. URL mode is available in the CLI. Flows read the selected rendered document.",
		args: z.object({ url: z.string().min(1).optional() }),
		options: httpReadOptions.extend({
			outline: z
				.boolean()
				.optional()
				.describe("Render headings at their original levels"),
			filter: z
				.string()
				.trim()
				.min(1)
				.optional()
				.describe("Keep passages with this literal text and their headings"),
		}),
		keepsSnapshot: true,
		plan: ({ args, options }) => {
			if (args.url !== undefined)
				throw new Error(
					"Use the CLI for read URL. Browser commands and Flows read the selected rendered document.",
				);
			if (options.raw || options.requireMd || options.llms)
				throw new Error("--raw, --require-md and --llms require a URL.");
			return {};
		},
		run: ({ target, input, request }) =>
			handleRead(target(), input.options, request.json),
	}),
	snapshot: parsedPageCommand({
		content: {
			source: "document",
			mediaType: "application/vnd.boathook.snapshot",
		},
		description:
			"Show the selected document's accessibility tree and element refs",
		usage: `boathook [--json] --session NAME snapshot [--interactive] [--selector CSS] [--depth N] [--compact] [--urls] [--delta] [--full]

  -i, --interactive   Keep interactive elements, headings, status and dialog context
  -s, --selector CSS  Show a single subtree in the selected document
  -d, --depth N       Limit displayed nesting, with root nodes at depth 0
  -c, --compact       Remove unnamed grouping containers while keeping their contents
  -u, --urls          Show resolved HTTP(S) link destinations without credentials, queries or fragments
      --delta        Show changes since the latest successful snapshot with the same view
      --full         Return the full tree and reset the baseline for this view

A visible modal limits the default view. Explicit background scopes are read-only.
Without a live matching baseline, --delta returns a full snapshot.
Each successful snapshot replaces the previous refs in this tab. JSON deltas carry the current refs by tree path.`,
		options: snapshotViewOptions.extend({
			delta: z.boolean().optional(),
			full: z.boolean().optional(),
		}),
		alias: snapshotViewAliases,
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
				deadline: executionDeadline,
				json: request.json,
				identity,
				signal,
			}),
	}),
	run: argvSessionPageCommand({
		content: { source: "mixed" },
		description: "Run a project script on the active page",
		usage:
			"boathook --session NAME run FILE [--input-json JSON | --input FILE] [-- ARG…]",
		args: scriptArguments,
		options: optionFlags(scriptOptions),
		syntax: "script",
		run: ({ page, sessionContext, request, signal }) =>
			handleRun(page, sessionContext, request.args, signal),
	}),
	...inputCommands,
	find: findCommands,
	scroll: parsedPageCommand({
		inputUse: "direct",
		syntax: "delimited",
		effect: "change",
		description:
			"Scroll the selected frame or a container and report actual movement",
		usage: `boathook --session NAME scroll [up|down|left|right] [distance] [--selector CSS_OR_REF]
boathook --session NAME scroll <top|bottom>
boathook --session NAME scroll <x> <y>

Distances and coordinates are in CSS pixels. Without a distance, up and down
scroll the frame by one viewport height. Bare scroll, left, right, and an
explicit container default to 300 pixels.`,
		args: z.object({
			target: z
				.string()
				.optional()
				.describe("Direction, top, bottom, or the horizontal coordinate"),
			distanceOrY: z
				.string()
				.optional()
				.describe("Relative distance in CSS pixels or the vertical coordinate"),
		}),
		options: z.object({
			selector: z
				.string()
				.optional()
				.describe(
					"Scroll only this container in the selected frame, addressed by CSS or @ref",
				),
		}),
		run: ({ target, request, executionDeadline, input }) => {
			const { selector } = input.options;
			const { target: destination, distanceOrY: value } = input.args;
			let operation: ReturnType<typeof parseScroll>;
			try {
				if (selector?.trim() === "")
					return invalidArguments("Provide a non-empty --selector.");
				operation = parseScroll(destination, value, selector);
			} catch (error) {
				return invalidArguments(
					error instanceof Error ? error.message : String(error),
				);
			}
			return handleScroll(target(), operation, {
				selector,
				deadline: executionDeadline,
				json: request.json,
			});
		},
	}),
	scrollintoview: parsedPageCommand({
		inputUse: "direct",
		effect: "change",
		description:
			"Scroll a CSS selector or element reference into view in the selected frame",
		args: z.object({
			target: z
				.string()
				.refine((value) => value.trim() !== "", "Provide a non-empty target.")
				.describe("CSS selector or @ref"),
		}),
		run: ({ target, request, input, executionDeadline }) =>
			handleScrollIntoView(target(), input.args.target, {
				deadline: executionDeadline,
				json: request.json,
			}),
	}),
	press: argvPageCommand({
		inputUse: "chords",
		effect: "change",
		description: "Send keyboard key presses",
		usage: `boathook --session NAME press <key> [key ...]

Press one or more keys sequentially. Supports single keys, combinations
with +, and multiple keys in one command.

Examples:
  boathook --session NAME press Tab                 Single key
  boathook --session NAME press Tab Tab Tab         Multiple sequential keys
  boathook --session NAME press Shift+Tab           Key combination
  boathook --session NAME press Escape              Close modals/popovers
  boathook --session NAME press Enter               Submit/activate
  boathook --session NAME press ArrowDown           Navigate within menus
  boathook --session NAME press Control+a           Select all

Key names follow Playwright conventions (Tab, Enter, Escape, ArrowDown, etc.).`,
		args: positionals("keys+"),
		run: ({ page, request }) => handlePress(page, request.args),
	}),
	viewport: sessionCommandGroup(
		{
			description:
				"Inspect the actual viewport or configure this tab and future tabs",
			usage: `boathook --session NAME viewport get              Show current viewport size
boathook --session NAME viewport set <width> <height> [scale]   Set viewport and optional pixel ratio
boathook --session NAME viewport set <WxH>            Set viewport (e.g. 320x568)

Flags:
  --device <name>    Use a Playwright device (e.g. "iPhone SE", "iPad (gen 7)")
  --preset <name>    Use a preset: mobile (375x667), tablet (768x1024), desktop (1440x900)`,
		},
		{
			get: parsedPageCommand({
				description:
					"Show actual geometry, settings, new-tab defaults and differences",
				keepsSnapshot: true,
				run: ({ environment, request }) =>
					getViewport(environment, request.json),
			}),
			set: parsedPageCommand({
				description: "Set the viewport size",
				plan: ({ args, options }) => {
					if (!args.size && !options.device && !options.preset)
						throw new Error("Specify size, --device or --preset.");
					return { exclusive: true };
				},
				args: positionals("size?", "height?", "scale?"),
				options: z.object({
					device: z.string().optional(),
					preset: z.string().optional(),
				}),

				run: async ({ environment, input }) => {
					const display = resolveViewport({ ...input.args, ...input.options });
					await environment.setDisplay(display);
					return {
						ok: true,
						data: `Viewport set to ${describeDisplay(display)}`,
					};
				},
			}),
		},
	),
	eval: argvPageCommand({
		content: { source: "document" },
		description: "Run JavaScript in the selected document",
		usage: `boathook --session NAME eval <expression>
boathook --session NAME eval --stdin
boathook --session NAME eval --base64 <encoded>

Evaluates an expression in the selected frame. Use page-eval for the whole Page.
Choose one source. Standard input and Base64 must be UTF-8 and at most 128 KiB when decoded.

Examples:
  boathook --session NAME eval "document.title"
  boathook --session NAME eval "document.querySelector('h1').textContent"
  boathook --session NAME eval "window.innerWidth"
  boathook --session NAME eval "getComputedStyle(document.body).backgroundColor"`,
		args: z.object({ expression: z.array(z.string()).optional() }),
		options: z.object({
			"--stdin": z
				.boolean()
				.optional()
				.describe("Read the expression from standard input (CLI only)"),
			"--base64": z
				.string()
				.optional()
				.describe("Decode a Base64 UTF-8 expression"),
		}),

		syntax: "expression",
		run: ({ target, request }) => handleEval(target(), request.args),
	}),
	"page-eval": argvSessionPageCommand({
		content: { source: "page" },
		description: "Run Playwright page-level operations",
		usage: `boathook --session NAME page-eval <expression>

Evaluates an expression with access to the Playwright \`page\` object.
Supports async/await. Returns the result as a string.

Examples:
  boathook --session NAME page-eval "await page.title()"
  boathook --session NAME page-eval "page.url()"
  boathook --session NAME page-eval "page.viewportSize()"
  boathook --session NAME page-eval "await page.evaluate(() => document.title)"`,
		args: positionals("expression+"),

		syntax: "expression",
		run: ({ page, request }) => handlePageEval(page, request.args),
	}),
	download: parsedPageCommand({
		inputUse: "pointer",
		effect: "activate",
		description:
			"Click a single target and save its new download after checking the file",
		args: z.object({
			selector: z.string().trim().min(1),
			path: callerPath().min(1).meta({ callerPath: true }),
		}),
		options: downloadOptions,
		run: (ctx) =>
			handleDownload(
				ctx,
				ctx.input.options,
				ctx.input.args.path,
				ctx.input.args.selector,
			),
	}),
	wait: parsedPageCommand({
		description:
			"Wait for a condition in the selected document or a fixed duration",
		usage: `boathook --session NAME wait <selector|@ref> [--state visible|hidden|attached|detached]
boathook --session NAME wait <ms>
boathook --session NAME wait --text <text>
boathook --session NAME wait --url <pattern> [--url-match glob|substring|regex]
boathook --session NAME wait --load <load|domcontentloaded|networkidle>
boathook --session NAME wait --fn <expression>
boathook --session NAME wait --download [path] [--expect-type MIME] [--expect-min-size BYTES] [--expect-max-size BYTES]

--download claims the oldest unclaimed download on this tab, or waits for the next one.
Without a path the returned file lasts only for the current browser context.

Choose one mode. --state only applies to selectors and defaults to visible.
--text matches a case-sensitive substring of visible body text.
--url uses a glob if the pattern contains *, otherwise a literal substring.
Glob matches the whole URL and * spans any characters. Use --url-match to
choose an explicit mode. Regex uses JavaScript regular expression source.
--load checks the selected document's current load state. Use networkidle
only when the page is expected to become quiet.
--fn waits for a truthy synchronous JavaScript expression in the selected frame.
Set global --timeout before wait to change the execution budget.`,
		args: waitArguments,
		options: waitOptions,
		plan: ({ args, options }) => {
			const {
				download,
				expectType,
				expectMinSize,
				expectMaxSize,
				...conditions
			} = options;
			if (download !== undefined) {
				if (
					args.target !== undefined ||
					Object.values(conditions).some((v) => v !== undefined)
				)
					throw new Error(
						"--download cannot be combined with another wait condition.",
					);
			} else if (
				expectType !== undefined ||
				expectMinSize !== undefined ||
				expectMaxSize !== undefined
			)
				throw new Error("File expectations require --download.");
			return {};
		},
		run: (ctx) => {
			const { target, request, config, executionDeadline, signal, input } = ctx;
			if (input.options.download !== undefined)
				return handleDownload(ctx, input.options, input.options.download);
			return handleWait(
				target,
				input.args.target,
				input.options,
				executionDeadline === undefined
					? resolveTimeout(request.timeout, config?.timeout)
					: Math.max(1, executionDeadline - performance.now()),
				signal,
				!!request.json,
			);
		},
	}),
	url: parsedPageCommand({
		content: { source: "page", mediaType: "text/plain" },
		description: "Print the current page URL",
		keepsSnapshot: true,
		run: ({ page }) => handleUrl(page),
	}),
	pushstate: parsedPageCommand({
		content: { source: "destination" },
		effect: "change",
		description:
			"Push a same-origin history entry and dispatch popstate in the main document",
		args: z.object({
			url: z
				.string()
				.min(1)
				.describe("Absolute URL or relative path on the current origin"),
		}),
		run: ({ page, input }) => pushHistory(page, input.args.url),
	}),
	back: parsedPageCommand({
		effect: "change",
		description: "Navigate back in history",
		run: ({ page }) => navigateHistory(page, "back"),
	}),
	forward: parsedPageCommand({
		effect: "change",
		description: "Navigate forward in history",
		run: ({ page }) => navigateHistory(page, "forward"),
	}),
	reload: argvPageCommand({
		effect: "change",
		description: "Reload the current page",
		usage: `boathook --session NAME reload [--hard]

Flags:
  --hard   Clear browser cache before reloading`,
		options: z.object({ "--hard": z.boolean().optional() }),

		run: ({ page, request }) => handleReload(page, request.args),
	}),
	attr: argvPageCommand({
		content: { source: "document", mediaType: "text/plain" },
		description:
			"List all attributes on a snapshot ref. Use get attr for one attribute.",
		usage: "boathook --session NAME attr <@ref>",
		args: positionals("ref"),
		keepsSnapshot: true,
		run: ({ target, request }) => handleAttr(target(), request.args),
	}),
	upload: argvPageCommand({
		effect: "change",
		description: "Set file(s) on a file input by selector or ref",
		usage: `boathook --session NAME upload <selector|@ref> <file> [file ...]

Sets one or more files on an <input type="file"> element using Playwright's setInputFiles().

Examples:
  boathook --session NAME upload @e5 /path/to/file.pdf
  boathook --session NAME upload '#files' /path/to/a.jpg /path/to/b.jpg`,
		args: z.object({
			target: z.string().min(1),
			files: z.array(callerPath()).min(1),
		}),

		run: ({ target, request }) => handleUpload(target(), request.args),
	}),
	html: argvPageCommand({
		content: { source: "document", mediaType: "text/html" },
		description: "Get page or element HTML",
		usage: `boathook --session NAME html [selector|@ref]

Without arguments, returns full page HTML.
With a selector or ref, returns outerHTML of that element.`,
		args: positionals("target?"),

		keepsSnapshot: true,
		run: ({ target, request }) => handleHtml(target(), request.args),
	}),
	title: parsedPageCommand({
		content: { source: "page", mediaType: "text/plain" },
		description: "Get the page title",
		keepsSnapshot: true,
		run: ({ page }) => handleTitle(page),
	}),
	"element-count": argvPageCommand({
		description: "Count elements matching a selector",
		usage: `boathook --session NAME element-count <selector|@ref>

Returns the number of elements matching the selector.`,
		args: positionals("target"),

		keepsSnapshot: true,
		run: ({ target, request }) =>
			handleElementCount(target(), request.args, request.json),
	}),
	extract: argvPageCommand({
		content: { source: "document" },
		description: "Extract structured data from the page",
		usage: `boathook [--json] --session NAME extract <subcommand> [args]

Subcommands:
  table <selector|@ref>              Extract HTML table as structured data
  links [--filter <pattern>]         Extract all links with href and text
  meta                               Extract meta tags, Open Graph, Twitter Card, JSON-LD
  select <selector> [--attr <name>]  Extract matching elements' text or attribute

Flags:
  --json (global)  Output as JSON
  --csv               Output table as CSV (table subcommand only)
  --filter <pattern>  Filter links by URL pattern (links subcommand only)
  --attr <name>       Extract specific attribute (select subcommand only)

Examples:
  boathook --session NAME extract table "table.results"
  boathook --session NAME extract links --filter "example\\.com"
  boathook --json --session NAME extract meta
  boathook --session NAME extract select "h2" --attr id`,
		...argvActions({
			table: {
				args: positionals("selector"),
				options: z.object({ "--csv": z.boolean().optional() }),
			},
			links: { options: z.object({ "--filter": z.string().optional() }) },
			meta: {},
			select: {
				args: positionals("selector"),
				options: z.object({ "--attr": z.string().optional() }),
			},
		}),
		run: ({ target, request }) =>
			handleExtract(target(), request.args, {
				json: request.json,
			}),
	}),
};
