import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { CDPSession } from "playwright";
import { driverCall } from "../runtime/timeout.ts";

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
		await driverCall(signal, () =>
			client.send("Page.setWebLifecycleState", { state: "active" }),
		);
	await driverCall(signal, () =>
		client.send("Emulation.setFocusEmulationEnabled", {
			enabled: settings.focusEmulated,
		}),
	);
	if (settings.frozen) {
		// Chrome can immediately resume a frozen visible page.
		const deadline = performance.now() + 1000;
		while (true) {
			const { result } = await driverCall(signal, () =>
				client.send("Runtime.evaluate", {
					expression: "document.visibilityState",
					returnByValue: true,
				}),
			);
			if (result.value === "hidden") break;
			if (performance.now() >= deadline)
				throw new CommandError(
					"TAB_KEEP_VISIBLE",
					t("browser.lifecycle.onlyHiddenBackgroundTabCanBe"),
					2,
				);
			await Bun.sleep(50);
		}
		await driverCall(signal, () =>
			client.send("Page.setWebLifecycleState", { state: "frozen" }),
		);
	}
	return settings;
}
