import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { decodePng } from "../../packages/core/src/artifacts/visual-diff.ts";
import { type Harness, snapshotRefs } from "./targets.ts";

const child =
	'<!doctype html><body style="margin:0;background:#c3af96"><button id="child-button" onclick="document.body.dataset.clicked=1" style="position:absolute;left:21px;top:27px;width:89px;height:32px">Child control</button>';
const html =
	'<!doctype html><title>Image fixture</title><style>body{margin:0;background:#345678;min-height:720px}button{position:absolute}#primary{left:24px;top:44px;width:120px;height:44px;background:#aabbcc}#small{position:absolute;left:210px;top:120px;width:10px;height:10px;background:#cc8844}#child{position:absolute;left:80px;top:280px;width:160px;height:115px;border:0}#scrollbar{position:absolute;left:240px;top:28px;width:95px;height:80px;overflow-y:scroll;background:#17634d}#scrollbar div{height:240px;width:20px;background:#337719}#scrollbar::-webkit-scrollbar{width:18px}#scrollbar::-webkit-scrollbar-thumb{background:#ff00aa}#scrollbar::-webkit-scrollbar-track{background:#a4cb09}</style><button id="primary" onclick="document.body.dataset.clicked=1">Primary control</button><div id="small"></div><iframe id="child" title="Cross-origin child" sandbox="allow-scripts" src="/child"></iframe><div id="scrollbar"><div></div></div>';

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
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) =>
			new Response(new URL(request.url).pathname === "/child" ? child : html, {
				headers,
			}),
	});
	const name = "images";
	const hidden = "bars-hidden";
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
			["screenshot", "take"],
			[
				"--full",
				"--annotate",
				"--if-changed",
				"--threshold",
				"--screenshot-format",
				"--screenshot-quality",
			],
		],
		[
			["diff", "screenshot"],
			["--baseline", "--output", "--threshold"],
		],
	] as const;
	sessions.add(name);
	sessions.add(hidden);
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
		await run(
			"session",
			"start",
			name,
			"--url",
			server.url.href,
			"--hide-scrollbars",
			"false",
		);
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
		assert.equal(
			await cli(
				"eval",
				"document.querySelector('#child').contentDocument === null",
			),
			"true",
		);
		const manual = await data("snapshot", "--selector", "#primary");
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
		await cli("click", entry.ref);
		assert.equal(
			await cli(
				"page-eval",
				"page.frameLocator('#child').locator('body').getAttribute('data-clicked')",
			),
			"1",
		);
		const compared = await data("diff", "snapshot");
		assert.equal(compared.baseRevision, manual.revision);
		assert.equal(compared.view.selector, "#primary");
		const baselineRefs = await data("snapshot", "-i");
		const oldChild = snapshotRefs(baselineRefs.nodes).find(
			(node: { name: string }) => node.name === "Child control",
		);
		const badOutput = path("cannot-replace.png");
		await mkdir(badOutput);
		assert.ok(
			await fail("screenshot", "take", "--out", badOutput, "--annotate"),
		);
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

		// The preceding scroll can leave a fading macOS overlay scrollbar at
		// the right edge. Only the 10 x 10 swatch should change in this case.
		await cli("eval", 'document.documentElement.style.overflow = "hidden"');
		const first = await capture("first.png", "--if-changed");
		assert.equal(first.changed, true);
		const same = await capture("same.png", "--if-changed");
		assert.equal(same.changed, false);
		assert.equal(same.pixelChangeRatio, 0);
		assert.equal(await Bun.file(path("same.png")).exists(), false);
		await cli(
			"eval",
			"document.querySelector('#small').style.background='#aacc22'",
		);
		const localChange = await capture("minor.png", "--threshold", "0.01");
		assert.equal(localChange.changed, false);
		assert.equal(localChange.pixelChangeRatio, 100 / (360 * 240));
		assert.equal(await Bun.file(path("minor.png")).exists(), false);
		const strict = await capture("strict.png", "--if-changed");
		assert.equal(strict.changed, true);
		assert.equal(strict.pixelChangeRatio, localChange.pixelChangeRatio);
		assert.equal(
			(
				await capture(
					"different-scope.png",
					"--selector",
					"#primary",
					"--if-changed",
				)
			).changed,
			true,
		);
		await capture("same-before-navigation.png", "--if-changed");
		await cli("goto", new URL("/other", server.url).href);
		assert.equal((await capture("other.png", "--if-changed")).changed, true);
		console.log(
			"PASS 130: exact decoded change ratio, threshold skipping without a file, isolated element and navigation scopes",
		);

		const low = await json(
			"screenshot",
			"take",
			"--out",
			path("low.jpg"),
			"--screenshot-quality",
			"0",
		);
		const high = await json(
			"screenshot",
			"take",
			"--out",
			path("high"),
			"--screenshot-format",
			"jpeg",
			"--screenshot-quality",
			"100",
		);
		for (const output of [low, high]) {
			assert.equal(output.data.format, "jpeg");
			assert.equal(output.attachments[0].contentType, "image/jpeg");
			assert.match(output.data.path, /\.jpg$/);
			assert.deepEqual(
				Array.from((await Bun.file(output.data.path).bytes()).slice(0, 3)),
				[255, 216, 255],
			);
		}
		assert.ok(Bun.file(high.data.path).size > Bun.file(low.data.path).size);
		const conflict = await capture(
			"conflict.png",
			"--screenshot-format",
			"jpeg",
		);
		assert.equal(conflict.format, "png");
		assert.equal(conflict.warnings.length, 1);
		assert.deepEqual(pixel(await png("conflict.png"), 20, 24), [52, 86, 120]);
		console.log(
			"PASS 131: encoded PNG/JPEG, matching extension and MIME, actual quality variance",
		);

		await capture("diff-base.png");
		const diff = (baseline: string, output: string, ...args: string[]) =>
			data(
				"diff",
				"screenshot",
				"--baseline",
				path(baseline),
				"--output",
				path(output),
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
		assert.equal(changed.mismatchPercentage, (100 * 100) / (360 * 240));
		assert.deepEqual(pixel(await png("diff-color.png"), 426, 246), [255, 0, 0]);
		assert.equal(
			(await diff("diff-base.png", "diff-tolerance.png", "--threshold", "0.01"))
				.match,
			true,
		);
		const unequal = await diff("full.png", "diff-size.png");
		assert.equal(unequal.mismatchPercentage, 100);
		assert.deepEqual(unequal.dimensionMismatch, {
			expected: full.pixels,
			actual: { width: 720, height: 480 },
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
			["screenshot", "take", "--full", "--selector", "#primary"],
			["screenshot", "take", "--selector"],
			["screenshot", "take", "--viewport"],
			["screenshot", "take", "--diff", "a.png"],
			["screenshot", "take", "--threshold", "1.01"],
			["screenshot", "take", "--screenshot-quality", "101"],
			["screenshot", "take", "--screenshot-quality", "30.5"],
			["screenshot", "take", "--screenshot-format", "gif"],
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
		const flow = path("image-flow.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{
						command: "screenshot take",
						input: {
							out: path("flow.png"),
							annotate: true,
							selector: "#primary",
						},
					},
					{
						command: "diff screenshot",
						input: {
							baseline: path("diff-base.png"),
							output: path("flow-diff.png"),
							threshold: 0.01,
						},
					},
				],
			}),
		);
		await cli("flow", "run", flow);
		assert.deepEqual(pixel(await png("flow.png"), 0, 0), [13, 105, 224]);
		assert.equal(await Bun.file(path("flow-diff.png")).exists(), true);
		console.log(
			"PASS: JSON discovery and help, invalid arguments, and screenshot and comparison Flow actions",
		);

		const barVisible = await png("viewport.png");
		const visibleColor = pixel(barVisible, 656, 90);
		const layout =
			"[innerWidth, document.querySelector('#scrollbar').clientWidth, document.querySelector('#primary').getBoundingClientRect().x]";
		const visibleLayout = JSON.parse(await cli("eval", layout));
		await run(
			"session",
			"start",
			hidden,
			"--url",
			server.url.href,
			"--hide-scrollbars",
			"true",
		);
		await run("--session", hidden, "viewport", "set", "360", "240", "2");
		const hiddenColorPath = path("hidden-bars.png");
		await run(
			"--session",
			hidden,
			"screenshot",
			"take",
			"--out",
			hiddenColorPath,
		);
		const hiddenColor = pixel(await png("hidden-bars.png"), 656, 90);
		const hiddenLayout = JSON.parse(
			await run("--session", hidden, "eval", layout),
		);
		assert.deepEqual(visibleColor, [255, 0, 170]);
		assert.deepEqual(hiddenColor, [23, 99, 77]);
		assert.deepEqual(visibleLayout, [360, 77, 24]);
		assert.deepEqual(hiddenLayout, [360, 95, 24]);
		await run("session", "restart", name, "--hide-scrollbars", "true");
		assert.deepEqual(JSON.parse(await cli("eval", layout)).slice(1), [95, 24]);
		await run("session", "restart", name, "--hide-scrollbars", "false");
		assert.deepEqual(JSON.parse(await cli("eval", layout)).slice(1), [77, 24]);
		console.log(
			"PASS 168: scrollbar pixels and layout differ by launch option, restart restores the original policy",
		);
	} finally {
		server.stop(true);
	}
}
