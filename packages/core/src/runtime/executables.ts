import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export const compiledExecutable = Bun.main.startsWith("/$bunfs/");

export function releaseDirectory(): string | undefined {
	return compiledExecutable ? dirname(dirname(process.execPath)) : undefined;
}

export function chromeExecutable(): string | undefined {
	const release = releaseDirectory();
	const bundled = release && join(release, "chrome", "chrome");
	return (
		process.env.BOATHOOK_CHROME_EXECUTABLE ??
		(bundled && existsSync(bundled) ? bundled : undefined)
	);
}

export function chromeEnvironment(
	env = process.env,
	platform = process.platform,
): NodeJS.ProcessEnv | undefined {
	if (platform !== "linux" && platform !== "darwin") return;
	const key = platform === "darwin" ? "MAC_CHROMIUM_TMPDIR" : "TMPDIR";
	const root = env[key];
	if (!root) return;
	// Chrome for Testing appends a random directory and /SingletonSocket.
	// Chromium allows 253 path bytes on macOS and 107 on Linux.
	const maxRootBytes = platform === "darwin" ? 253 - 53 : 107 - 45;
	if (Buffer.byteLength(root.replace(/\/+$/, "")) > maxRootBytes)
		return { ...env, [key]: "/tmp" };
}
