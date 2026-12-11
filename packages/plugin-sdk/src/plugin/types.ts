/// <reference types="chrome-types" />

import type { z } from "incur";
import type {
	BrowserContext,
	CDPSession,
	ElementHandle,
	Page,
} from "patchright-core";

export type CommandAttachment = Readonly<{
	name: string;
	path: string;
	contentType: string;
}>;

type CommandAttachments = { attachments?: readonly CommandAttachment[] };

export type CommandFailure = CommandAttachments & {
	ok: false;
	error: string;
	code?: string;
	exitCode?: number;
};

export type JsonSuccess<Data = unknown> = CommandAttachments & {
	ok: true;
	format: "json";
	data: Data;
	space?: number;
};

export type CommandSuccess =
	| (CommandAttachments & { ok: true; data: string; format?: never })
	| JsonSuccess;

export type Response = CommandSuccess | CommandFailure;

export type NetworkRule = Omit<chrome.declarativeNetRequest.Rule, "id">;
export type NetworkRules = {
	replace(rules: readonly NetworkRule[]): Promise<void>;
};

export type StepResult = CommandAttachments & {
	stepNum: number;
	description: string;
	passed: boolean;
	error?: string;
};

export type ReporterRenderContext = {
	flowName: string;
	results: StepResult[];
	durationMs: number;
};

export type CustomReporter = {
	name: string;
	render: (ctx: ReporterRenderContext) => string;
};

export type PluginConfig = Readonly<Record<string, unknown>>;

export type PluginSessionContext<Options = unknown> = {
	/** Parsed runtime options for this plugin in the session. */
	options: Options;
	capabilities: PluginCapabilities;
	/** State shared by this plugin's commands and hooks within one session. */
	sessionState: Record<string, unknown>;
};

type CommandInvocation = {
	/** Command arguments (excluding the command name itself). */
	args: string[];
	/** Command deadline on the daemon's performance.now() clock, unset for exempt commands. */
	executionDeadline?: number;
	/** Aborted when the command exceeds its execution deadline. */
	signal?: AbortSignal;
	/** Request-level metadata. */
	request: { session?: string; json?: boolean; timeout?: number };
};

/** Context bag passed to a session command handler. */
export type SessionCommandContext<Options = unknown> = CommandInvocation &
	PluginSessionContext<Options> & {
		/** The browser context for the session. */
		context: BrowserContext;
		/** Read-only view of the configuration available to the session. */
		config: PluginConfig | null;
	};

/** A session command that also uses the selected tab. */
export type SessionPageCommandContext<Options = unknown> =
	SessionCommandContext<Options> & { page: Page };

export type PluginElement = Pick<ElementHandle, "boundingBox" | "dispose">;
export type PluginHandle = {
	asElement(): PluginElement | null;
	dispose(): Promise<void>;
};

declare const playwrightPage: Page;

/** Operations bound to one managed tab. */
export type PluginPage = Readonly<
	Pick<Page, "url" | "title" | "evaluate"> & {
		evaluateHandle<Result, Arg>(
			...args: Parameters<typeof playwrightPage.evaluateHandle<Result, Arg>>
		): Promise<PluginHandle>;
		evaluateHandle<Result>(
			...args: Parameters<typeof playwrightPage.evaluateHandle<Result>>
		): Promise<PluginHandle>;
		screenshot(
			options?: Omit<NonNullable<Parameters<Page["screenshot"]>[0]>, "mask">,
		): ReturnType<Page["screenshot"]>;
		mouse: Readonly<
			Pick<
				Page["mouse"],
				"click" | "dblclick" | "down" | "move" | "up" | "wheel"
			>
		>;
		keyboard: Readonly<
			Pick<Page["keyboard"], "down" | "insertText" | "press" | "type" | "up">
		>;
	}
>;

/** Context bag for a page command and its command hooks. */
export type CommandContext<Options = unknown> = CommandInvocation & {
	/** Snapshot of this plugin's parsed options for this invocation. */
	options: Options;
	/** The tab selected for this invocation. */
	page: PluginPage;
};

export type CommandScope = "session" | "page";

type PluginCommandMetadata = {
	/** Command name within this plugin. */
	name: string;
	/** One-line summary shown in plugin help. */
	summary: string;
	/** Optional usage override for generated command help. */
	usage?: string;
	/** If true, this command is exempt from the global timeout. */
	timeoutExempt?: boolean;
	/** Argument and flag declarations for help and parsing. */
	input?: { args?: z.ZodObject; flags?: z.ZodObject };
};

/** A compiled command contributed by a plugin. Use defineCommand to declare one. */
export type PluginCommand<
	Options = unknown,
	StoredOptions = unknown,
> = PluginCommandMetadata &
	(
		| {
				scope: "page";
				target?: never;
				handler: (ctx: CommandContext<Options>) => Promise<Response>;
				configure?: never;
		  }
		| {
				scope: "session";
				target: "page";
				handler: (ctx: SessionPageCommandContext<Options>) => Promise<Response>;
				configure?: never;
		  }
		| {
				scope: "session";
				target?: never;
				handler: (ctx: SessionCommandContext<Options>) => Promise<Response>;
				configure?: never;
		  }
		| {
				scope: "session";
				target?: never;
				handler?: never;
				/** Compute the next saved JSON. The host applies and persists it. */
				configure: (
					argv: string[],
					storedOptions: StoredOptions | undefined,
				) => Promise<ConfigCommandResult<StoredOptions>>;
		  }
	);

export type ConfigCommandResult<StoredOptions = unknown> = {
	data: unknown;
	options: StoredOptions | undefined;
};
export type NetworkObservation = {
	/** Create a protocol session for observing on-the-wire page requests. */
	open(page: Page): Promise<CDPSession>;
};
export type PluginCapabilities = {
	networkRules?: NetworkRules;
	networkObservation?: NetworkObservation;
};
export type PluginEnvironment<Options = unknown> =
	PluginSessionContext<Options> & {
		url?: string;
	};

/** Lifecycle hooks a plugin can register. */
export type PluginHooks<Options = unknown> = {
	/** Called once when the plugin is loaded at daemon startup. */
	init?: (
		context: PluginEnvironment<Options> & { config: PluginConfig | null },
	) => Promise<void>;
	/** Prepare browser-wide rules before the first navigation. */
	prepareContext?: (
		context: PluginEnvironment<Options> & { context: BrowserContext },
	) => Promise<void>;
	/** Prepare a managed tab before opening or restoring its URL. */
	preparePage?: (
		context: PluginEnvironment<Options> & { page: Page },
	) => Promise<void>;
	/** Apply new options and return an undo operation. Signal CONFIG_ROLLBACK_FAILED if recovery fails. */
	updateOptions?: (
		context: PluginEnvironment<Options> & { context: BrowserContext },
	) => Promise<() => Promise<void>>;
	/** Called before a command dispatched to a selected page. Return a Response to short-circuit. */
	beforeCommand?: (
		context: CommandContext<Options> & { command: string },
		// biome-ignore lint/suspicious/noConfusingVoidType: handlers may return nothing
	) => Promise<Response | void>;
	/** Observe the result of a command dispatched to a selected page. */
	afterCommand?: (
		context: CommandContext<Options> & {
			command: string;
			response: Readonly<Response>;
		},
	) => Promise<void>;
	/** Called on daemon shutdown. */
	cleanup?: (environment: PluginEnvironment<Options>) => Promise<void>;
};

export const PLUGIN_API_VERSION = 4;

/** The plugin definition — default-export this from your plugin file. */
export type BoathookPlugin<Options = unknown, StoredOptions = unknown> = {
	/** Unique plugin name. */
	name: string;
	/** Semver version string. */
	version: string;
	/** boathook plugin API version. */
	apiVersion: typeof PLUGIN_API_VERSION;
	/** Validate and normalize the options supplied to this plugin. */
	optionsSchema?: z.ZodType;
	/** Check whether these options are supported before changing a session. */
	validateRuntime?: (options: Options) => void;
	/** Commands contributed by this plugin. */
	commands?: PluginCommand<Options, StoredOptions>[];
	/** Custom flow reporters contributed by this plugin. */
	reporters?: CustomReporter[];
	/** Lifecycle hooks. */
	hooks?: PluginHooks<Options>;
};
