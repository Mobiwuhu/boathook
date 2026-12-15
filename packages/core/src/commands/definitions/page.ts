import { parseCommandInput } from "@boathook/plugin-sdk";
import { type Parser, z } from "incur";
import type { Locator, Page } from "playwright";
import type { DocumentRoot } from "../../browser/tabs.ts";
import type { Response } from "../../ipc/result.ts";
import { resolveTimeout } from "../../runtime/timeout.ts";
import { handleAttr } from "../attr.ts";
import { handleClick } from "../click.ts";
import { handleElementCount } from "../element-count.ts";
import { handleEval } from "../eval.ts";
import { handleExtract } from "../extract.ts";
import { handleFill } from "../fill.ts";
import { handleGesture } from "../gesture.ts";
import { handleGoto } from "../goto.ts";
import { navigateHistory } from "../history.ts";
import { handleHover } from "../hover.ts";
import { handleHtml } from "../html.ts";
import {
	type Action,
	locatorAction,
	type TargetOptions,
} from "../locator-actions.ts";
import { handlePageEval } from "../page-eval.ts";
import { handlePress } from "../press.ts";
import { handleReload } from "../reload.ts";
import { handleRun, scriptArguments, scriptOptions } from "../run.ts";
import { handleScroll } from "../scroll.ts";
import { handleSelect } from "../select.ts";
import { handleSnapshot } from "../snapshot.ts";
import { handleText } from "../text.ts";
import { handleTitle } from "../title.ts";
import { handleUpload } from "../upload.ts";
import { handleUrl } from "../url.ts";
import { describeDisplay, getViewport, resolveViewport } from "../viewport.ts";
import { handleWait } from "../wait.ts";
import {
	argvActions,
	argvPageCommand,
	argvSessionPageCommand,
	callerPath,
	invalidArguments,
	optionFlags,
	type PageCommand,
	parsedPageCommand,
	positionals,
	sessionCommandGroup,
} from "./definition.ts";

const locatorOptions = z.object({
	name: z.string().min(1).optional(),
	selector: z.string().min(1).optional(),
	exact: z.boolean().optional(),
	index: z.string().optional(),
});
function locatorCommand<O extends z.ZodObject>(
	action: Action,
	spec: {
		description: string;
		usage: string;
		args: z.ZodObject;
		options: O;
		run: (input: {
			page: DocumentRoot;
			deadline?: number;
			locator: Locator;
			target: string;
			values: string[];
			options: Parser.parse.ReturnType<undefined, O>["options"];
			json: boolean;
		}) => Promise<Response>;
	},
): PageCommand {
	return {
		scope: "page",
		effect: action === "click" ? "activate" : "change",
		syntax: "locator",
		description: spec.description,
		usage: spec.usage,
		args: spec.args,
		options: optionFlags(spec.options),
		prepare(_name, argv) {
			const end = argv.indexOf("--");
			if (end < 0) return invalidArguments("Missing target operands.");
			try {
				const { options } = parseCommandInput<undefined, O>(
					argv.slice(0, end),
					undefined,
					spec.options,
				);
				const { name, selector, exact, index, near } = options as TargetOptions;
				const values = argv.slice(end + 1);
				const address = name ?? selector ?? values.shift();
				if (!address?.trim())
					return invalidArguments("Provide a non-empty target.");
				if (exact && !name) return invalidArguments("--exact requires --name.");
				if (
					index !== undefined &&
					(!/^[0-9]+$/.test(index) || !Number.isSafeInteger(Number(index)))
				)
					return invalidArguments("--index requires a zero-based integer.");
				if (near !== undefined && !near.trim())
					return invalidArguments("Provide non-empty --near text.");
				if (
					!name &&
					address.startsWith("@") &&
					(near !== undefined || index !== undefined)
				)
					return invalidArguments("Cannot disambiguate an element reference.");
				return {
					ok: true,
					run: ({ target, request, executionDeadline }) => {
						const page = target();
						return locatorAction(page, action, address, options, (locator) =>
							spec.run({
								deadline: executionDeadline,
								page,
								locator,
								target: address,
								values,
								options,
								json: !!request.json,
							}),
						);
					},
				};
			} catch (err) {
				return invalidArguments(
					err instanceof Error ? err.message : String(err),
				);
			}
		},
	};
}

export const pageCommands = {
	goto: parsedPageCommand({
		effect: "change",
		exclusive: ({ options }) =>
			Boolean(options.viewport || options.device || options.preset),
		description: "Navigate to URL, return page title",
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
		run: async ({ page, environment, input }) => {
			const { device, preset, viewport } = input.options;
			if (!device && !preset && !viewport)
				return handleGoto(page, input.args.url);
			const display = resolveViewport({ size: viewport, device, preset });
			await environment.setDisplay(display);
			return handleGoto(page, input.args.url, display);
		},
	}),
	text: parsedPageCommand({
		description: "Return visible text content",
		keepsSnapshot: true,
		run: ({ target }) => handleText(target()),
	}),
	snapshot: parsedPageCommand({
		description: "Show page elements with refs",
		details: "Default mode shows only interactive elements.",
		options: z.object({
			inclusive: z
				.boolean()
				.optional()
				.describe("Include structural nodes with names"),
			full: z.boolean().optional().describe("Include all nodes in the tree"),
		}),
		alias: { inclusive: "i", full: "f" },
		keepsSnapshot: true,
		run: async ({ target, request, identity, input: { options } }) => {
			return handleSnapshot(target(), {
				mode: options.full
					? "full"
					: options.inclusive
						? "inclusive"
						: "default",
				json: request.json,
				identity,
			});
		},
	}),
	run: argvSessionPageCommand({
		description: "Run a project script on the active page",
		usage:
			"boathook --session NAME run FILE [--input-json JSON | --input FILE] [-- ARG…]",
		args: scriptArguments,
		options: optionFlags(scriptOptions),
		syntax: "script",
		run: ({ page, sessionContext, request, signal }) =>
			handleRun(page, sessionContext, request.args, signal),
	}),
	click: locatorCommand("click", {
		description:
			"Click one element by reference, CSS selector or accessible name",
		usage:
			"boathook --session NAME click <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N | --near TEXT]",
		args: positionals("ref?"),
		options: locatorOptions.extend({
			near: z.string().optional(),
		}),
		run: ({ page, locator, target, options, deadline }) =>
			handleClick(page, locator, target, { near: options.near, deadline }),
	}),
	find: sessionCommandGroup(
		{
			description: "Locate an element and act on it",
			usage:
				"boathook --session NAME find role ROLE [click] [--name NAME] [--exact]",
		},
		{
			role: parsedPageCommand({
				effect: "activate",
				description:
					"Click the unique element matching an accessible role and optional name",
				usage:
					"boathook --session NAME find role ROLE [click] [--name NAME] [--exact]",
				args: z.object({
					role: z.string().min(1),
					action: z.literal("click").optional(),
				}),
				options: z.object({
					name: z.string().min(1).optional(),
					exact: z.boolean().optional(),
				}),
				run: ({ target, executionDeadline, input: { args, options } }) => {
					if (options.exact && !options.name)
						return { ok: false, error: "--exact requires --name." };
					const page = target();
					const role = args.role.toLowerCase() as Parameters<
						Page["getByRole"]
					>[0];
					return handleClick(
						page,
						page.getByRole(role, options),
						options.name ?? role,
						{ deadline: executionDeadline },
					);
				},
			}),
		},
	),
	hover: argvPageCommand({
		effect: "change",
		description: "Hover over an element by ref",
		usage: `boathook --session NAME hover <@ref> [--duration <ms>]

Flags:
  --duration <ms>   Hold the hover for the given duration (useful for delayed tooltips)`,
		args: positionals("ref"),
		options: z.object({ "--duration": z.string().optional() }),

		run: ({ target, request }) => handleHover(target(), request.args),
	}),
	fill: locatorCommand("fill", {
		description:
			"Replace one field's contents. An empty string clears the field.",
		usage:
			"boathook --session NAME fill <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N] [--] <value>",
		args: positionals("ref?", "value"),
		options: locatorOptions,
		run: ({ locator, values, json }) =>
			handleFill(locator, values[0] as string, json),
	}),
	select: locatorCommand("select", {
		description: "Choose unique options by value or exact label",
		usage:
			"boathook --session NAME select <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N] [--by value|label] [--] <option...>",
		args: positionals("ref?", "option+"),
		options: locatorOptions.extend({
			by: z.enum(["value", "label"]).optional(),
		}),
		run: ({ locator, values, options }) =>
			handleSelect(locator, values, options.by),
	}),
	scroll: argvPageCommand({
		effect: "change",
		description: "Scroll the page or an element into view",
		usage: `boathook --session NAME scroll down               Scroll down one viewport height
boathook --session NAME scroll up                 Scroll up one viewport height
boathook --session NAME scroll top                Scroll to top of page
boathook --session NAME scroll bottom             Scroll to bottom of page
boathook --session NAME scroll <@ref>             Scroll element into view
boathook --session NAME scroll <x> <y>            Scroll to coordinates`,
		args: positionals("target", "y?"),

		run: ({ target, request }) => handleScroll(target(), request.args),
	}),
	press: argvPageCommand({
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
				exclusive: ({ args, options }) => {
					if (!args.size && !options.device && !options.preset)
						throw new Error("Specify size, --device or --preset.");
					return true;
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
		description: "Run JavaScript in the selected document",
		usage: `boathook --session NAME eval <expression>

Evaluates an expression in the selected frame. Use page-eval for the whole Page.

Examples:
  boathook --session NAME eval "document.title"
  boathook --session NAME eval "document.querySelector('h1').textContent"
  boathook --session NAME eval "window.innerWidth"
  boathook --session NAME eval "getComputedStyle(document.body).backgroundColor"`,
		args: positionals("expression+"),

		syntax: "expression",
		run: ({ target, request }) => handleEval(target(), request.args),
	}),
	"page-eval": argvSessionPageCommand({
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
	wait: argvPageCommand({
		description: "Wait for a condition before proceeding",
		usage: `boathook --session NAME wait url <substring>        Wait until URL contains substring
boathook --session NAME wait url-pattern <regex>  Wait until URL matches a regular expression
boathook --session NAME wait text <string>          Wait until page text contains string
boathook --session NAME wait visible <selector|@ref>    Wait until element is visible
boathook --session NAME wait hidden <selector|@ref>     Wait until element disappears
boathook --session NAME wait network-idle           Wait until no pending network requests
boathook --session NAME wait delay <ms>                   Wait for a fixed delay (last resort)

Set --timeout before the command to change the deadline. Polls at 100ms intervals.`,
		...argvActions({
			url: { args: positionals("substring") },
			"url-pattern": { args: positionals("regex") },
			text: { args: positionals("text") },
			visible: { args: positionals("selector") },
			hidden: { args: positionals("selector") },
			"network-idle": {},
			delay: { args: z.object({ ms: z.string().regex(/^[1-9]\d*$/) }) },
		}),
		run: ({ target, request, config, executionDeadline, signal }) =>
			handleWait(
				target(),
				request.args,
				executionDeadline === undefined
					? resolveTimeout(request.timeout, config?.timeout)
					: Math.max(1, executionDeadline - performance.now()),
				signal,
			),
	}),
	url: parsedPageCommand({
		description: "Print the current page URL",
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
		description: "Read element attributes by ref",
		usage: `boathook --session NAME attr <@ref> [attribute]

Examples:
  boathook --session NAME attr @e1 href              Get a single attribute value
  boathook --session NAME attr @e1 aria-current      Check ARIA attributes
  boathook --session NAME attr @e1 class             Get class list
  boathook --session NAME attr @e1                   Show all attributes as key=value pairs`,
		args: positionals("ref", "attribute?"),

		keepsSnapshot: true,
		run: ({ target, request }) => handleAttr(target(), request.args),
	}),
	upload: argvPageCommand({
		effect: "change",
		description: "Set file(s) on a file input by ref",
		usage: `boathook --session NAME upload <@ref> <file> [file ...]

Sets one or more files on an <input type="file"> element using Playwright's setInputFiles().

Examples:
  boathook --session NAME upload @e5 /path/to/file.pdf
  boathook --session NAME upload @e5 /path/to/a.jpg /path/to/b.jpg`,
		args: z.object({ ref: z.string(), files: z.array(callerPath()).min(1) }),

		run: ({ target, request }) => handleUpload(target(), request.args),
	}),
	html: argvPageCommand({
		description: "Get page or element HTML",
		usage: `boathook --session NAME html [selector|@ref]

Without arguments, returns full page HTML.
With a selector or ref, returns outerHTML of that element.`,
		args: positionals("target?"),

		keepsSnapshot: true,
		run: ({ target, request }) => handleHtml(target(), request.args),
	}),
	title: parsedPageCommand({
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
		run: ({ target, request }) => handleElementCount(target(), request.args),
	}),
	gesture: argvPageCommand({
		effect: "change",
		description: "Perform touch gestures",
		usage: `boathook --session NAME gesture <type> [args]

Types:
  swipe <direction> [@ref]     Swipe left/right/up/down
  long-press <@ref>            Long press an element
  double-tap <@ref>            Double tap an element
  drag <@ref> --to <@ref>      Drag element to another

Flags:
  --speed <fast|slow>    Swipe speed
  --duration <ms>        Long press duration (default: 500)
  --distance <px>        Swipe distance (default: 200)`,
		args: positionals("type", "operands*"),
		options: z.object({
			"--speed": z.string().optional(),
			"--duration": z.string().optional(),
			"--distance": z.string().optional(),
			"--to": z.string().optional(),
		}),

		run: ({ page, request }) => handleGesture(page, request.args),
	}),
	extract: argvPageCommand({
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
