import { t } from "@boathook/i18n";
import { CommandError, definePlugin } from "@boathook/plugin-sdk";

// From the repository root:
// printf '%s\n' '{"plugins":[{"id":"timing","entry":"./examples/plugin-example.ts"}]}' |
//   boathook session start qa --url https://example.com --config -
// boathook --json --session qa plugin timing timing
export default definePlugin({
	name: "timing",
	version: "1.0.0",
	create({ command }) {
		return {
			commands: [
				command.page({
					name: "timing",
					summary: t("examples.timing.summary"),
					async run({ page }) {
						const url = page.url();
						if (url === "about:blank")
							throw new CommandError(
								"NAVIGATION_TIMING_UNAVAILABLE",
								t("examples.timing.navigateFirst"),
							);

						const timing = await page.evaluate(() => {
							const [navigation] = performance.getEntriesByType(
								"navigation",
							) as PerformanceNavigationTiming[];
							if (!navigation) return null;
							return {
								ttfb: Math.round(
									navigation.responseStart - navigation.requestStart,
								),
								domContentLoaded: Math.round(
									navigation.domContentLoadedEventEnd - navigation.startTime,
								),
								load: Math.round(
									navigation.loadEventEnd - navigation.startTime,
								),
								domInteractive: Math.round(
									navigation.domInteractive - navigation.startTime,
								),
								transferSize: navigation.transferSize,
							};
						});

						if (!timing)
							throw new CommandError(
								"NAVIGATION_TIMING_UNAVAILABLE",
								t("examples.timing.noTiming"),
							);
						return { url, ...timing };
					},
				}),
			],
		};
	},
});
