/// <reference types="chrome-types" />

import type { z } from "incur";
import type { BrowserContext, ElementHandle, Page } from "patchright-core";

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

export type PluginExecution = Readonly<{
	signal: AbortSignal;
	/** Time left in the daemon's execution budget, or undefined if unbounded. */
	remainingMs(): number | undefined;
}>;

export type PluginConfig<Options = unknown, Stored = unknown> = Readonly<{
	current: Options extends object ? Readonly<Options> : Options;
	/** Return the request from run to commit the edited options. */
	change(
		edit: (saved: Stored | undefined) => {
			options: Stored | undefined;
			data: unknown;
		},
	): symbol;
}>;

type PageInvocation = { page: PluginPage; execution: PluginExecution };
type SessionInvocation<Options, Stored> = {
	config: PluginConfig<Options, Stored>;
	execution: PluginExecution;
};

export type PageCommandContext<Input = unknown> = PageInvocation & {
	input: Input;
};
export type SessionCommandContext<
	Input = unknown,
	Options = unknown,
	Stored = unknown,
> = SessionInvocation<Options, Stored> & { input: Input };

export type InspectionContext<Input = unknown, Options = unknown> = {
	config: Pick<PluginConfig<Options>, "current">;
	execution: PluginExecution;
	input: Input;
};

type Action<Scope extends string, Context> = {
	scope: Scope;
	prepare(argv: string[]): (context: Context) => unknown;
};

export type PluginCommand<Options = unknown, Stored = unknown> = {
	name: string;
	summary: string;
	usage?: string;
	input: { args?: z.ZodObject; flags?: z.ZodObject };
} & (
	| Action<"page", PageInvocation>
	| Action<"session", SessionInvocation<Options, Stored>>
	| Action<"inspect", Omit<InspectionContext<unknown, Options>, "input">>
);

type RegisterCleanup = (cleanup: () => void | Promise<void>) => void;

export type PluginInstance<Options = unknown, Stored = unknown> = {
	commands?: readonly PluginCommand<Options, Stored>[];
	reporters?: readonly CustomReporter[];
	/** Install context-wide behavior before the host navigates any page. */
	prepareContext?(context: {
		context: BrowserContext;
		options: Options;
		url?: string;
		capabilities: { networkRules?: NetworkRules };
		onDispose: RegisterCleanup;
	}): void | Promise<void>;
	/** Prepare a managed page before commands may use it. */
	preparePage?(context: {
		page: PluginPage;
		rawPage: Page;
		onDispose: RegisterCleanup;
	}): void | Promise<void>;
	/** Apply options to live resources. Register undo operations as resources change. */
	applyOptions?(context: {
		previous: Options;
		next: Options;
		execution: PluginExecution;
		onRollback: RegisterCleanup;
	}): void | Promise<void>;
};

export const PLUGIN_API_VERSION = 6;

/** The default export produced by definePlugin. */
export type BoathookPlugin = {
	name: string;
	version: string;
	apiVersion: typeof PLUGIN_API_VERSION;
	optionsSchema?: z.ZodType;
	create(): PluginInstance;
};
