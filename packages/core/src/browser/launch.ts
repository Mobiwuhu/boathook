import { realpath } from "node:fs/promises";
import { type BrowserContextOptions, chromium } from "playwright";
import { createLogger } from "../runtime/logger.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { closeProfileBrowser } from "./close.ts";
import { type ColorScheme, desktopSize } from "./display.ts";
import {
	loadNetworkExtension,
	stageNetworkExtension,
} from "./network-rules.ts";
import { applyStealthScripts, buildStealthUA, stealthArgs } from "./stealth.ts";

export type BrowserSettings = {
	proxy?: BrowserContextOptions["proxy"];
	args?: string[];
	userAgent?: string;
	colorScheme?: ColorScheme;
	hideScrollbars?: boolean;
};

type BrowserOptions = BrowserSettings & {
	instanceArgument?: string;
	profilePath: string;
	executablePath?: string;
	headless: boolean;
	extensionDirectory: string;
};

export async function launchChrome(options: BrowserOptions) {
	const {
		instanceArgument,
		profilePath,
		extensionDirectory,
		executablePath,
		proxy,
		headless,
		hideScrollbars,
	} = options;
	const hideScrollbarArg = "--hide-scrollbars";
	const args = (options.args ?? []).filter(
		(arg) =>
			hideScrollbars === undefined ||
			(arg !== hideScrollbarArg && !arg.startsWith(`${hideScrollbarArg}=`)),
	);
	const profile = await realpath(ensurePrivateDirectory(profilePath));
	await stageNetworkExtension(extensionDirectory);
	const stealth = await buildStealthUA(executablePath ?? "chrome");
	// Patchright accepts focusControl through its protocol to leave focus under Chrome control.
	const patchrightOptions = { focusControl: true };
	const context = await chromium.launchPersistentContext(profile, {
		...patchrightOptions,
		channel: "chrome",
		// The daemon drains requests before closing Chrome on termination signals.
		handleSIGINT: false,
		handleSIGTERM: false,
		handleSIGHUP: false,
		executablePath,
		headless,
		proxy,
		viewport: desktopSize,
		args: [
			...args,
			...(hideScrollbars === true ? [hideScrollbarArg] : []),
			...stealthArgs(stealth.userAgent),
			"--enable-unsafe-extension-debugging",
			...(instanceArgument ? [instanceArgument] : []),
		],
		ignoreDefaultArgs: [
			...(hideScrollbars === undefined ? [] : [hideScrollbarArg]),
			// Let Chrome schedule background tabs unless a tab explicitly requests focus emulation.
			"--disable-background-timer-throttling",
			"--enable-automation",
			"--disable-extensions",
			"--disable-popup-blocking",
			"--disable-component-update",
			"--disable-default-apps",
		],
		userAgent: options.userAgent ?? stealth.userAgent,
		colorScheme: options.colorScheme,
	});
	try {
		await applyStealthScripts(context, stealth.chromeFullVersion);
		// Chrome's headless switch alone does not hide classic scrollbars on all platforms.
		if (hideScrollbars ?? headless) {
			function hideDocumentScrollbars() {
				const rules = new CSSStyleSheet();
				rules.replaceSync("* { scrollbar-width: none !important; }");
				document.adoptedStyleSheets = [...document.adoptedStyleSheets, rules];
			}
			await context.addInitScript(hideDocumentScrollbars);
			await Promise.all(
				context.pages().map((page) => page.evaluate(hideDocumentScrollbars)),
			);
		}
		const page = context.pages()[0] ?? (await context.newPage());
		const networkRules = await loadNetworkExtension(
			context,
			extensionDirectory,
		).catch((error: unknown) => {
			createLogger().warn("Chrome 网络扩展暂不可用，请检查 Chrome 版本。", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		});
		return { context, page, stealth, networkRules, headless };
	} catch (error) {
		await closeProfileBrowser(context, profile).catch((error: unknown) => {
			createLogger().warn("Failed to close Chrome after launch failure", {
				error: String(error),
			});
		});
		throw error;
	}
}
