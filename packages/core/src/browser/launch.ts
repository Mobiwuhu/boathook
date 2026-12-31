import { realpath } from "node:fs/promises";
import { t } from "@boathook/i18n";
import { type BrowserContextOptions, chromium } from "playwright";
import { chromeEnvironment } from "../runtime/executables.ts";
import { createLogger } from "../runtime/logger.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { closeProfileBrowser } from "./close.ts";
import { desktopSize } from "./display.ts";
import {
	loadNetworkExtension,
	stageNetworkExtension,
} from "./network-rules.ts";
import { applyStealthScripts, buildStealthUA, stealthArgs } from "./stealth.ts";

type BrowserOptions = {
	proxy?: BrowserContextOptions["proxy"];
	serviceWorkers?: BrowserContextOptions["serviceWorkers"];
	args?: string[];
	instanceArgument?: string;
	profilePath: string;
	executablePath?: string;
	headless: boolean;
	cacheDirectory: string;
};

export async function launchChrome(options: BrowserOptions) {
	const {
		instanceArgument,
		profilePath,
		cacheDirectory,
		executablePath,
		proxy,
		serviceWorkers,
		headless,
	} = options;
	const profile = await realpath(ensurePrivateDirectory(profilePath));
	const extensionDirectory = await stageNetworkExtension(cacheDirectory);
	const stealth = await buildStealthUA(executablePath ?? "chrome");
	// Own focus emulation in our page CDP session so tab keep can change it.
	const patchrightOptions = { focusControl: true };
	const context = await chromium.launchPersistentContext(profile, {
		...patchrightOptions,
		channel: "chrome",
		env: chromeEnvironment(),
		// The daemon drains requests before closing Chrome on termination signals.
		handleSIGINT: false,
		handleSIGTERM: false,
		handleSIGHUP: false,
		executablePath,
		headless,
		proxy,
		serviceWorkers,
		viewport: desktopSize,
		args: [
			...(options.args ?? []),
			...stealthArgs(stealth.userAgent),
			"--enable-unsafe-extension-debugging",
			// Restoring a cached document can leave Patchright with stale iframe IDs.
			"--disable-back-forward-cache",
			...(instanceArgument ? [instanceArgument] : []),
		],
		ignoreDefaultArgs: [
			// Preserve native throttling when a tab explicitly disables focus emulation.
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
		const networkRules = await loadNetworkExtension(
			context,
			extensionDirectory,
		).catch((error: unknown) => {
			createLogger().warn(
				t("browser.launch.chromeNetworkExtensionCurrentlyUnavailablePlease"),
				{
					error: error instanceof Error ? error.message : String(error),
				},
			);
			return undefined;
		});
		return {
			context,
			page,
			stealth,
			networkRules,
		};
	} catch (error) {
		await closeProfileBrowser(context, profile).catch((error: unknown) => {
			createLogger().warn(
				t("browser.launch.failedCloseChromeAfterLaunchFailure"),
				{
					error: String(error),
				},
			);
		});
		throw error;
	}
}
