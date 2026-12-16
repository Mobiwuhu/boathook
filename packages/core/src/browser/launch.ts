import { realpath } from "node:fs/promises";
import { type BrowserContextOptions, chromium } from "playwright";
import { createLogger } from "../runtime/logger.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { closeProfileBrowser } from "./close.ts";
import { desktopSize } from "./display.ts";
import {
	loadNetworkExtension,
	stageNetworkExtension,
} from "./network-rules.ts";
import { applyStealthScripts, buildStealthUA, stealthArgs } from "./stealth.ts";

export type BrowserSettings = {
	proxy?: BrowserContextOptions["proxy"];
	args?: string[];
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
	} = options;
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
			...(options.args ?? []),
			...stealthArgs(stealth.userAgent),
			"--enable-unsafe-extension-debugging",
			...(instanceArgument ? [instanceArgument] : []),
		],
		ignoreDefaultArgs: [
			// Let Chrome schedule background tabs unless a tab explicitly requests focus emulation.
			"--disable-background-timer-throttling",
			"--enable-automation",
			"--disable-extensions",
			"--disable-popup-blocking",
			"--disable-component-update",
			"--disable-default-apps",
		],
		userAgent: stealth.userAgent,
	});
	try {
		await applyStealthScripts(context, stealth.chromeFullVersion);
		const page = context.pages()[0] ?? (await context.newPage());
		const extension = await loadNetworkExtension(
			context,
			extensionDirectory,
		).catch((error: unknown) => {
			createLogger().warn("Chrome 网络扩展暂不可用，请检查 Chrome 版本。", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		});
		return {
			context,
			page,
			stealth,
			networkRules: extension?.networkRules,
			clearWebStorage: extension?.clearWebStorage,
		};
	} catch (error) {
		await closeProfileBrowser(context, profile).catch((error: unknown) => {
			createLogger().warn("Failed to close Chrome after launch failure", {
				error: String(error),
			});
		});
		throw error;
	}
}
