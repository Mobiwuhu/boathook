import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContextOptions } from "playwright";
import { closeProfileBrowser } from "../browser/close.ts";
import { launchChrome } from "../browser/launch.ts";
import { chromeExecutable } from "../runtime/executables.ts";

export async function withRoleBrowser<T>(
	proxy: BrowserContextOptions["proxy"],
	signal: AbortSignal,
	run: (browser: Awaited<ReturnType<typeof launchChrome>>) => Promise<T>,
): Promise<T> {
	const directory = await mkdtemp(join(tmpdir(), "boathook-role-"));
	await using resources = new AsyncDisposableStack();
	resources.defer(() => rm(directory, { recursive: true, force: true }));
	const profilePath = join(directory, "profile");
	signal.throwIfAborted();
	// Browser extension rules are scoped to Chrome's profile.
	const browser = await launchChrome({
		profilePath,
		extensionDirectory: join(directory, "network-extension"),
		executablePath: chromeExecutable(),
		headless: true,
		proxy,
	});
	let closing: Promise<void> | undefined;
	const close = () =>
		(closing ??= closeProfileBrowser(browser.context, profilePath));
	const cancel = () => {
		void close().catch(() => {});
	};
	resources.defer(close);
	resources.defer(() => signal.removeEventListener("abort", cancel));
	signal.addEventListener("abort", cancel, { once: true });
	signal.throwIfAborted();
	return await run(browser);
}
