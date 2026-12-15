import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

function serve() {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const header = JSON.stringify(request.headers.get("user-agent"));
			const boot =
				"<script>document.documentElement.dataset.first=JSON.stringify({header:" +
				header +
				',ua:navigator.userAgent,dark:matchMedia("(prefers-color-scheme: dark)").matches,reduced:matchMedia("(prefers-reduced-motion: reduce)").matches});</script>';
			const markup =
				"<!doctype html><title>Environment settings</title>" +
				boot +
				'<style>@keyframes continuous{to{opacity:.4}}#animate{animation:continuous 1s infinite}</style><div id="animate">Motion fixture</div>';
			return new Response(markup, {
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});
		},
	});
}

type First = {
	header: string;
	ua: string;

	dark: boolean;
	reduced: boolean;
};

export async function checkSettings({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const child = serve();
	const parent = serve();
	const name = "settings";

	const marker = "Fixture-UA/17.0";
	const path = (file: string) => join(scratch, file);
	const cli = (...args: string[]) => run("--session", name, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", "--session", name, ...args)).data;
	const fail = async (...args: string[]) => {
		const result = await command(["--json", ...args]);
		assert.notEqual(result.code, 0, JSON.stringify(result));
		return JSON.parse(result.out).error;
	};
	const failPage = (...args: string[]) => fail("--session", name, ...args);
	const readFirst = async (tab?: string): Promise<First> =>
		JSON.parse(
			await cli(
				...(tab === undefined ? [] : ["--tab", tab]),
				"eval",
				"document.documentElement.dataset.first",
			),
		);
	const getPermission = (tab?: string) =>
		cli(
			...(tab === undefined ? [] : ["--tab", tab]),
			"eval",
			"navigator.permissions.query({name:'geolocation'}).then(p=>p.state)",
		);
	const position = (tab?: string) =>
		cli(
			...(tab === undefined ? [] : ["--tab", tab]),
			"eval",
			"new Promise((ok, no)=>navigator.geolocation.getCurrentPosition(p=>ok([p.coords.latitude,p.coords.longitude,p.coords.accuracy]),e=>no(e.message),{timeout:1500}))",
		).then(JSON.parse);
	sessions.add(name);

	try {
		const discovery = JSON.parse(await run("--json", "--llms-full")).data;
		for (const args of [
			["set", "geo"],
			["set", "media"],

			["session", "start"],
		]) {
			const name = args.join(" ");
			const help = JSON.parse(await run("--json", "help", ...args)).data
				.commands[0];
			assert.equal(help.name, name);
			if (args[0] === "session") {
				for (const option of ["userAgent", "colorScheme"])
					assert.ok(help.schema.options.properties[option]);
			} else {
				const command = discovery.commands.find(
					(entry: { name: string }) => entry.name === args[0],
				);
				const leaf = args.length === 1 ? command : command.actions[args[1]];
				assert.deepEqual(leaf.flags, help.flags);
			}
		}
		await run(
			"session",
			"start",
			name,
			"--url",
			parent.url.href,
			"--user-agent",
			marker,
			"--color-scheme",
			"light",
		);
		assert.deepEqual(await readFirst(), {
			header: marker,
			ua: marker,

			dark: false,
			reduced: false,
		});
		assert.equal(await getPermission(), "prompt");
		await cli("set", "geo", "-33.25", "-122.125");
		assert.deepEqual(await position(), [-33.25, -122.125, 0]);
		assert.equal(await getPermission(), "granted");
		const source = (await data("tab", "list"))[0].tabId;
		await cli("tab", "new", child.url.href, "--name", "other");
		assert.equal(await getPermission("other"), "prompt");
		await cli("tab", "new", parent.url.href, "--name", "same");
		await cli("--tab", "same", "set", "geo", "12.5", "-120");
		assert.deepEqual(await position("same"), [12.5, -120, 0]);
		// Chrome defers location delivery while the document is hidden.
		await cli("--tab", source, "tab", "keep", "live");
		assert.deepEqual(await position(source), [-33.25, -122.125, 0]);
		await cli("--tab", source, "tab", "keep", "throttled");
		await cli("--tab", source, "set", "geo", "reset");
		assert.equal((await data("--tab", source, "set", "geo")).geolocation, null);
		assert.equal(await getPermission(source), "granted");
		await cli("--tab", "same", "tab", "close");
		assert.equal(await getPermission(source), "prompt");
		await cli("--tab", source, "set", "geo", "-2", "4");
		await cli("--tab", source, "goto", child.url.href);
		assert.equal((await data("--tab", source, "set", "geo")).geolocation, null);
		assert.equal(await getPermission(source), "prompt");
		await cli("--tab", source, "goto", parent.url.href);
		assert.equal(await getPermission(source), "prompt");
		assert.equal(
			(await failPage("--tab", source, "set", "geo", "90.1", "0")).code,
			"INVALID_ARGUMENTS",
		);
		assert.equal(
			(await failPage("--tab", source, "set", "geo", "reset", "1")).code,
			"INVALID_ARGUMENTS",
		);
		await cli("tab", "new", "about:blank", "--name", "blank");
		assert.equal(
			(await failPage("--tab", "blank", "set", "geo", "0", "0")).code,
			"GEO_ORIGIN_REQUIRED",
		);
		await cli("--tab", source, "tab", "switch");
		console.log(
			"PASS 158: measured coordinates, distinct tab positions, shared origin grants, cross-origin isolation and release on reset, navigation and close",
		);

		const media = await data("set", "media", "dark", "reduced-motion");
		assert.deepEqual(media.actual, {
			colorScheme: "dark",
			reducedMotion: "reduce",
		});
		assert.deepEqual((await data("--tab", "other", "set", "media")).actual, {
			colorScheme: "light",
			reducedMotion: "no-preference",
		});
		assert.equal(
			await cli(
				"eval",
				"document.querySelector('#animate').getAnimations().length",
			),
			"1",
		);
		await cli("tab", "new", parent.url.href, "--name", "media-new");
		assert.equal((await readFirst("media-new")).dark, true);
		assert.equal((await readFirst("media-new")).reduced, true);
		assert.deepEqual((await data("set", "media", "reset")).actual, {
			colorScheme: "light",
			reducedMotion: "no-preference",
		});
		assert.equal(
			(await data("set", "media", "reduced-motion")).actual.reducedMotion,
			"reduce",
		);
		assert.equal(
			(await data("set", "media", "no-reduced-motion")).actual.reducedMotion,
			"no-preference",
		);
		assert.equal(
			(await failPage("set", "media", "dark", "reset")).code,
			"INVALID_ARGUMENTS",
		);
		console.log(
			"PASS 159/160: verified matchMedia, first-read inheritance, startup preference reset, and animations still run",
		);

		await cli("--tab", source, "viewport", "set", "--device", "iPhone 12");
		await cli("--tab", source, "goto", parent.url.href);
		const phone = await readFirst(source);
		assert.match(phone.ua, /iPhone/);
		assert.equal(phone.header, phone.ua);
		await cli("tab", "new", parent.url.href, "--name", "ua-phone");
		assert.equal((await readFirst("ua-phone")).ua, phone.ua);
		await cli("--tab", source, "viewport", "set", "--preset", "desktop");
		await cli("--tab", source, "goto", parent.url.href);
		assert.equal((await readFirst(source)).header, marker);
		assert.equal((await readFirst(source)).ua, marker);
		console.log(
			"PASS 166: explicit launch User-Agent, device precedence, new-tab inheritance and desktop reset on first requests and first scripts",
		);

		await cli("--tab", source, "tab", "switch");
		const flow = path("settings-flow.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ command: "set geo", input: { latitude: -15.5, longitude: 48.5 } },
					{
						command: "set media",
						input: { preference: "dark", motion: "reduced-motion" },
					},
				],
			}),
		);
		await cli("flow", "run", flow);
		await cli("tab", "keep", "live");
		assert.deepEqual(await position(), [-15.5, 48.5, 0]);
		await cli("tab", "keep", "throttled");
		assert.equal((await data("set", "media")).actual.reducedMotion, "reduce");
		await run("session", "restart", name, "--user-agent", "default");
		await cli("goto", parent.url.href);
		const reopened = await readFirst();
		assert.equal(reopened.ua, reopened.header);
		assert.notEqual(reopened.ua, marker);
		assert.equal(await getPermission(), "prompt");
		assert.equal((await data("set", "media")).actual.colorScheme, "light");
		console.log(
			"PASS: Flow applies geo and media, restart clears temporary overrides and resets User-Agent",
		);
	} finally {
		parent.stop(true);
		child.stop(true);
	}
	await run("session", "stop", name);
	sessions.delete(name);
}
