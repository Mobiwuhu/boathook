import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { namedId } from "../../packages/core/src/session/paths.ts";
import {
	deriveTemplate,
	editTemplate,
	getTemplate,
	listTemplates,
	saveProfileTemplate,
	writeLoginDraft,
} from "../../packages/core/src/session/templates.ts";

const name = "saved";
let directory: string;
let previousRoot: string | undefined;
let source: string;
let versions: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "boathook-template-versions-"));
	previousRoot = process.env.BOATHOOK_STATE_DIR;
	process.env.BOATHOOK_STATE_DIR = join(directory, "state");
	source = join(directory, "source");
	mkdirSync(source);
	versions = join(directory, "state", "templates", namedId(name), "versions");
});

afterEach(() => {
	if (previousRoot === undefined) delete process.env.BOATHOOK_STATE_DIR;
	else process.env.BOATHOOK_STATE_DIR = previousRoot;
	rmSync(directory, { recursive: true, force: true });
});

async function save(label: string, verify?: () => Promise<void>) {
	await Bun.write(join(source, "fixture.txt"), label);
	return editTemplate(name, (dir) =>
		saveProfileTemplate(dir, name, source, "about:blank", verify),
	);
}

test("reclaims replaced and interrupted template versions without affecting derived profiles", async () => {
	const first = await save("first");
	const existingProfile = join(directory, "first-session");
	expect((await deriveTemplate(name, existingProfile)).version).toBe(
		first.version,
	);
	await save("second");
	mkdirSync(join(versions, randomUUID()));
	const latest = await save("third");
	expect(readdirSync(versions)).toEqual([latest.version]);
	expect(await listTemplates()).toEqual([{ name, saved: latest, draft: null }]);
	expect(await Bun.file(join(existingProfile, "fixture.txt")).text()).toBe(
		"first",
	);
	const newProfile = join(directory, "latest-session");
	expect((await deriveTemplate(name, newProfile)).version).toBe(latest.version);
	expect(await Bun.file(join(newProfile, "fixture.txt")).text()).toBe("third");
});

test("preserves the previous saved template and draft if the new snapshot fails verification", async () => {
	const saved = await save("signed in");
	const draft = await editTemplate(name, (dir) =>
		writeLoginDraft(dir, name, saved.version, "about:blank"),
	);
	await expect(
		save("unverified", async () => {
			throw new Error("verification failed");
		}),
	).rejects.toThrow("verification failed");
	expect(readdirSync(versions)).toEqual([saved.version]);
	expect(await getTemplate(name)).toMatchObject({
		name,
		saved,
		draft: { loginSession: draft.loginSession },
	});
	const profile = join(directory, "session");
	expect((await deriveTemplate(name, profile)).version).toBe(saved.version);
	expect(await Bun.file(join(profile, "fixture.txt")).text()).toBe("signed in");
});
