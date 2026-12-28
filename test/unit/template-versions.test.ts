import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { namedId } from "../../packages/core/src/session/paths.ts";
import { restoreTemplateAuthState } from "../../packages/core/src/session/template-source.ts";
import { saveTemplate } from "../../packages/core/src/session/template-workflow.ts";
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
import { storage, withStorage } from "../../packages/core/src/storage/index.ts";
import { setSettings } from "../support/records.ts";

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
	versions = join(directory, "state", "templates");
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

test("a rename changes only the database and publishing another template preserves both profiles", async () => {
	const original = await save("kept");
	const profile = join(versions, original.version);
	const inode = statSync(profile).ino;
	const renamed = await renameTemplate(name, "moved");
	expect(renamed.version).toBe(original.version);
	expect(statSync(profile).ino).toBe(inode);
	const another = await save("other");
	await expect(renameTemplate("moved", name)).rejects.toMatchObject({
		code: "TEMPLATE_EXISTS",
	});
	expect(readdirSync(versions).sort()).toEqual(
		[original.version, another.version].sort(),
	);
	expect(await Bun.file(join(profile, "fixture.txt")).text()).toBe("kept");
	await removeTemplate(name);
	expect(readdirSync(versions)).toEqual([original.version]);
	renameSync(profile, join(directory, "missing"));
	await expect(getTemplate("moved")).rejects.toMatchObject({
		code: "TEMPLATE_RECORD_UNREADABLE",
	});
});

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
	const config = join(directory, "state");
	setSettings(config, '{"template":{"maxSavedCount":1}}');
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
	setSettings(config, '{"template":{"maxSavedCount":"unlimited"}}');
	await publish(winner);
	expect((await listTemplates()).map(({ name }) => name)).toEqual(
		[name, other].sort(),
	);
});

test("imports a private, standalone auth state and preserves the previous version on invalid replacement", async () => {
	const from = join(directory, "export without extension");
	const cookie = {
		name: "sid",
		value: "private-cookie",
		domain: ".example.org",
		path: "/",
		expires: -1,
		secure: true,
		httpOnly: true,
		sameSite: "None",
	};
	const origin = {
		origin: "https://example.org",
		localStorage: [{ name: "test", value: "private-token" }],
	};
	const auth = { cookies: [cookie], origins: [origin] };
	await Bun.write(from, JSON.stringify(auth));
	const saved = await saveTemplate(name, { from });
	expect(saved.state).toBe("unchecked");
	expect(JSON.stringify(saved)).not.toContain("private-");
	await expect(saveTemplate(name, { from })).rejects.toMatchObject({
		code: "TEMPLATE_EXISTS",
	});
	for (const invalid of [
		'{"private-token":',
		JSON.stringify({
			...auth,
			origins: [{ ...origin, origin: "https://example.org/path" }],
		}),
		JSON.stringify({ ...auth, cookies: [{ ...cookie, httpOnly: "yes" }] }),
	]) {
		await Bun.write(from, invalid);
		const result = saveTemplate(name, { from, replace: true });
		await expect(result).rejects.toMatchObject({
			code: "INVALID_AUTH_STATE",
			message: expect.not.stringContaining("private-"),
		});
	}
	rmSync(from);
	expect(readdirSync(versions)).toEqual([saved.version]);
	const profile = join(directory, "derived");
	expect((await deriveTemplate(name, profile)).version).toBe(saved.version);
	const files = readdirSync(profile);
	expect(files).toHaveLength(1);
	const file = join(profile, files[0]);
	expect(statSync(file).mode & 0o777).toBe(0o600);
	expect(await Bun.file(file).json()).toEqual(auth);
});

test("failed restoration hides driver details and keeps the seed until startup commits", async () => {
	const from = join(directory, "state.json");
	await Bun.write(from, JSON.stringify({ cookies: [], origins: [] }));
	await saveTemplate(name, { from });
	const profile = join(directory, "reseeded");
	await deriveTemplate(name, profile);
	await expect(
		restoreTemplateAuthState(profile, {
			async setStorageState() {
				throw new Error("rejected secret-value");
			},
		}),
	).rejects.toMatchObject({
		code: "AUTH_STATE_RESTORE_FAILED",
		message: expect.not.stringContaining("secret-value"),
	});
	let loads = 0;
	const context = {
		async setStorageState() {
			loads++;
		},
	};
	// A failed launch does not commit. The next launch must still restore the data.
	await restoreTemplateAuthState(profile, context);
	const commit = await restoreTemplateAuthState(profile, context);
	await commit?.();
	await restoreTemplateAuthState(profile, context);
	expect(loads).toBe(2);
});

test.skipIf(process.getuid?.() === 0)(
	"an interrupted last removal is retryable without blocking an unrelated save",
	async () => {
		const saved = await save("remove me");
		const profile = join(versions, saved.version);
		// Both macOS and Linux can move the parent but cannot clean the child.
		await Bun.write(join(profile, "locked", "entry"), "private");
		chmodSync(join(profile, "locked"), 0o500);
		try {
			await expect(removeTemplate(name)).rejects.toMatchObject({
				code: "TEMPLATE_CLEANUP_PENDING",
			});
			expect(await listTemplates()).toEqual([]);
			const other = await editTemplate("other", (key) =>
				saveProfileTemplate(key, "other", source, undefined),
			);
			expect((await getTemplate("other"))?.saved).toEqual(other);
			await expect(save("new")).rejects.toMatchObject({
				code: "TEMPLATE_CLEANUP_PENDING",
			});
		} finally {
			for (const file of readdirSync(versions)) {
				const child = join(versions, file, "locked");
				if (statSync(child, { throwIfNoEntry: false })) chmodSync(child, 0o700);
			}
		}
		await removeTemplate(name);
		const other = (await getTemplate("other"))?.saved;
		expect(other).toBeDefined();
		expect(readdirSync(versions)).toEqual([other?.version]);
		const replacement = await save("replacement");
		expect((await getTemplate(name))?.saved).toEqual(replacement);
	},
);

test("a retry resumes an interrupted move before catalog removal", async () => {
	const saved = await save("moved");
	renameSync(
		join(versions, saved.version),
		join(versions, `.removing-${namedId(name)}-${saved.version}`),
	);
	await removeTemplate(name);
	expect(await listTemplates()).toEqual([]);
	expect(readdirSync(versions)).toEqual([]);
});

test("a lost removal reply cannot block other templates or delete a new one", async () => {
	const saved = await save("before");
	const original = storage();
	await expect(
		withStorage(
			{
				...original,
				templates(root) {
					const store = original.templates(root);
					return {
						...store,
						remove(...args) {
							store.remove(...args);
							throw new Error("reply lost");
						},
					};
				},
			},
			() => removeTemplate(name),
		),
	).rejects.toThrow("reply lost");
	await editTemplate("other", (key) =>
		saveProfileTemplate(key, "other", source, undefined),
	);
	await expect(renameTemplate("other", name)).rejects.toMatchObject({
		code: "TEMPLATE_CLEANUP_PENDING",
	});
	await removeTemplate(name);
	expect((await renameTemplate("other", name)).version).not.toBe(saved.version);
});

test("a failed catalog removal restores the exact template and keeps the original error", async () => {
	const saved = await save("keep");
	const original = storage();
	await expect(
		withStorage(
			{
				...original,
				templates(root) {
					return {
						...original.templates(root),
						remove() {
							throw new Error("cannot commit");
						},
					};
				},
			},
			() => removeTemplate(name),
		),
	).rejects.toThrow("cannot commit");
	expect((await getTemplate(name))?.saved).toEqual(saved);
	expect(readdirSync(versions)).toEqual([saved.version]);
	expect(
		await Bun.file(join(versions, saved.version, "fixture.txt")).text(),
	).toBe("keep");
});

test("a retry never discards a staged profile when the catalog is missing", async () => {
	const saved = await save("preserve");
	const staged = join(versions, `.removing-${namedId(name)}-${saved.version}`);
	renameSync(join(versions, saved.version), staged);
	const database = join(directory, "state", "boathook.db");
	const backup = join(directory, "backup.db");
	renameSync(database, backup);
	await expect(removeTemplate(name)).rejects.toMatchObject({
		code: "TEMPLATE_RECORD_UNREADABLE",
	});
	expect(await Bun.file(join(staged, "fixture.txt")).text()).toBe("preserve");
	renameSync(backup, database);
	await removeTemplate(name);
	expect(readdirSync(versions)).toEqual([]);
});

test("a failed first publication does not leave an orphan that blocks the next save", async () => {
	const original = storage();
	await expect(
		withStorage(
			{
				...original,
				templates(root) {
					return {
						...original.templates(root),
						publish() {
							throw new Error("write failed");
						},
					};
				},
			},
			() => save("aborted"),
		),
	).rejects.toThrow("write failed");
	expect(readdirSync(versions)).toEqual([]);
	const saved = await save("retry");
	expect(readdirSync(versions)).toEqual([saved.version]);
});

test("a missing catalog cannot turn existing template profiles into garbage", async () => {
	const previous = await save("preserve");
	renameSync(
		join(directory, "state", "boathook.db"),
		join(directory, "backup.db"),
	);
	await expect(save("different")).rejects.toMatchObject({
		code: "TEMPLATE_RECORD_UNREADABLE",
	});
	expect(readdirSync(versions)).toEqual([previous.version]);
	expect(
		await Bun.file(join(versions, previous.version, "fixture.txt")).text(),
	).toBe("preserve");
});

test("a lost reply after publication keeps the profile referenced by the catalog", async () => {
	const original = storage();
	const publication = withStorage(
		{
			...original,
			templates(root) {
				const store = original.templates(root);
				return {
					...store,
					publish(...args) {
						store.publish(...args);
						throw new Error("lost reply");
					},
				};
			},
		},
		() => save("kept"),
	);
	await expect(publication).rejects.toThrow("lost reply");
	const target = join(directory, "restored");
	await deriveTemplate(name, target);
	expect(await Bun.file(join(target, "fixture.txt")).text()).toBe("kept");
});
