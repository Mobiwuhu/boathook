// This reader is bundled into the release archive only. The storage adapter
// receives validated current records and never opens an older data format.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { t } from "@boathook/i18n";
import { PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
import { z } from "zod";
import type { MigrationHost } from "./index.ts";
import "../../packages/core/src/storage/bootstrap.ts";
import { authState } from "../../packages/core/src/commands/auth-state-schema.ts";
import { validateLocalConfig } from "../../packages/core/src/config/local.ts";
import { templateConfig } from "../../packages/core/src/config/session.ts";
import {
	installedPackageDirectory,
	installedPackageName,
	installedPlugins,
	readPackagedPluginManifest,
} from "../../packages/core/src/plugins/catalog.ts";
import { importProductPlugin } from "../../packages/core/src/plugins/modules.ts";
import {
	daemonInstancePath,
	isSessionId,
	namedId,
} from "../../packages/core/src/session/paths.ts";
import { sessionSchema } from "../../packages/core/src/session/store.ts";
import { tabSnapshotSchema } from "../../packages/core/src/session/tab-state.ts";
import { templateSchema } from "../../packages/core/src/session/template-record.ts";
import { validLastUsed } from "../../packages/core/src/session/usage.ts";
import { storage } from "../../packages/core/src/storage/index.ts";
import { stateRoot } from "../../packages/core/src/storage/paths.ts";

export class Refusal extends Error {}
export function check(
	value: unknown,
	message = t("release.migration.invalid"),
): asserts value {
	if (!value) throw new Refusal(message);
}
export const stat = (path: string) =>
	lstatSync(path, { throwIfNoEntry: false });
export function owned(path: string, dir = false) {
	const info = stat(path);
	check(
		info &&
			info.uid === process.getuid?.() &&
			(dir ? info.isDirectory() : info.isFile() && info.nlink === 1),
	);
	return path;
}
export function entries(path: string) {
	return stat(path)
		? readdirSync(owned(path, true))
				.filter((name) => name !== ".DS_Store")
				.sort()
		: [];
}
export function json(path: string) {
	return JSON.parse(readFileSync(owned(path), "utf8"));
}
export function settings(root: string) {
	const file = join(root, "config.json");
	if (!stat(file)) return "{}";
	const bytes = readFileSync(owned(file));
	const source = bytes.toString("utf8");
	check(Buffer.from(source).equals(bytes));
	return source;
}

export function prepareSettings(source: string) {
	try {
		return validateLocalConfig(source);
	} catch {
		throw new Refusal(t("release.migration.config"));
	}
}

// Keep every slot, including disabled plugins and superseded versions pinned
// by a session. Validating a dormant installation must not execute its code.
export async function plugins(root: string) {
	const dir = join(root, "plugins");
	if (stat(dir)) owned(dir, true);
	const index = join(dir, "installed.json");
	const slots = entries(join(dir, "packages"));
	const error = t("release.migration.plugin");
	check(
		!slots.some((slot) => slot.startsWith(".stage-")) &&
			(!slots.length || stat(index)) &&
			!entries(join(dir, "references")).length,
		error,
	);
	const count = stat(index) ? json(index).length : 0;
	const installed = await installedPlugins();
	check(installed.size === count, error);
	for (const item of installed.values()) {
		const slot = await installedPackageDirectory(item.entry);
		check(
			slot &&
				stat(item.entry)?.isFile() &&
				realpathSync(item.entry).startsWith(
					realpathSync(owned(slot, true)) + sep,
				),
			error,
		);
		const name = await installedPackageName(slot);
		const manifest = name && (await readPackagedPluginManifest(slot, name));
		check(
			manifest &&
				item.id === manifest.id &&
				item.version === manifest.version &&
				item.apiVersion === PLUGIN_API_VERSION &&
				manifest.apiVersion === PLUGIN_API_VERSION,
			error,
		);
	}
	return installed;
}

const savedTemplate = templateSchema.strict();
function validateTemplateProfile(profile: string) {
	const pending = join(profile, ".boathook-auth-state.json");
	if (stat(pending)) check(authState.safeParse(json(pending)).success);
	else owned(join(profile, "Default"), true);
}
function templates(root: string) {
	const base = join(root, "templates");
	const result = [];
	const versions = new Set<string>();
	for (const key of entries(base)) {
		check(isSessionId(key));
		const dir = owned(join(base, key), true);
		if (!entries(dir).length) continue;
		const current = json(join(dir, "current.json"));
		check(!current.draft, t("release.migration.draft"));
		const version = z.uuid().parse(current.version);
		check(!versions.has(version));
		versions.add(version);
		const snapshot = owned(
			join(owned(join(dir, "versions"), true), version),
			true,
		);
		const saved = savedTemplate.parse(json(join(snapshot, "template.json")));
		check(saved.version === version && namedId(saved.name) === key);
		const profile = owned(join(snapshot, "profile"), true);
		validateTemplateProfile(profile);
		result.push({ key, saved, profile });
	}
	return result;
}

export type Inventory = Awaited<ReturnType<MigrationHost["sessionInventory"]>>;
export function unknownKeys(inventory: Inventory) {
	const ignored = new Set<string>();
	for (const { name, state } of inventory) {
		if (state !== "unknown") continue;
		const key = name.startsWith("@") ? name.slice(1) : namedId(name);
		check(isSessionId(key));
		ignored.add(key);
	}
	return ignored;
}

export function records(root: string, inventory: Inventory, offline: boolean) {
	const base = join(root, "sessions");
	const ignored = unknownKeys(inventory);
	const known = inventory.filter((row) => row.state !== "unknown");
	const keys = new Set(known.map((row) => namedId(row.name)));
	check(keys.size === known.length);
	for (const key of entries(base)) {
		if (keys.has(key)) continue;
		// 9.x omits directories with no session.json from its list entirely.
		check(isSessionId(key));
		const dir = owned(join(base, key), true);
		check(ignored.has(key) || !stat(join(dir, "session.json")));
		ignored.add(key);
	}
	const sessions = known.map((row) => {
		const key = namedId(row.name);
		check(!ignored.has(key));
		const dir = owned(join(base, key), true);
		const profile = owned(join(dir, "profile"), true);
		const record = sessionSchema.parse(json(join(dir, "session.json")));
		// A 9.x template could supply an entry URL after defaults were recorded.
		const entry = record.config.session?.startUrl;
		if (
			record.template &&
			entry &&
			record.config.defaulted.includes("session.startUrl")
		)
			record.config = templateConfig(record.config, entry);
		check(
			record.name === row.name &&
				!record.profileProbe &&
				!entries(dir).some(
					(name) => name === ".reseed" || name.startsWith(".reseed-"),
				) &&
				!stat(join(dir, "state.sqlite")) &&
				!stat(daemonInstancePath(dir)) &&
				!stat(join(dir, "daemon.sock")),
		);
		// 9.x reseed deliberately removes the old checkpoint. A stopped session
		// awaiting its first launch may contain only a template storage state.
		const checkpoint = join(dir, "tabs.json");
		const tabs = stat(checkpoint)
			? tabSnapshotSchema.parse(json(checkpoint))
			: null;
		if (!tabs) {
			check(
				row.state === "stopped" && record.template && record.templateVersion,
			);
			validateTemplateProfile(profile);
		}
		let usage = null;
		if (offline || row.state === "stopped") {
			check(
				row.state === "stopped" &&
					!stat(join(profile, "SingletonLock")) &&
					!stat(join(profile, "SingletonSocket")),
			);
			if (tabs) {
				owned(join(profile, "Default"), true);
				owned(
					join(
						profile,
						/* i18n-technical: Chrome profile file name */ "Local State",
					),
				);
			}
			usage = validLastUsed(json(join(dir, "stopped-usage.json")).lastUsedAt);
			check(usage && usage === row.lastUsedAt);
		}
		return { key, dir, record, tabs, usage };
	});
	return { sessions, templates: templates(root), ignored };
}
export type Records = ReturnType<typeof records>;
export async function validatePlugins(
	config: ReturnType<typeof prepareSettings>,
	data: Records,
	installed: Awaited<ReturnType<typeof plugins>>,
) {
	// Resolve relative global entries at the data root, as a normal start does.
	try {
		for (const spec of config.plugins ?? []) {
			if (!spec.enabled) continue;
			const entry = spec.entry
				? Bun.resolveSync(spec.entry, stateRoot())
				: installed.get(spec.id)?.entry;
			check(entry);
			await importProductPlugin(entry, spec.id);
		}
		for (const { record } of data.sessions) {
			for (const spec of record.config.plugins) {
				if (!spec.enabled) continue;
				check(spec.entry && stat(spec.entry)?.isFile());
				await importProductPlugin(spec.entry, spec.id);
			}
		}
	} catch {
		throw new Refusal(t("release.migration.plugin"));
	}
}
export function verify(root: string, source: string, data: Records) {
	check(storage().settings(root).read()?.source === source);
	const catalog = storage().templates(root);
	check(catalog.countSaved() === data.templates.length);
	for (const { key, saved } of data.templates)
		check(isDeepStrictEqual(catalog.read(key)?.saved, saved));
	check(storage().sessionKeys(root).length === data.sessions.length);
	for (const { key, record, tabs, usage } of data.sessions) {
		const store = storage().session(root, key);
		const saved = store.read();
		check(
			saved &&
				isDeepStrictEqual(saved.record, JSON.parse(JSON.stringify(record))) &&
				isDeepStrictEqual(saved.tabs, tabs) &&
				saved.lastUsedAt === usage &&
				!store.endpoint() &&
				!store.reservation(),
		);
	}
}
