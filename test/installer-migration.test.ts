import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveConfig } from "../packages/core/src/config/session.ts";
import { withPathLock } from "../packages/core/src/session/lock.ts";
import { namedId } from "../packages/core/src/session/paths.ts";
import { storage } from "../packages/core/src/storage/index.ts";
import type { MigrationHost } from "../scripts/installer/index.ts";
import { migrate } from "../scripts/installer/migrate.ts";

const name = "dev";
const key = namedId(name);
const lastUsedAt = "2026-12-27T03:14:00.000Z";
const tabs = {
	version: 2,
	activeTabId: "t-home",
	tabs: [
		{ id: "t-docs", url: "https://example.org" },
		{ id: "t-home", name: "work", url: "https://example.com" },
	],
};
const config =
	'{\r\n  // preserve me\r\n  "commands":{"timeout":"45s"},\r\n}\r\n';
const template = "login";
const version = crypto.randomUUID();
const saved = { name: template, version, state: "ready", savedAt: lastUsedAt };
let scratch: string,
	root: string,
	entry: string,
	old: string,
	session: string,
	profile: string,
	auth: string,
	source: string,
	db: string,
	backup: string;
let host: MigrationHost;
let stops: number;
let previous: string | undefined;
let mask: number;
function put(file: string, data: unknown) {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
}
beforeEach(async () => {
	previous = process.env.BOATHOOK_STATE_DIR;
	mask = process.umask(0o077);
	scratch = mkdtempSync(join(tmpdir(), "boathook-installer-"));
	root = join(scratch, "state");
	process.env.BOATHOOK_STATE_DIR = root;
	entry = join(scratch, "boathook");
	old = join(root, "releases/9.7.0/bin/boathook");
	const target = join(root, "releases/10.0.0/bin/boathook");
	put(old, "old");
	put(target, "target");
	symlinkSync(old, entry);
	db = join(root, "boathook.db");
	backup = join(root, "backups/legacy.tar");
	source = join(root, "config.json");
	put(source, config);
	session = join(root, "sessions", key);
	profile = join(session, "profile");
	put(join(profile, "Default/Cookies"), "saved");
	put(join(profile, "Local State"), {});
	put(join(session, "artifacts/screenshot.png"), "artifact");
	put(join(session, "session.json"), {
		name,
		template,
		templateVersion: version,
		config: await resolveConfig(
			{ browser: { headed: false }, plugins: [] },
			root,
			{},
		),
	});
	put(join(session, "tabs.json"), tabs);
	put(join(session, "stopped-usage.json"), { lastUsedAt });
	put(join(root, "run/session-locks", key), "");
	put(join(root, "run/templates/catalog.lock"), "");
	const dir = join(root, "templates", namedId(template));
	put(join(dir, "current.json"), { version });
	const snap = join(dir, "versions", version);
	put(join(snap, "template.json"), saved);
	auth = join(snap, "profile/.boathook-auth-state.json");
	put(auth, { cookies: [], origins: [] });
	stops = 0;
	host = {
		entry,
		target,
		mode: "--yes",
		manifest: { version: "10.0.0", plugins: [] },
		previousCommand: async () => ({ version: "boathook 9.7.0 (test)" }),
		sessionInventory: async () => [{ name, state: "stopped", lastUsedAt }],
		stopForUpgrade: async () => {
			stops++;
		},
		activate: async () => {
			symlinkSync(target, entry);
		},
	};
});
afterEach(() => {
	process.umask(mask);
	if (previous === undefined) delete process.env.BOATHOOK_STATE_DIR;
	else process.env.BOATHOOK_STATE_DIR = previous;
	rmSync(scratch, { recursive: true, force: true });
});
function original() {
	expect(readlinkSync(entry)).toBe(old);
	expect(readFileSync(source, "utf8")).toBe(config);
	expect(existsSync(auth)).toBe(true);
	expect(existsSync(join(session, "session.json"))).toBe(true);
	expect(existsSync(join(root, "run/session-locks", key))).toBe(true);
	expect(existsSync(join(root, ".json-upgrade"))).toBe(false);
	expect(existsSync(db)).toBe(false);
	expect(existsSync(backup)).toBe(false);
	expect(existsSync(dirname(backup))).toBe(false);
}
test("preflight then upgrade uses the last acknowledged tabs, retains the profile and archives the input", async () => {
	const inode = statSync(profile).ino;
	await migrate({ ...host, mode: "--dry-run" });
	expect(stops).toBe(0);
	original();
	const latest = { ...tabs, activeTabId: "t-docs" };
	host.stopForUpgrade = async () => {
		put(join(session, "tabs.json"), latest);
	};
	await migrate(host);
	expect(readlinkSync(entry)).toBe(host.target);
	expect(statSync(backup).mode & 0o777).toBe(0o600);
	expect(statSync(dirname(backup)).mode & 0o777).toBe(0o700);
	expect(readdirSync(dirname(backup))).toEqual(["legacy.tar"]);
	const contents = Bun.spawnSync(["tar", "-tf", backup]).stdout.toString();
	for (const file of [
		"config.json",
		"previous-entry",
		"/tabs.json",
		"/template.json",
		"/Cookies",
	])
		expect(contents).toContain(file);
	expect(storage().settings(root).read()).toEqual({
		revision: 1,
		source: config,
	});
	const store = storage().session(root, key);
	expect(store.read()).toMatchObject({
		tabs: latest,
		lastUsedAt,
		record: {
			name,
			template,
			templateVersion: version,
			config: { overrides: { fields: ["browser.headed"], plugins: "all" } },
		},
	});
	expect(store.endpoint()).toBeNull();
	expect(storage().templates(root).read(namedId(template))?.saved).toEqual(
		saved,
	);
	expect(
		existsSync(join(root, "templates", version, ".boathook-auth-state.json")),
	).toBe(true);
	expect(statSync(profile).ino).toBe(inode);
	expect(readFileSync(join(session, "artifacts/screenshot.png"), "utf8")).toBe(
		"artifact",
	);
	expect(existsSync(join(root, "run"))).toBe(false);
	expect(existsSync(join(root, ".json-upgrade"))).toBe(false);
});
test("legacy import leaves unknown sessions and unlisted profile remnants in place", async () => {
	const unknown = namedId("lost");
	const missing = namedId("unlisted");
	const data = join(root, "sessions", unknown, "session.json");
	const run = join(root, "run", unknown, "process.json");
	const leftover = join(root, "sessions", missing, "profile/Default/Cookies");
	put(data, "unreadable");
	put(run, "unknown");
	put(leftover, "keep");
	const files = [data, run, leftover];
	const originalFiles = () =>
		files.map((file) => [statSync(file).ino, readFileSync(file, "utf8")]);
	const before = originalFiles();
	host.sessionInventory = async () => [
		{ name, state: "stopped", lastUsedAt },
		{ name: `@${unknown}`, state: "unknown" },
		{ name: "no-dir", state: "unknown" },
	];
	await migrate({ ...host, mode: "--dry-run" });
	expect(stops).toBe(0);
	expect(originalFiles()).toEqual(before);
	await expect(
		migrate({
			...host,
			activate: async () => {
				throw Error("rollback");
			},
		}),
	).rejects.toThrow();
	original();
	expect(originalFiles()).toEqual(before);
	await migrate(host);
	expect(readlinkSync(entry)).toBe(host.target);
	expect(originalFiles()).toEqual(before);
	expect(storage().sessionKeys(root)).toEqual([key]);
	const paths = Bun.spawnSync(["tar", "-tf", backup]).stdout.toString();
	for (const file of files)
		expect(paths).toContain(file.slice(root.length + 1));
});

test("a failed activation restores the complete old installation and permits a retry", async () => {
	await expect(
		migrate({
			...host,
			activate: async () => {
				expect(existsSync(db)).toBe(true);
				expect(existsSync(backup)).toBe(true);
				throw Error("stop");
			},
		}),
	).rejects.toThrow();
	original();
	await migrate(host);
	expect(readlinkSync(entry)).toBe(host.target);
});
test("a competing activation is never overwritten and the recovery copy survives", async () => {
	await expect(
		migrate({
			...host,
			activate: async () => {
				symlinkSync("competitor", entry);
				throw Error("claimed");
			},
		}),
	).rejects.toThrow(/interrupted import/);
	expect(readlinkSync(entry)).toBe("competitor");
	expect(existsSync(backup)).toBe(true);
	expect(existsSync(join(root, ".json-upgrade/saved-entry"))).toBe(true);
});
test.skipIf(process.platform !== "linux" || !existsSync("/dev/shm"))(
	"a separate entry filesystem supports rollback and activation",
	async () => {
		const bin = mkdtempSync("/dev/shm/boathook-entry-");
		try {
			rmSync(entry);
			entry = join(bin, "boathook");
			symlinkSync(old, entry);
			host.entry = entry;
			const inode = lstatSync(entry).ino;
			await migrate({ ...host, mode: "--dry-run" });
			expect(stops).toBe(0);
			let reached = false;
			await expect(
				migrate({
					...host,
					activate: async () => {
						reached = true;
						throw Error("switch failed");
					},
				}),
			).rejects.toThrow();
			expect(reached).toBe(true);
			original();
			expect(lstatSync(entry).ino).toBe(inode);
			expect(readdirSync(bin)).toEqual(["boathook"]);
			await migrate(host);
			expect(readlinkSync(entry)).toBe(host.target);
			expect(readdirSync(bin)).toEqual(["boathook"]);
			expect(storage().session(root, key).read()?.tabs).toEqual(tabs);
			expect(existsSync(backup)).toBe(true);
		} finally {
			rmSync(bin, { recursive: true, force: true });
		}
	},
);

test("importing a 9.x template URL repairs its default marker without pinning it", async () => {
	const file = join(session, "session.json");
	const record = JSON.parse(readFileSync(file, "utf8"));
	const url = "https://example.test/private-entry";
	record.config.session = { ...record.config.session, startUrl: url };
	expect(record.config.defaulted).toContain("session.startUrl");
	put(file, record);
	await migrate(host);
	const migrated = storage().session(root, key).read()?.record;
	expect(migrated).toMatchObject({
		config: {
			session: { startUrl: url },
			overrides: { fields: ["browser.headed"] },
			defaulted: expect.not.arrayContaining(["session.startUrl"]),
			revision: expect.any(String),
		},
	});
	expect(migrated?.config.revision).not.toBe(record.config.revision);
});

test("missing settings preserve the absence of an automatic deletion policy", async () => {
	rmSync(source);
	await migrate(host);
	expect(storage().settings(root).read()?.source).toBe("{}");
});
test("a completed reseed keeps the pending login and opens the entry page on first start", async () => {
	rmSync(join(session, "tabs.json"));
	rmSync(profile, { recursive: true });
	const pending = join(profile, ".boathook-auth-state.json");
	put(pending, { cookies: [], origins: [] });
	host.stopForUpgrade = async (_, __, preview) => {
		expect(preview?.notice).toContain("dev");
	};
	await migrate(host);
	expect(storage().session(root, key).read()).toMatchObject({
		tabs: null,
		lastUsedAt,
	});
	expect(readFileSync(pending, "utf8")).toBe(
		readFileSync(
			join(root, "templates", version, ".boathook-auth-state.json"),
			"utf8",
		),
	);
});
test("an explicitly empty tab list stays empty instead of opening the entry page", async () => {
	const empty = { version: 2, tabs: [] };
	put(join(session, "tabs.json"), empty);
	await migrate(host);
	expect(storage().session(root, key).read()?.tabs).toEqual(empty);
});
test("fails closed when the session lock is held, a launch is pending or shutdown fails", async () => {
	await withPathLock(join(root, "run/session-locks", key), async () => {
		await expect(migrate(host)).rejects.toThrow();
	});
	original();
	put(join(root, "run", key, "starting.json"), {});
	await expect(migrate(host)).rejects.toThrow();
	original();
	await expect(
		migrate({
			...host,
			stopForUpgrade: async () => {
				throw Error("cancelled");
			},
		}),
	).rejects.toThrow("cancelled");
	original();
});
for (const [scenario, corrupt] of Object.entries({
	"mixed storage": () => put(db, "unrelated"),
	"existing backup": () => put(backup, "keep"),
	"linked backup directory": () => symlinkSync(scratch, dirname(backup)),
	"bad JSONC": () => put(source, '{} {"password":"private-error"}'),
	"bad active tab": () =>
		put(join(session, "tabs.json"), { ...tabs, activeTabId: "missing" }),
	"invalid login state": () =>
		put(auth, { cookies: [{ value: "private-error" }], origins: [] }),
	"login draft": () =>
		put(join(root, "templates", namedId(template), "current.json"), {
			draft: {},
			version,
		}),
	"orphaned session": () =>
		put(join(root, "sessions", namedId("other"), "session.json"), {}),
	"pending reseed": () => put(join(session, ".reseed", "data"), "x"),
	"interrupted 9.x reseed": () =>
		put(join(session, ".reseed-abc123", "previous-tabs.json"), tabs),
	"missing tabs on an ordinary session": () => {
		rmSync(join(session, "tabs.json"));
		const file = join(session, "session.json");
		const { name, config } = JSON.parse(readFileSync(file, "utf8"));
		put(file, { name, config });
	},
	"unsafe profile link": () => {
		rmSync(profile, { recursive: true });
		symlinkSync(scratch, profile);
	},
	"usage mismatch": () =>
		put(join(session, "stopped-usage.json"), { lastUsedAt: null }),
	"unsupported executable": () => {
		host.previousCommand = async () => ({ version: "boathook 9.0.0 (test)" });
	},
}))
	test(`refuses ${scenario} before shutdown`, async () => {
		corrupt();
		const error = await migrate(host).then(
			() => null,
			(e) => e as Error,
		);
		expect(error).toBeInstanceOf(Error);
		expect(error?.message).not.toContain("private-error");
		expect(stops).toBe(0);
		expect(readlinkSync(entry)).toBe(old);
		if (scenario === "mixed storage")
			expect(readFileSync(db, "utf8")).toBe("unrelated");
		if (scenario === "existing backup")
			expect(readFileSync(backup, "utf8")).toBe("keep");
	});
