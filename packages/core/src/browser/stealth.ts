import { arch, platform, release } from "node:os";
import type { BrowserContext } from "playwright";

/**
 * Platform mapping for consistent fingerprinting.
 * Maps Node.js `process.platform` to the values browsers expose.
 */
function getNavigatorPlatform(): string {
	switch (platform()) {
		case "win32":
			return "Win32";
		case "darwin":
			return "MacIntel";
		default:
			return "Linux x86_64";
	}
}

/**
 * Extract the Chrome major version from a user-agent string.
 * Returns "0" if not found.
 */
function extractChromeVersion(ua: string): string {
	const match = ua.match(/Chrome\/(\d+)/);
	return match?.[1] ?? "0";
}

/**
 * Extract the full Chrome version (e.g. "146.0.7680.165") from a user-agent string.
 * Falls back to "major.0.0.0" if the full version can't be parsed.
 */
function extractChromeFullVersion(ua: string): string {
	const fullVersion = ua.match(/Chrome\/(\d+\.\d+\.\d+\.\d+)/)?.[1];
	if (fullVersion) return fullVersion;
	const major = extractChromeVersion(ua);
	return `${major}.0.0.0`;
}

/**
 * Derive high-entropy platform values from the host OS.
 */
export function getHighEntropyDefaults(): {
	platformVersion: string;
	architecture: string;
	bitness: string;
} {
	const cpuArch = arch() === "arm64" ? "arm" : "x86";

	let platformVersion: string;
	const plat = platform();
	if (plat === "darwin") {
		// macOS kernel-to-version lookup: Darwin 25.x → macOS 16, 24.x → 15, etc.
		const kernelMajor = Number.parseInt(release().split(".")[0] ?? "0", 10);
		const macOSLookup: Record<number, string> = {
			25: "16",
			24: "15",
			23: "14",
			22: "13",
			21: "12",
			20: "11",
		};
		const macOSMajor = macOSLookup[kernelMajor] ?? `${kernelMajor - 9}`;
		platformVersion = `${macOSMajor}.3.0`;
	} else if (plat === "win32") {
		platformVersion = "15.0.0";
	} else {
		platformVersion = "6.5.0";
	}

	return { platformVersion, architecture: cpuArch, bitness: "64" };
}

/**
 * Detect the installed Chrome version by running the binary with --version.
 * Returns the full version string (e.g. "146.0.7680.81").
 */
async function detectChromeVersion(channel: string): Promise<string | null> {
	const { execFileSync } = await import(
		/* i18n-technical: Browser compatibility value */ "node:child_process"
	);
	const chromePaths: Record<string, string[]> = {
		chrome: [
			/* i18n-technical: Browser compatibility value */ "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"google-chrome",
			"google-chrome-stable",
		],
	};
	const candidates = chromePaths[channel] ?? [channel];
	for (const bin of candidates) {
		try {
			// execFileSync avoids interpolating the (config-supplied) binary
			// name into a shell command
			const output = execFileSync(bin, ["--version"], {
				encoding: "utf-8",
				timeout: 5000,
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			const version = output.match(/(\d+\.\d+\.\d+\.\d+)/)?.[1];
			if (version) return version;
		} catch {
			// Try next candidate
		}
	}
	return null;
}

/**
 * Build the stealth UA string from the installed Chrome version.
 * Falls back to CDP detection if the binary version can't be determined.
 */
export async function buildStealthUA(
	channel: string,
	context?: BrowserContext,
): Promise<StealthOpts> {
	const navigatorPlatform = getNavigatorPlatform();
	const { platformVersion, architecture, bitness } = getHighEntropyDefaults();

	const fullVersion = await detectChromeVersion(channel);
	let userAgent: string;

	if (fullVersion) {
		// Build UA from the installed Chrome version
		const osInfo =
			navigatorPlatform === "MacIntel"
				? /* i18n-technical: Browser compatibility value */ "Macintosh; Intel Mac OS X 10_15_7"
				: navigatorPlatform === "Win32"
					? /* i18n-technical: Browser compatibility value */ "Windows NT 10.0; Win64; x64"
					: "X11; Linux x86_64";
		userAgent = /* i18n-technical: Browser user agent */ `Mozilla/5.0 (${osInfo}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${fullVersion} Safari/537.36`;
	} else if (context) {
		// Fallback: detect via CDP after launch
		const page = context.pages()[0];
		if (!page)
			throw new Error(
				/* i18n-technical: Browser compatibility value */ "No page available for UA detection",
			);
		const cdp = await context.newCDPSession(page);
		const { userAgent: rawUA } = (await cdp.send("Browser.getVersion")) as {
			userAgent: string;
		};
		await cdp.detach();
		userAgent = rawUA.replace("HeadlessChrome", "Chrome");
	} else {
		throw new Error(
			/* i18n-technical: Browser compatibility value */ "Cannot determine Chrome version",
		);
	}

	const chromeMajor = extractChromeVersion(userAgent);
	const chromeFullVersion = extractChromeFullVersion(userAgent);

	return {
		userAgent,
		navigatorPlatform,
		chromeMajor,
		chromeFullVersion,
		platformVersion,
		architecture,
		bitness,
	};
}

export type StealthOpts = {
	userAgent: string;
	navigatorPlatform: string;
	chromeMajor: string;
	chromeFullVersion: string;
	platformVersion: string;
	architecture: string;
	bitness: string;
};

// UA, client hints and screen dimensions are managed natively per page.
export async function applyStealthScripts(
	context: BrowserContext,
	version: string,
): Promise<void> {
	await context.addInitScript((chromeFullVersion) => {
		function makeNativeGetter(
			name: string,
			proto: object,
			valueFn: () => unknown,
		): () => unknown {
			void name;
			const getter = function (this: unknown) {
				// Reject non-objects (primitives, null, undefined)
				if (
					this == null ||
					(typeof this !== "object" && typeof this !== "function")
				) {
					throw new TypeError(
						/* i18n-technical: Browser compatibility value */ "Illegal invocation",
					);
				}
				// Walk the prototype chain to check if proto is an ancestor,
				// matching native getter behaviour without relying on instanceof
				// (which can fail across extension/page execution contexts).
				let p = Object.getPrototypeOf(this);
				while (p !== null) {
					if (p === proto) return valueFn();
					p = Object.getPrototypeOf(p);
				}
				throw new TypeError(
					/* i18n-technical: Browser compatibility value */ "Illegal invocation",
				);
			};
			return getter;
		}

		function makeNativeFunction<
			// biome-ignore lint/complexity/noBannedTypes: generic bound for callable values
			T extends Function,
		>(name: string, fn: T): T {
			void name;
			return fn;
		}

		// 1. Remove Playwright globals that fpscanner detects
		try {
			delete (globalThis as Record<string, unknown>).__pwInitScripts;
		} catch {}
		try {
			delete (globalThis as Record<string, unknown>).__playwright__binding__;
		} catch {}

		// 2. chrome.app stub — headless Chrome may be missing it
		if (typeof chrome !== "undefined") {
			const chromeAny = chrome as Record<string, unknown>;
			if (!chromeAny.app) {
				chromeAny.app = {};
			}
			const app = chromeAny.app as Record<string, unknown>;
			if (!("isInstalled" in app)) app.isInstalled = false;
			if (!("getDetails" in app))
				app.getDetails = makeNativeFunction(
					"getDetails",
					function getDetails() {
						return null;
					},
				);
			if (!("getIsInstalled" in app))
				app.getIsInstalled = makeNativeFunction(
					"getIsInstalled",
					function getIsInstalled() {
						return false;
					},
				);
			if (!("installState" in app))
				app.installState = makeNativeFunction(
					"installState",
					function installState(callback: (state: string) => void) {
						if (callback) callback("disabled");
					},
				);
			if (!("runningState" in app))
				app.runningState = makeNativeFunction(
					"runningState",
					function runningState() {
						return "cannot_run";
					},
				);
		}

		// chrome.runtime stub — real Chrome always exposes this, even without extensions.
		if (typeof chrome !== "undefined") {
			const chromeAny2 = chrome as Record<string, unknown>;
			if (!chromeAny2.runtime) {
				chromeAny2.runtime = {};
			}
			const runtime = chromeAny2.runtime as Record<string, unknown>;

			// Helper to create event objects with proper Chrome-style API
			function createChromeEvent() {
				const listeners: Array<(...args: unknown[]) => void> = [];
				return {
					addListener: makeNativeFunction(
						"addListener",
						function addListener(callback: (...args: unknown[]) => void) {
							listeners.push(callback);
						},
					),
					removeListener: makeNativeFunction(
						"removeListener",
						function removeListener(callback: (...args: unknown[]) => void) {
							const idx = listeners.indexOf(callback);
							if (idx > -1) listeners.splice(idx, 1);
						},
					),
					hasListener: makeNativeFunction(
						"hasListener",
						function hasListener(callback: (...args: unknown[]) => void) {
							return listeners.includes(callback);
						},
					),
					hasListeners: makeNativeFunction(
						"hasListeners",
						function hasListeners() {
							return listeners.length > 0;
						},
					),
				};
			}

			// Properties
			if (!("id" in runtime)) runtime.id = undefined;
			if (!("lastError" in runtime)) runtime.lastError = undefined;

			// Methods
			if (!("getManifest" in runtime))
				runtime.getManifest = makeNativeFunction(
					"getManifest",
					function getManifest() {
						return {};
					},
				);
			if (!("getURL" in runtime))
				runtime.getURL = makeNativeFunction(
					"getURL",
					function getURL(path: string) {
						return `chrome-extension://invalid/${path || ""}`;
					},
				);
			if (!("getPlatformInfo" in runtime))
				runtime.getPlatformInfo = makeNativeFunction(
					"getPlatformInfo",
					function getPlatformInfo(callback: (info: unknown) => void) {
						const info = {
							os:
								navigator.platform.indexOf("Win") > -1
									? "win"
									: navigator.platform.indexOf("Mac") > -1
										? "mac"
										: navigator.platform.indexOf("Linux") > -1
											? "linux"
											: "unknown",
							arch: "x86-64",
							nacl_arch: "x86-64",
						};
						if (callback) callback(info);
						return Promise.resolve(info);
					},
				);
			if (!("getVersion" in runtime))
				runtime.getVersion = makeNativeFunction(
					"getVersion",
					function getVersion() {
						return chromeFullVersion || "0";
					},
				);
			if (!("reload" in runtime))
				runtime.reload = makeNativeFunction("reload", function reload() {
					window.location.reload();
				});
			if (!("openOptionsPage" in runtime))
				runtime.openOptionsPage = makeNativeFunction(
					"openOptionsPage",
					function openOptionsPage(callback: () => void) {
						if (callback) callback();
						return Promise.resolve();
					},
				);
			if (!("setUninstallURL" in runtime))
				runtime.setUninstallURL = makeNativeFunction(
					"setUninstallURL",
					function setUninstallURL(_url: string, callback: () => void) {
						if (callback) callback();
						return Promise.resolve();
					},
				);
			if (!("connect" in runtime))
				runtime.connect = makeNativeFunction("connect", function connect() {
					throw new Error(
						/* i18n-technical: Browser compatibility value */ "Could not establish connection. Receiving end does not exist.",
					);
				});
			if (!("sendMessage" in runtime))
				runtime.sendMessage = makeNativeFunction(
					"sendMessage",
					function sendMessage() {
						throw new Error(
							/* i18n-technical: Browser compatibility value */ "Could not establish connection. Receiving end does not exist.",
						);
					},
				);
			if (!("connectNative" in runtime))
				runtime.connectNative = makeNativeFunction(
					"connectNative",
					function connectNative() {
						throw new Error(
							/* i18n-technical: Browser compatibility value */ "Access to native messaging requires the nativeMessaging permission.",
						);
					},
				);
			if (!("sendNativeMessage" in runtime))
				runtime.sendNativeMessage = makeNativeFunction(
					"sendNativeMessage",
					function sendNativeMessage() {
						throw new Error(
							/* i18n-technical: Browser compatibility value */ "Access to native messaging requires the nativeMessaging permission.",
						);
					},
				);

			// Events
			if (!("onMessage" in runtime)) runtime.onMessage = createChromeEvent();
			if (!("onConnect" in runtime)) runtime.onConnect = createChromeEvent();
			if (!("onInstalled" in runtime))
				runtime.onInstalled = createChromeEvent();
			if (!("onStartup" in runtime)) runtime.onStartup = createChromeEvent();
			if (!("onSuspend" in runtime)) runtime.onSuspend = createChromeEvent();
			if (!("onMessageExternal" in runtime))
				runtime.onMessageExternal = createChromeEvent();
			if (!("onConnectExternal" in runtime))
				runtime.onConnectExternal = createChromeEvent();
		}

		// 3. navigator.webdriver — left untouched. The
		// --disable-blink-features=AutomationControlled flag makes the
		// native getter return false. Replacing or deleting it is
		// detectable by CreepJS.

		// 5. navigator.connection.downlinkMax — missing in headless
		const nav = navigator as unknown as Record<string, unknown>;
		if (typeof nav.connection !== "undefined" && nav.connection !== null) {
			const conn = nav.connection as Record<string, unknown>;
			if (!("downlinkMax" in conn) || conn.downlinkMax === undefined) {
				const connProto = Object.getPrototypeOf(conn) as object;
				Object.defineProperty(connProto, "downlinkMax", {
					get: makeNativeGetter(
						"downlinkMax",
						connProto,
						() => Number.POSITIVE_INFINITY,
					),
					configurable: true,
					enumerable: true,
				});
			}
		}
	}, version);
}

/** Build Chromium launch arguments. */
export function stealthArgs(userAgent?: string): string[] {
	const args: string[] = [];

	// Disable the Blink AutomationControlled feature. This prevents the
	// engine from setting navigator.webdriver = true at the C++ level,
	// covering all execution contexts (main, workers, iframes) without
	// needing JS-level prototype patching for this property.
	args.push("--disable-blink-features=AutomationControlled");

	// Set UA at the Chromium process level so ALL contexts — including
	// ServiceWorkers and SharedWorkers — see the clean UA string.
	// This is distinct from Playwright's userAgent option (HTTP headers only)
	// and CDP Emulation.setUserAgentOverride (page/dedicated workers only).
	if (userAgent) {
		args.push(`--user-agent=${userAgent}`);
	}
	return args;
}
