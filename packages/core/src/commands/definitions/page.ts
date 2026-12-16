import { z } from "incur";
import { resolveTimeout } from "../../runtime/timeout.ts";
import { handleAttr } from "../attr.ts";
import { singleElement } from "../dom-read.ts";
import { downloadOptions, handleDownload } from "../download.ts";
import { handleElementCount } from "../element-count.ts";
import { evalArguments, evalStdin, handleEval } from "../eval.ts";
import {
	extractLinks,
	extractMeta,
	extractSelect,
	extractTable,
	prepareLinkFilter,
} from "../extract.ts";
import { handleGoto } from "../goto.ts";
import { navigateHistory } from "../history.ts";
import { handleHtml } from "../html.ts";
import { elementActions, runElementAction } from "../locator-actions.ts";
import { handlePageEval } from "../page-eval.ts";
import { handlePress, releasedModifiers } from "../press.ts";
import { handleReload } from "../reload.ts";
import {
	handleRun,
	scriptArguments,
	scriptInput,
	scriptOptions,
	scriptStdin,
} from "../run.ts";
import { handleScroll, handleScrollIntoView, parseScroll } from "../scroll.ts";
import { handleSnapshot } from "../snapshot.ts";
import { handleText } from "../text.ts";
import { handleTitle } from "../title.ts";
import { handleUpload } from "../upload.ts";
import { handleUrl } from "../url.ts";
import { describeDisplay, getViewport, resolveViewport } from "../viewport.ts";
import {
	handleWait,
	parseWaitCondition,
	waitArguments,
	waitOptions,
} from "../wait.ts";
import {
	callerPath,
	commandGroup,
	invalidArguments,
	parsedContextCommand,
	parsedPageCommand,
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
		effect: "change",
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
		plan: ({ args, options }) => {
			const { device, preset, viewport } = options;
			const display =
				device || preset || viewport
					? resolveViewport({ size: viewport, device, preset })
					: undefined;
			return {
				exclusive: !!display,
				run: async ({ page, environment, request }) => {
					if (display) await environment.setDisplay(display);
					return handleGoto(page, args.url, display, request.json);
				},
			};
		},
	}),
	text: parsedPageCommand({
		description: "Read rendered text from the document or a single element",
		usage: "boathook --session NAME text [selector|@ref]",
		args: z.object({ target: z.string().trim().min(1).optional() }),
		...elementActions.text.behavior,
		run: (context) => {
			const { target } = context.input.args;
			return target === undefined
				? handleText(context.target())
				: runElementAction(
						context,
						target,
						(root) => singleElement(root, target),
						elementActions.text.run,
					);
		},
	}),
	snapshot: parsedPageCommand({
		description:
			"Show the selected document's accessibility tree and element refs",
		usage: `boathook [--json] --session NAME snapshot [--interactive] [--selector CSS] [--depth N] [--compact] [--urls]

  -i, --interactive   Keep interactive elements, headings, status and dialog context
  -s, --selector CSS  Show a single subtree in the selected document
  -d, --depth N       Limit displayed nesting, with root nodes at depth 0
  -c, --compact       Remove unnamed grouping containers while keeping their contents
  -u, --urls          Show resolved HTTP(S) link destinations without credentials, queries or fragments

A visible modal limits the default view. Explicit background scopes are read-only.
Each successful snapshot replaces the previous refs in this tab.`,
		options: snapshotViewOptions,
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
	run: parsedContextCommand({
		description: "Run a project script on the active page",
		usage:
			"boathook --session NAME run FILE [--input-json JSON | --input FILE] [-- ARG…]",
		args: scriptArguments,
		options: scriptOptions,
		syntax: "delimited",
		readCliInput: scriptStdin,
		plan: ({ args, options }) => {
			const read = scriptInput(options);
			return {
				run: async ({ request, config, withPage, sessionContext, signal }) => {
					const data = await read(
						request.cwd ?? config?.projectDir ?? process.cwd(),
					);
					return withPage(({ page }) =>
						handleRun(page, sessionContext, args, data, signal),
					);
				},
			};
		},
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
	press: parsedPageCommand({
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
		args: z.object({ keys: z.array(z.string()).min(1) }),
		plan: ({ args: { keys } }) => ({
			behavior: {
				effect: "change",
				inputUse: { releasedModifiers: releasedModifiers(keys) },
			},
			run: ({ page }) => handlePress(page, keys),
		}),
	}),
	viewport: commandGroup(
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
				plan: () => ({ inspection: true }),
				run: ({ environment, request }) =>
					getViewport(environment, request.json),
			}),
			set: parsedPageCommand({
				description: "Set the viewport size",
				args: z.object({
					size: z.string().optional(),
					height: z.string().optional(),
					scale: z.string().optional(),
				}),
				options: z.object({
					device: z.string().optional(),
					preset: z.string().optional(),
				}),

				plan: ({ args, options }) => {
					if (!args.size && !options.device && !options.preset)
						throw new Error("Specify size, --device or --preset.");
					const display = resolveViewport({ ...args, ...options });
					return {
						exclusive: true,
						run: async ({ environment }) => {
							await environment.setDisplay(display);
							return {
								ok: true,
								data: `Viewport set to ${describeDisplay(display)}`,
							};
						},
					};
				},
			}),
		},
	),
	eval: parsedPageCommand({
		description: "Run JavaScript in the selected document",
		usage: `boathook --session NAME eval <expression>
boathook --session NAME eval --stdin

Evaluates an expression in the selected frame. Use page-eval for the whole Page.
Provide one expression or read UTF-8 from stdin. The size limit is 128 KiB.

Examples:
  boathook --session NAME eval "document.title"
  boathook --session NAME eval "document.querySelector('h1').textContent"
  boathook --session NAME eval "window.innerWidth"
  boathook --session NAME eval "getComputedStyle(document.body).backgroundColor"`,
		args: z.object({
			expression: z.array(z.string()).optional().meta({ literal: true }),
		}),
		options: z.object({
			stdin: z
				.boolean()
				.optional()
				.describe("Read the expression from standard input (CLI only)"),
		}),

		syntax: "delimited",
		readCliInput: evalStdin,
		plan: ({ args, options }) => {
			const expression = evalArguments(args.expression ?? [], !!options.stdin);
			return { run: ({ target }) => handleEval(target(), expression) };
		},
	}),
	"page-eval": parsedContextCommand({
		description: "Run Playwright page-level operations",
		usage: `boathook --session NAME page-eval <expression>

Evaluates an expression with access to the Playwright \`page\` object.
Supports async/await. Returns the result as a string.

Examples:
  boathook --session NAME page-eval "await page.title()"
  boathook --session NAME page-eval "page.url()"
  boathook --session NAME page-eval "page.viewportSize()"
  boathook --session NAME page-eval "await page.evaluate(() => document.title)"`,
		args: z.object({
			expression: z
				.array(z.string(), "Missing expression.")
				.min(1, "Missing expression.")
				.refine((words) => !!words.join(" ").trim(), "Missing expression.")
				.meta({ literal: true }),
		}),
		syntax: "delimited",
		run: ({ withPage, input }) =>
			withPage(({ page }) => handlePageEval(page, input.args.expression)),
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
Multiple matches fail. A missing selector satisfies hidden or detached.
A ref must still identify its original node when the wait begins.
--text matches a case-sensitive substring of visible body text.
--url checks the selected document. It uses a glob if the pattern contains *, otherwise a literal substring.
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
				return { run: (ctx) => handleDownload(ctx, options, download) };
			}
			if (
				expectType !== undefined ||
				expectMinSize !== undefined ||
				expectMaxSize !== undefined
			)
				throw new Error("File expectations require --download.");
			const condition = parseWaitCondition(args.target, options);
			if ("error" in condition) throw new Error(condition.error);
			return {
				run: ({ target, request, config, executionDeadline, signal }) =>
					handleWait(
						target,
						args.target,
						options,
						executionDeadline === undefined
							? resolveTimeout(request.timeout, config?.timeout)
							: Math.max(1, executionDeadline - performance.now()),
						signal,
						!!request.json,
						condition,
					),
			};
		},
	}),
	url: parsedPageCommand({
		description: "Print the top-level tab URL, independent of frame selection",
		keepsSnapshot: true,
		run: ({ page }) => handleUrl(page),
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
	reload: parsedPageCommand({
		effect: "change",
		description: "Reload the current page",
		usage: `boathook --session NAME reload [--hard]

Flags:
  --hard   Clear browser cache before reloading`,
		options: z.object({ hard: z.boolean().optional() }),
		plan: ({ options }) => ({ exclusive: options.hard }),

		run: ({ page, input }) => handleReload(page, input.options.hard),
	}),
	attr: parsedPageCommand({
		description:
			"Read one attribute or list all attributes on a single element",
		usage: "boathook --session NAME attr <selector|@ref> [attribute]",
		args: z.object({
			target: z.string().trim().min(1),
			attribute: z.string().trim().min(1).optional(),
		}),
		keepsSnapshot: true,
		run: ({ target, request, input }) =>
			handleAttr(
				target(),
				input.args.target,
				input.args.attribute,
				request.json,
			),
	}),
	upload: parsedPageCommand({
		effect: "change",
		description: "Set file(s) on a file input by selector or ref",
		usage: `boathook --session NAME upload <selector|@ref> <file> [file ...]

Sets one or more files on an <input type="file"> element using Playwright's setInputFiles().

Examples:
  boathook --session NAME upload @e5 /path/to/file.pdf
  boathook --session NAME upload '#files' /path/to/a.jpg /path/to/b.jpg`,
		args: z.object({
			target: z.string().min(1),
			files: z.array(callerPath().min(1).meta({ callerPath: true })).min(1),
		}),

		run: ({ target, input, executionDeadline }) =>
			handleUpload(target(), input.args, executionDeadline),
	}),
	html: parsedPageCommand({
		description: "Read document or element HTML",
		usage: `boathook --session NAME html [selector|@ref] [--inner]

Defaults to the document root or the specified element. Use --inner to read its contents.`,
		args: z.object({ target: z.string().trim().min(1).optional() }),
		options: z.object({ inner: z.boolean().optional() }),
		keepsSnapshot: true,
		run: ({ target, request, input, executionDeadline }) =>
			handleHtml(target(), input.args.target, {
				inner: input.options.inner,
				json: request.json,
				deadline: executionDeadline,
			}),
	}),
	title: parsedPageCommand({
		description: "Get the top-level tab title, independent of frame selection",
		keepsSnapshot: true,
		run: ({ page }) => handleTitle(page),
	}),
	"element-count": parsedPageCommand({
		description: "Count elements matching a selector",
		usage: `boathook --session NAME element-count <selector|@ref>

Returns the number of elements matching the selector.`,
		args: z.object({
			target: z.string("Usage: element-count <selector|@ref>").trim().min(1),
		}),

		keepsSnapshot: true,
		run: ({ target, input, request }) =>
			handleElementCount(target(), input.args.target, request.json),
	}),
	extract: commandGroup(
		{
			description: "Extract structured data from the page",
			usage: `boathook [--json] --session NAME extract table <selector|@ref> [--csv]
boathook [--json] --session NAME extract links [--filter <regex>]
boathook [--json] --session NAME extract meta
boathook [--json] --session NAME extract select <selector|@ref> [--attr <name>]`,
		},
		{
			table: parsedPageCommand({
				description: "Extract one HTML table as structured data",
				args: z.object({ selector: z.string().trim().min(1) }),
				options: z.object({ csv: z.boolean().optional() }),
				keepsSnapshot: true,
				run: ({ target, input, request, executionDeadline }) =>
					extractTable(target(), input.args.selector, {
						csv: input.options.csv,
						json: request.json,
						deadline: executionDeadline,
					}),
			}),
			links: parsedPageCommand({
				description:
					"Extract link text and addresses, optionally filtering the addresses with a regex",
				options: z.object({ filter: z.string().min(1).optional() }),
				keepsSnapshot: true,
				plan: ({ options }) => {
					const filter = prepareLinkFilter(options.filter);
					return {
						run: ({ target, request }) =>
							extractLinks(target(), filter, request.json),
					};
				},
			}),
			meta: parsedPageCommand({
				description: "Extract metadata from the document",
				keepsSnapshot: true,
				run: ({ target, request }) => extractMeta(target(), request.json),
			}),
			select: parsedPageCommand({
				description: "Extract the matching elements' text or an attribute",
				args: z.object({ selector: z.string().trim().min(1) }),
				options: z.object({
					attr: z
						.string()
						.regex(/^\S+$/, "Expected an attribute name.")
						.optional(),
				}),
				keepsSnapshot: true,
				run: ({ target, input, request }) =>
					extractSelect(
						target(),
						input.args.selector,
						input.options.attr,
						request.json,
					),
			}),
		},
	),
};
