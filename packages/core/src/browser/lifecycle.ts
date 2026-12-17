import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { CDPSession } from "playwright";

export const keepModes = ["live", "throttled", "frozen"] as const;
export type KeepMode = (typeof keepModes)[number];

function keepSettings(mode: KeepMode) {
	return {
		mode,
		focusEmulated: mode === "live",
		nativeThrottling: mode === "throttled",
		frozen: mode === "frozen",
	};
}

export async function applyKeepMode(
	client: CDPSession,
	mode: KeepMode,
	signal?: AbortSignal,
) {
	const settings = keepSettings(mode);
	if (!settings.frozen)
		await client.send("Page.setWebLifecycleState", { state: "active" });
	await client.send("Emulation.setFocusEmulationEnabled", {
		enabled: settings.focusEmulated,
	});
	if (settings.frozen) {
		// Chrome can immediately resume a frozen visible page.
		const deadline = performance.now() + 1000;
		while (true) {
			signal?.throwIfAborted();
			const { result } = await client.send("Runtime.evaluate", {
				expression: "document.visibilityState",
				returnByValue: true,
			});
			if (result.value === "hidden") break;
			if (performance.now() >= deadline)
				throw new CommandError(
					"TAB_KEEP_VISIBLE",
					t("browser.lifecycle.onlyHiddenBackgroundTabCanBe"),
					2,
				);
			await Bun.sleep(50);
		}
		await client.send("Page.setWebLifecycleState", { state: "frozen" });
	}
	return settings;
}
