import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { decodePng } from "../../packages/core/src/artifacts/visual-diff.ts";
import { type Harness, snapshotRefs } from "./targets.ts";

const child =
	'<!doctype html><body style="margin:0;background:#c3af96"><button id="child-button" onclick="document.body.dataset.clicked=1" style="position:absolute;left:21px;top:27px;width:89px;height:32px">Child control</button><iframe style="position:absolute;left:7px;top:65px;border:0;width:140px;height:40px" srcdoc="<button style=&quot;position:absolute;left:9px;top:6px;width:92px;height:27px&quot;>Nested</button>"></iframe>';
const html =
	'<!doctype html><title>Image fixture</title><style>body{margin:0;background:#345678;min-height:720px}button{position:absolute}#primary{left:24px;top:44px;width:120px;height:44px;background:#aabbcc}#diff-region{position:absolute;left:200px;top:110px;width:40px;height:20px}#small{position:absolute;left:10px;top:10px;width:10px;height:10px;background:#cc8844}#child{position:absolute;left:80px;top:280px;width:160px;height:115px;border:0}</style><button id="primary" onclick="document.body.dataset.clicked=1">Primary control</button><div id="diff-region"><div id="small"></div></div><iframe id="child" title="Cross-origin child" sandbox="allow-scripts" src="/child"></iframe>';

function pixel(
	{ width, data }: ReturnType<typeof decodePng>,
	x: number,
	y: number,
) {
	const position = (y * width + x) * 4;
	return Array.from(data.slice(position, position + 3));
}

export async function checkImages({
	run,
	command,
	scratch,
	sessions,
}: Harness) {
	const headers = { "Content-Type": "text/html; charset=utf-8" };
	const privatePage =
		'<!doctype html><button id="private-id">Save<span hidden>private-text</span></button><button aria-label="private-aria">Confirm</button>';
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/private-path")
				return new Response(privatePage, { headers });
			return new Response(pathname === "/child" ? child : html, { headers });
		},
	});
	const name = "images";
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const json = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args));
	const data = async (...args: string[]) => (await json(...args)).data;
	const fail = async (...args: string[]) => {
		const result = await command(["--json", ...scope, ...args]);
		assert.notEqual(result.code, 0, JSON.stringify(result));
		return JSON.parse(result.out).error;
	};
	const path = (file: string) => join(scratch, file);
	const capture = (file: string, ...args: string[]) =>
		data("screenshot", "take", "--out", path(file), ...args);
	const png = async (file: string) =>
		decodePng(await Bun.file(path(file)).bytes());
	const leaves = [
		[
			["video", "start"],
			["--size", "--fps", "--cursor", "--title"],
		],
		[
			["screenshot", "take"],
			["--out", "--full", "--selector", "--annotate"],
		],
		[
			["diff", "screenshot"],
			["--baseline", "--output", "--threshold"],
		],
	] as const;
	sessions.add(name);
	try {
		const discovery = JSON.parse(await run("--json", "--llms-full")).data;
		for (const [commandPath, flags] of leaves) {
			const help = JSON.parse(await run("--json", "help", ...commandPath)).data
				.commands[0];
			assert.equal(help.name, commandPath.join(" "));
			for (const flag of flags)
				assert.ok(help.flags.includes(flag), JSON.stringify(help));
			const action = discovery.commands.find(
				(group: { name: string }) => group.name === commandPath[0],
			).actions[commandPath[1]];
			assert.deepEqual([...action.flags].sort(), [...help.flags].sort());
		}
		await run("session", "start", name, "--url", server.url.href);
		await cli("viewport", "set", "360", "240", "2");
		const viewport = await capture("viewport.png");
		assert.equal(viewport.kind, "viewport");
		assert.deepEqual(viewport.pixels, { width: 720, height: 480 });
		assert.deepEqual(pixel(await png("viewport.png"), 20, 24), [52, 86, 120]);
		assert.equal(viewport.css.width, 360);
		// Classic scrollbars consume document width on Linux. The viewport includes them.
		const contentWidth = Number(
			await cli("eval", "document.documentElement.scrollWidth"),
		);
		const full = await capture("full.png", "--full");
		assert.equal(full.kind, "full");
		assert.equal(
			Number(await cli("eval", "document.documentElement.scrollWidth")),
			contentWidth,
		);
		assert.equal(full.usable, true);
		assert.deepEqual(full.pixels, { width: contentWidth * 2, height: 1440 });
		const fullPng = await png("full.png");
		assert.equal(fullPng.width, contentWidth * 2);
		assert.equal(fullPng.height, 1440);
		assert.deepEqual(pixel(fullPng, 20, 1400), [52, 86, 120]);
		await cli("eval", "document.body.style.minHeight='20000px'");
		const tall = await capture("tall.png", "--full");
		assert.equal(tall.kind, "viewport");
		assert.equal(tall.truncated, true);
		await cli("eval", "document.body.style.minHeight='720px'");
		console.log(
			"PASS 126: decoded viewport and full-page sizes at DPR 2, plus tall-page downgrade",
		);

		await cli("eval", "window.scrollTo(0,210)");
		const controls = async () =>
			snapshotRefs((await data("snapshot", "-i")).nodes).map(
				(node) => node.name,
			);
		const before = await controls();
		await cli("video", "start", "--cursor", "--fps", "6");
		// A second move in the same document must place the pointer immediately.
		await cli("mouse", "move", "30", "170");
		await cli("mouse", "move", "280", "140");
		await capture("cursor.png");
		assert.deepEqual(pixel(await png("cursor.png"), 560, 280), [255, 59, 48]);
		// Re-hit-test a resized frame. It contains (140,70) at its edge, but
		// the pointer is still outside it at CSS (280,140) in this DPR 2 viewport.
		await cli("eval", "document.querySelector('#child').style.width='161px'");
		await capture("cursor-reflow.png");
		assert.deepEqual(
			pixel(await png("cursor-reflow.png"), 560, 280),
			[255, 59, 48],
		);
		assert.deepEqual(await controls(), before);
		await cli("mouse", "move", "93", "82");
		await capture("cursor-child.png");
		const inChild = await png("cursor-child.png");
		assert.deepEqual(pixel(inChild, 560, 280), [52, 86, 120]);
		assert.deepEqual(pixel(inChild, 186, 164), [255, 59, 48]);
		// Returning to the parent must clear the child and keep the parent visible.
		await cli("mouse", "move", "280", "140");
		await capture("cursor-return.png");
		const returned = await png("cursor-return.png");
		assert.deepEqual(pixel(returned, 186, 164), [195, 175, 150]);
		assert.deepEqual(pixel(returned, 560, 280), [255, 59, 48]);
		await cli("mouse", "move", "93", "82");
		const saved = await data("video", "stop");
		assert.ok(saved.sizeBytes > 0);
		await capture("cursor-stopped.png");
		assert.deepEqual(
			pixel(await png("cursor-stopped.png"), 186, 164),
			[195, 175, 150],
		);
		console.log(
			"PASS: the recording pointer follows the mouse into a frame, leaves controls unchanged and disappears on stop",
		);
		await cli("eval", "document.querySelector('#child').style.width=''");
		assert.equal(
			await cli(
				"eval",
				"document.querySelector('#child').contentDocument === null",
			),
			"true",
		);
		const annotated = await capture("marked.png", "--annotate");
		const entry = annotated.annotations.find(
			(item: { name: string }) => item.name === "Child control",
		);
		assert.ok(entry, JSON.stringify(annotated));
		assert.equal(entry.ref, `@e${entry.number}`);
		assert.equal(annotated.scroll.y, 210);
		const marked = await png("marked.png");
		const markX = (entry.box.x - annotated.css.x) * 2;
		const markY = (entry.box.y - annotated.css.y) * 2;
		assert.deepEqual(pixel(marked, markX, markY), [13, 105, 224]);
		assert.ok(annotated.snapshotId);
		const nested = annotated.annotations.find(
			(item: { name: string }) => item.name === "Nested",
		);
		assert.deepEqual(nested?.box, { x: 96, y: 351, width: 92, height: 27 });
		assert.deepEqual(pixel(marked, 96 * 2, (351 - 210) * 2), [13, 105, 224]);
		await cli("click", entry.ref);
		assert.equal(
			await cli(
				"run-code",
				"page.frameLocator('#child').locator('body').getAttribute('data-clicked')",
			),
			"1",
		);
		const baselineRefs = await data("snapshot", "-i");
		const oldChild = snapshotRefs(baselineRefs.nodes).find(
			(node: { name: string }) => node.name === "Child control",
		);
		const badOutput = path("cannot-replace.png");
		await mkdir(badOutput);
		assert.equal(
			(await fail("screenshot", "take", "--out", badOutput, "--annotate")).code,
			"INVALID_ARGUMENTS",
		);
		await cli("--snapshot-id", baselineRefs.snapshotId, "title");
		assert.equal(
			(await readdir(scratch)).some((entry) =>
				entry.startsWith(".cannot-replace.png."),
			),
			false,
		);
		assert.ok(oldChild);
		await cli("click", oldChild.ref);
		await cli("frame", "switch", "--selector", "#child");
		const box = await data("get", "box", "#child-button");
		assert.equal(box.width, 89);
		assert.equal(box.height, 32);
		const cropped = await capture(
			"child.png",
			"--selector",
			"#child-button",
			"--annotate",
		);
		// Focusing an opaque subframe can scroll by half a CSS pixel at DPR 2.
		assert.equal(cropped.kind, "element");
		const x = box.x + cropped.scroll.x;
		const y = box.y + cropped.scroll.y;
		const left = Math.floor(x),
			top = Math.floor(y);
		assert.deepEqual(cropped.pixels, {
			width: 2 * (Math.ceil(x + box.width) - left),
			height: 2 * (Math.ceil(y + box.height) - top),
		});
		assert.deepEqual(
			pixel(
				await png("child.png"),
				Math.floor((x - left) * 2),
				Math.floor((y - top) * 2),
			),
			[13, 105, 224],
		);
		await cli("frame", "main");
		await cli("eval", "window.scrollTo(0,0)");
		console.log(
			"PASS 129: real marker color and current refs for a scrolled cross-origin iframe and a selected-frame crop, with write-failure cleanup",
		);

		const jpeg = await json(
			"screenshot",
			"take",
			"--out",
			path("marked.jpg"),
			"--annotate",
		);
		assert.equal(jpeg.data.format, "jpeg");
		assert.deepEqual(
			jpeg.data.annotations.find(
				(item: { name: string }) => item.name === "Primary control",
			)?.box,
			{ x: 24, y: 44, width: 120, height: 44 },
		);
		assert.equal(jpeg.attachments[0].contentType, "image/jpeg");
		assert.deepEqual(
			Array.from((await Bun.file(jpeg.data.path).bytes()).slice(0, 3)),
			[255, 216, 255],
		);
		assert.equal((await capture("native")).path, path("native.png"));
		console.log(
			"PASS: existing PNG default and annotated JPEG by output extension",
		);

		await capture("diff-base.png", "--selector", "#diff-region");
		const diff = (baseline: string, output: string, ...args: string[]) =>
			data(
				"diff",
				"screenshot",
				"--baseline",
				path(baseline),
				"--output",
				path(output),
				"--selector",
				"#diff-region",
				...args,
			);
		assert.equal((await diff("diff-base.png", "diff-same.png")).match, true);
		await cli(
			"eval",
			"document.querySelector('#small').style.background='#cd8844'",
		);
		const changed = await diff(
			"diff-base.png",
			"diff-color.png",
			"--threshold",
			"0",
		);
		assert.equal(changed.differentPixels, 400);
		assert.equal(changed.mismatchPercentage, (100 * 100) / (40 * 20));
		assert.deepEqual(pixel(await png("diff-color.png"), 26, 26), [255, 0, 0]);
		assert.equal(
			(await diff("diff-base.png", "diff-tolerance.png", "--threshold", "0.01"))
				.match,
			true,
		);
		const unequal = await diff("full.png", "diff-size.png");
		assert.equal(unequal.mismatchPercentage, 100);
		assert.deepEqual(unequal.dimensionMismatch, {
			expected: full.pixels,
			actual: { width: 80, height: 40 },
		});
		assert.equal(
			(await fail("diff", "screenshot", "--baseline", path("missing.png")))
				.code,
			"FILE_NOT_FOUND",
		);
		assert.notEqual(
			(
				await fail(
					"diff",
					"screenshot",
					"--baseline",
					path("diff-base.png"),
					"--output",
					path("diff-base.png"),
				)
			).message,
			"",
		);
		console.log(
			"PASS 132: decoded change color, tolerance, ratio, dimension mismatch and baseline errors",
		);

		for (const args of [
			["video", "start", "--title", "  "],
			["video", "mark"],
			["video", "mark", "one", "two"],
			["--step", "invalid", "video", "start"],
			["--step", "invalid", "video", "status"],
			["--step", "invalid", "seo", server.url.href],
			["screenshot", "take", "--full", "--selector", "#primary"],
			["screenshot", "take", "--out", "unsupported.webp"],
			["diff", "screenshot", "--baseline", "a.png", "--output", "a.png"],
			["diff", "screenshot", "--baseline", "a.png", "--output", "a.jpg"],
			["screenshot", "take", "--selector"],
			["screenshot", "take", "--viewport"],
			["screenshot", "take", "--diff", "a.png"],
			["screenshot", "take", "--if-changed"],
			["screenshot", "take", "--threshold", "0.1"],
			["screenshot", "take", "--screenshot-quality", "85"],
			["screenshot", "take", "--screenshot-format", "jpeg"],
			["diff", "screenshot"],
			[
				"diff",
				"screenshot",
				"--baseline",
				path("diff-base.png"),
				"--baseline",
				path("diff-base.png"),
			],
			["diff", "screenshot", "--baseline", path("diff-base.png"), "extra"],
		])
			assert.equal(
				(await fail(...args)).code,
				"INVALID_ARGUMENTS",
				args.join(" "),
			);
		await cli(
			"screenshot",
			"take",
			"--out",
			path("annotated-target.png"),
			"--annotate",
			"--selector",
			"#primary",
		);
		await cli(
			"diff",
			"screenshot",
			"--baseline",
			path("diff-base.png"),
			"--output",
			path("region-diff.png"),
			"--selector",
			"#diff-region",
			"--threshold",
			"0.01",
		);
		assert.deepEqual(
			pixel(await png("annotated-target.png"), 0, 0),
			[13, 105, 224],
		);
		assert.equal(await Bun.file(path("region-diff.png")).exists(), true);
		console.log(
			"PASS: JSON discovery and help, invalid arguments, and screenshot and comparison actions",
		);
		await cli("video", "start", "--cursor");
		await cli("goto", new URL("/private-path", server.url).href);
		await cli("click", "#private-id");
		await cli("--step", "Confirmed", "click", '[aria-label="private-aria"]');
		const failure = await fail(
			"--step",
			"Rejected",
			"run-code",
			"async page => { await page.title(); throw new Error('script rejected') }",
		);
		assert.match(failure.message, /script rejected/);
		await cli("--step", "Script", "run-code", "async page => page.title()");
		await cli("video", "mark", "stop");
		const { actions } = await data("video", "stop");
		assert.doesNotMatch(JSON.stringify(actions), /private-/);
		assert.deepEqual(
			actions
				.map(
					({ kind, label }: { kind: string; label: string }) =>
						`${kind} ${label}`,
				)
				.sort(),
			[
				"cmd click",
				"cmd goto",
				"mark stop",
				"nav navigate",
				"step Confirmed",
				"step Script",
			],
		);
		console.log(
			"PASS: cursor recording preserves confirmed steps and markers without page content or failed scripts",
		);
	} finally {
		server.stop(true);
	}
}
