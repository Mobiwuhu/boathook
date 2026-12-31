import { openSync } from "node:fs";
import { dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import { chromium } from "playwright";
import {
	chromeEnvironment,
	chromeExecutable,
	compiledExecutable,
} from "../runtime/executables.ts";

function viewerAssets() {
	const assets = new Map<string, Blob>();
	if (compiledExecutable) {
		for (const file of Bun.embeddedFiles) {
			const name = (file as File).name.split("/lib/vite/traceViewer/")[1];
			if (name) assets.set(`/trace/${name}`, file);
		}
	} else {
		const manifest = Bun.resolveSync(
			"playwright-core/package.json",
			import.meta.dir,
		);
		const cwd = join(dirname(manifest), "lib/vite/traceViewer");
		for (const name of new Bun.Glob("**/*").scanSync({ cwd, onlyFiles: true }))
			assets.set(`/trace/${name}`, Bun.file(join(cwd, name)));
	}
	if (!assets.has("/trace/index.html"))
		throw new Error(t("commands.trace.missingViewerAssets"));
	return assets;
}

function serveViewer(trace: string, port: number) {
	const assets = viewerAssets();
	// Pin the selected recording for the lifetime of this process. Requests never supply a file path.
	const zip = Bun.file(openSync(trace, "r"), { type: "application/zip" });
	return Bun.serve({
		hostname: "127.0.0.1",
		port,
		development: false,
		fetch(request) {
			const { hostname, pathname } = new URL(request.url);
			if (hostname !== "127.0.0.1" && hostname !== "localhost")
				return new Response(null, { status: 403 });
			if (request.method !== "GET" && request.method !== "HEAD")
				return new Response(null, { status: 405 });
			if (pathname === "/")
				return Response.redirect("/trace/index.html?trace=recording.zip");
			if (pathname === "/trace/recording.zip")
				return new Response(zip, { headers: { "Cache-Control": "no-store" } });
			const asset = assets.get(pathname);
			return asset ? new Response(asset) : new Response(null, { status: 404 });
		},
	});
}

export async function runTraceViewer(trace: string, port?: string) {
	if (!process.send) throw new Error(t("commands.trace.viewerStartupFailed"));
	try {
		const server = serveViewer(trace, Number(port ?? 0));
		const url = server.url.href;
		const desktop =
			process.platform === "darwin" ||
			process.env.DISPLAY ||
			process.env.WAYLAND_DISPLAY;
		if (desktop && port === undefined) {
			const context = await chromium.launchPersistentContext("", {
				channel: "chrome",
				env: chromeEnvironment(),
				executablePath: chromeExecutable(),
				headless: false,
				viewport: null,
				args: [`--app=${url}`, "--window-size=1280,800"],
			});
			context.once("close", () => server.stop(true));
			const page = context.pages()[0] ?? (await context.waitForEvent("page"));
			page.once("close", () => context.close());
			await page.waitForURL(`${url}trace/index.html**`);
		} else if (desktop) {
			const open = Bun.which(
				process.platform === "darwin" ? "open" : "xdg-open",
			);
			if (open)
				Bun.spawn([open, url], {
					stdio: ["ignore", "ignore", "ignore"],
				}).unref();
		}
		process.send({ url });
	} catch (error) {
		process.send({
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
