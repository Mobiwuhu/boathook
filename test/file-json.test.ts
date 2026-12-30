import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLanguage } from "@boathook/i18n";
import { PageImages } from "../packages/core/src/browser/capture.ts";
import { desktop, PageDisplay } from "../packages/core/src/browser/display.ts";
import {
	createRefState,
	withRefState,
} from "../packages/core/src/browser/refs.ts";
import { handleScreenshot } from "../packages/core/src/commands/screenshot.ts";
import { resolveConfig } from "../packages/core/src/config/session.ts";
import { namedId, sessionPaths } from "../packages/core/src/session/paths.ts";
import * as supervisor from "../packages/core/src/session/supervisor.ts";
import {
	saveTemplate,
	templateStatus,
} from "../packages/core/src/session/template-workflow.ts";
import { writeLoginDraft } from "../packages/core/src/session/templates.ts";
import { cli } from "./support/cli.ts";
import { displayFixture } from "./support/display.ts";
import { seedSession, setSettings } from "./support/records.ts";

let root: string;
const previousRoot = process.env.BOATHOOK_STATE_DIR;

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "boathook-file-json-")));
	process.env.BOATHOOK_STATE_DIR = join(root, "state");
});

afterEach(async () => {
	if (previousRoot === undefined) delete process.env.BOATHOOK_STATE_DIR;
	else process.env.BOATHOOK_STATE_DIR = previousRoot;
	await rm(root, { recursive: true, force: true });
});

test("annotated screenshot JSON keeps the measured viewport, refs and attachment when a tall page is clipped", async () => {
	const { page, actual, client, element: box } = displayFixture();
	actual.content.height = 20_000;
	const button = { role: "button", name: "Save", box };
	Object.assign(page, {
		title: async () => "Fixture",
		locator: () => ({
			evaluateAll: async () => -1,
			ariaSnapshotJSON: async () => [{ ...button, ref: "e1" }],
		}),
	});
	const images = new PageImages(new PageDisplay(client, desktop()));
	const identity = { id: "fixture-tab", refs: createRefState() };
	const path = join(root, "标注 1.png");
	const take = (json: boolean) =>
		withLanguage("zh-CN", () =>
			withRefState(identity.refs, () =>
				handleScreenshot(
					{
						target: () => page,
						capture: (options) => images.take(page, options),
					},
					{ full: true, annotate: true, out: path },
					{ identity, defaultDir: root, json },
				),
			),
		);
	const result = await take(true);
	const [ref] = identity.refs.entries.keys();
	expect(ref).toMatch(/^@e\d+$/);
	expect(identity.refs.snapshotId).toBeTruthy();
	expect(result).toEqual({
		ok: true,
		format: "json",
		data: {
			path,
			tabId: identity.id,
			kind: "viewport",
			truncated: true,
			css: { x: 0, y: 0, width: actual.width, height: actual.height },
			pixels: { width: 1, height: 1 },
			scroll: actual.scroll,
			visual: actual.visual,
			dpr: actual.dpr,
			format: "png",
			screenshotId: expect.any(String),
			usable: true,
			annotations: [{ ...button, ref, number: Number(ref?.slice(2)) }],
			snapshotId: identity.refs.snapshotId,
			revision: 1,
		},
		attachments: [{ name: "截图", path, contentType: "image/png" }],
	});
	expect(Bun.file(path).size).toBeGreaterThan(0);
	const plain = await take(false);
	expect(plain.ok && plain.data).toContain(path);
	expect(plain.ok && plain.data).toMatch(
		/页面过高.*\n.*\n\[\d+\] @e\d+ button Save$/,
	);
});

function data(...args: string[]) {
	const result = Bun.spawnSync([...cli, "--json", ...args], {
		cwd: root,
		env: {
			...process.env,
			BOATHOOK_STATE_DIR: join(root, "state"),
			BOATHOOK_SESSION: undefined,
		},
	});
	const output = result.stdout.toString();
	expect(result.exitCode, output || result.stderr.toString()).toBe(0);
	const receipt = JSON.parse(output);
	expect(receipt).toMatchObject({ ok: true, kind: "result" });
	return receipt.data;
}

test("ci init reports the workflow path and only required variables in Chinese", async () => {
	setSettings(join(root, "state"), '{"language":"zh-CN"}');
	const path = join(root, ".github/workflows/boathook-qa.yml");
	expect(data("ci", "init")).toEqual({
		path,
		requiredVariables: ["BOATHOOK_RELEASE_URL"],
	});
	expect(await Bun.file(path).text()).toContain("vars.BOATHOOK_RELEASE_URL");
});

test("Chinese template list and status expose the same valid login command", async () => {
	const state = join(root, "state");
	const name = "demo";
	const url = "about:blank";
	const { loginSession } = await writeLoginDraft(
		namedId(name),
		name,
		undefined,
		url,
	);
	setSettings(state, '{"language":"zh-CN"}');
	const draft = { loginSession, url, resume: "boathook template login demo" };
	expect(data("template", "list")).toEqual([{ name, saved: null, draft }]);
	const status = data("template", "status", name);
	expect(status).toEqual({
		name,
		saved: null,
		draft: { ...draft, state: "starting" },
	});
	expect(
		data(...status.draft.resume.split(" ").slice(1), "--help").commands[0].name,
	).toBe("template login");
});

test.each([
	"en",
	"zh-CN",
])("a cleanup error after template publication preserves the version and reports the login session in %s", async (language) => {
	const previous = process.env.BOATHOOK_STATE_DIR;
	const state = join(root, "state");
	process.env.BOATHOOK_STATE_DIR = state;
	const discard = spyOn(
		supervisor,
		"discardLoginSession",
	).mockRejectedValueOnce(new Error("failed cleanup"));
	try {
		const name = "cleanup";
		const { loginSession } = await writeLoginDraft(
			namedId(name),
			name,
			undefined,
			"about:blank",
		);
		const paths = sessionPaths(loginSession);
		seedSession(paths.dir, {
			name: loginSession,
			config: await resolveConfig({}),
		});
		await Bun.write(join(paths.profilePath, "Default", "Preferences"), "{}");
		const result = await withLanguage(language, () => saveTemplate(name, {}));
		const current = await templateStatus(name);
		expect(discard).toHaveBeenCalledWith(loginSession);
		expect(current.draft).toBeNull();
		expect(current.saved?.version).toBe(result.version);
		expect(result).toEqual({
			...current.saved,
			warnings: [{ code: "LOGIN_CLEANUP_FAILED", loginSession }],
		});
	} finally {
		discard.mockRestore();
		if (previous === undefined) delete process.env.BOATHOOK_STATE_DIR;
		else process.env.BOATHOOK_STATE_DIR = previous;
	}
});
