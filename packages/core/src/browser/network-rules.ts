import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import type { NetworkRule, NetworkRules } from "@boathook/plugin-sdk";
import { CommandError } from "@boathook/plugin-sdk";
import type { BrowserContext, Worker } from "playwright";
import { ensurePrivateDirectory } from "../storage/files.ts";
import manifest from "./network-extension/manifest.json";
import workerSource from "./network-extension/worker.js" with { type: "text" };

export async function stageNetworkExtension(directory: string): Promise<void> {
	if (typeof workerSource !== "string")
		throw new Error(
			t("browser.networkRules.failedReadChromeExtensionResourcesPlease"),
		);
	ensurePrivateDirectory(directory);
	await Promise.all([
		Bun.write(join(directory, "manifest.json"), JSON.stringify(manifest)),
		Bun.write(join(directory, "worker.js"), workerSource),
	]);
}

export async function loadNetworkExtension(
	context: BrowserContext,
	directory: string,
) {
	const browser = context.browser();
	if (!browser)
		throw new Error(
			t("browser.networkRules.chromeDebuggingSessionUnavailable"),
		);
	const path = await realpath(directory);
	const cdp = await browser.newBrowserCDPSession();
	let previousWorkers: Set<Worker> | undefined;
	let id: string;
	try {
		// Chrome can restore the unpacked extension as it opens a persistent profile.
		// Loading it a second time replaces its worker during startup.
		const { extensions } = await cdp.send("Extensions.getExtensions");
		const restored = extensions.find(
			(entry) =>
				entry.enabled &&
				entry.path === path &&
				entry.name === manifest.name &&
				entry.version === manifest.version,
		);
		if (restored) {
			id = restored.id;
		} else {
			previousWorkers = new Set(context.serviceWorkers());
			({ id } = await cdp.send("Extensions.loadUnpacked", { path }));
		}
	} finally {
		await cdp.detach().catch(() => {});
	}
	const workerUrl = `chrome-extension://${id}/worker.js`;
	// Reloading a persisted extension can return before its old worker detaches.
	function isLoadedWorker(worker: Worker): boolean {
		return worker.url() === workerUrl && !previousWorkers?.has(worker);
	}
	const worker =
		context.serviceWorkers().find(isLoadedWorker) ??
		(await context.waitForEvent("serviceworker", {
			predicate: isLoadedWorker,
			timeout: 5000,
		}));
	return new NetworkRuleStore(worker);
}

export class NetworkRuleStore {
	private readonly ids = new Map<string, number[]>();
	private nextId = 1;
	private pending = Promise.resolve();

	constructor(private readonly worker: Worker) {}

	forPlugin(id: string): NetworkRules {
		return {
			replace: (rules) => {
				const update = this.pending.then(() => this.replace(id, rules));
				this.pending = update.catch(() => {});
				return update;
			},
		};
	}

	private async replace(id: string, rules: readonly NetworkRule[]) {
		const ids = this.ids.get(id) ?? [];
		// Keep reservations after failures so a retry can remove every rule owned by this plugin.
		const addRules = rules.map((rule, index) => {
			const ruleId = ids[index] ?? this.nextId++;
			ids[index] = ruleId;
			return { ...rule, id: ruleId };
		});
		if (ids.length === 0) return;
		this.ids.set(id, ids);
		const rejected = await this.worker.evaluate(
			async ({ addRules, removeRuleIds, unsupportedRegex }) => {
				const dnr = chrome.declarativeNetRequest;
				for (const { condition } of addRules) {
					if (!condition.regexFilter) continue;
					const { isSupported } = await dnr.isRegexSupported({
						regex: condition.regexFilter,
						isCaseSensitive: condition.isUrlFilterCaseSensitive,
					});
					if (!isSupported) return unsupportedRegex;
				}
				try {
					await dnr.updateSessionRules({ addRules, removeRuleIds });
					return null;
				} catch (error) {
					return error instanceof Error ? error.message : String(error);
				}
			},
			{
				addRules,
				removeRuleIds: ids,
				unsupportedRegex: t("browser.networkRules.unsupportedRegex"),
			},
		);
		if (rejected) {
			throw new CommandError(
				"NETWORK_RULES_REJECTED",
				t("browser.networkRules.chromeRejectedNetworkRulePleaseCheck", {
					rejected,
				}),
			);
		}
	}
}
