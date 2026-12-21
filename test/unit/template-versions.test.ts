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
	removeTemplate,
	renameTemplate,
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

test("serializes concurrent template publications and preserves the rejected draft", async () => {
	const config = join(directory, "state", "config.json");
	await Bun.write(config, '{"template":{"maxSavedCount":1}}');
	const other = "second";
	const ready = Promise.withResolvers<void>();
	let prepared = 0;
	const draftFor = (template: string) =>
		editTemplate(template, (dir) =>
			writeLoginDraft(dir, template, undefined, "about:blank"),
		);
	const drafts = await Promise.all([draftFor(name), draftFor(other)]);
	const publish = (template: string, verify?: () => Promise<void>) =>
		editTemplate(template, (dir) =>
			saveProfileTemplate(dir, template, source, "about:blank", verify),
		);
	const results = await Promise.allSettled(
		drafts.map(({ name }) =>
			publish(name, async () => {
				if (++prepared === drafts.length) ready.resolve();
				await ready.promise;
			}),
		),
	);
	const saved = results.find((result) => result.status === "fulfilled");
	expect(saved).toBeDefined();
	const rejected = results.findIndex((result) => result.status === "rejected");
	expect(results[rejected]).toMatchObject({
		reason: { code: "TEMPLATE_LIMIT_REACHED" },
	});
	if (!saved || rejected < 0)
		throw new Error("Expected exactly one publication");
	const draft = drafts[rejected];
	const winner = saved.value.name;
	expect(await getTemplate(draft.name)).toMatchObject({
		draft: { loginSession: draft.loginSession },
		saved: null,
	});
	expect((await publish(winner)).version).not.toBe(saved.value.version);
	expect((await renameTemplate(winner, "renamed")).name).toBe("renamed");
	await removeTemplate("renamed");
	await publish(draft.name);
	await Bun.write(config, '{"template":{"maxSavedCount":"unlimited"}}');
	await publish(winner);
	expect((await listTemplates()).map(({ name }) => name)).toEqual(
		[name, other].sort(),
	);
});
