import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { copyLoginProfile, copyProfile } from "../browser/profile.ts";
import {
	loginSchema as checkSchema,
	type LoginCheck,
} from "../config/session.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import { withOrderedLocks, withPathLock } from "./lock.ts";
import { profileNameSchema } from "./name.ts";
import { namedId } from "./paths.ts";
import {
	listDirectories,
	readJson,
	renameRecordDirectory,
	writeRecord,
} from "./store.ts";

const currentSchema = z.object({ version: z.uuid() });
const templateSchema = currentSchema.extend({
	name: profileNameSchema,
	url: z.string().optional(),
	state: z.enum(["unchecked", "ready"]),
	savedAt: z.string(),
});
const loginSchema = z.object({
	loginSession: profileNameSchema,
	url: z.string(),
	check: checkSchema.optional(),
});
type Template = z.infer<typeof templateSchema>;

function templateDir(name: string): string {
	return join(stateRoot(), "templates", namedId(name));
}

function prepareTemplateLock(dir: string): string {
	const root = stateRoot();
	const run = join(root, "run");
	const locks = join(run, "templates");
	for (const directory of [root, dirname(dir), run, locks])
		ensurePrivateDirectory(directory);
	return join(locks, `${basename(dir)}.lock`);
}

async function withTemplateLock<T>(
	name: string,
	run: (dir: string) => Promise<T>,
): Promise<T> {
	const dir = templateDir(name);
	return withPathLock(prepareTemplateLock(dir), () => {
		if (existsSync(dir)) ensurePrivateDirectory(dir);
		return run(dir);
	});
}

function versionDir(dir: string, version: string) {
	return join(dir, "versions", version);
}

async function readCurrent(dir: string): Promise<Template | null> {
	const current = await readJson(join(dir, "current.json"), currentSchema);
	return current
		? readJson(
				join(versionDir(dir, current.version), "template.json"),
				templateSchema,
			)
		: null;
}

export function getTemplate(name: string): Promise<Template | null> {
	return readCurrent(templateDir(name));
}

export async function listTemplates(): Promise<Template[]> {
	const directories = await listDirectories(join(stateRoot(), "templates"));
	const templates = await Promise.all(directories.map(readCurrent));
	return templates
		.filter((template) => template !== null)
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function deriveTemplate(
	name: string,
	profilePath: string,
): Promise<Template> {
	return withTemplateLock(name, async (dir) => {
		const template = await readCurrent(dir);
		if (!template)
			throw new CommandError(
				"TEMPLATE_NOT_FOUND",
				"找不到模板，请先保存登录模板。",
			);
		await copyProfile(
			join(versionDir(dir, template.version), "profile"),
			profilePath,
		);
		return template;
	});
}

export function saveProfileTemplate(
	name: string,
	source: string | { directory: string },
	url: string | undefined,
	replace: boolean,
	verify?: (profile: string) => Promise<void>,
): Promise<Template> {
	return withTemplateLock(name, async (dir) => {
		if (!replace && (await readCurrent(dir))) {
			throw new CommandError(
				"TEMPLATE_EXISTS",
				"模板已存在。续登时请显式传入 --replace。",
			);
		}
		const version = randomUUID();
		const directory = ensurePrivateDirectory(versionDir(dir, version));
		const record: Template = {
			name,
			version,
			url,
			state: verify ? "ready" : "unchecked",
			savedAt: new Date().toISOString(),
		};
		try {
			const snapshot = join(directory, "profile");
			if (typeof source === "string") await copyProfile(source, snapshot);
			else await copyLoginProfile(source.directory, snapshot);
			await verify?.(snapshot);
			await writeRecord(join(directory, "template.json"), record);
			await writeRecord(join(dir, "current.json"), { version });
		} catch (error) {
			await rm(directory, { recursive: true, force: true });
			throw error;
		}
		return record;
	});
}

function readLogin(dir: string) {
	return readJson(join(dir, "login.json"), loginSchema);
}

export function getLogin(name: string) {
	return readLogin(templateDir(name));
}

export async function isPendingLoginSession(name: string): Promise<boolean> {
	if (!name.startsWith("login-")) return false;
	const dirs = await listDirectories(join(stateRoot(), "templates"));
	const logins = await Promise.all(dirs.map(readLogin));
	return logins.some((login) => login?.loginSession === name);
}

export function beginLogin(
	name: string,
	url: string,
	replace: boolean,
	check?: LoginCheck,
) {
	return withTemplateLock(name, async (dir) => {
		if ((await readCurrent(dir)) && !replace) {
			throw new CommandError(
				"TEMPLATE_EXISTS",
				"模板已存在。续登时请显式传入 --replace。",
			);
		}
		const previous = await readLogin(dir);
		if (previous) {
			if (previous.url !== url)
				throw new CommandError(
					"LOGIN_IN_PROGRESS",
					"已有登录任务，请先取消再更改入口。",
				);
			return { ...previous, created: false };
		}
		const login = {
			loginSession: `login-${name.slice(0, 40)}-${randomUUID().slice(0, 8)}`,
			url,
			check,
		};
		ensurePrivateDirectory(dir);
		await writeRecord(join(dir, "login.json"), login);
		return { ...login, created: true };
	});
}

export function removeTemplate(name: string): Promise<void> {
	return withTemplateLock(name, async (dir) => {
		if (!(await readCurrent(dir)))
			throw new CommandError(
				"TEMPLATE_NOT_FOUND",
				"找不到要删除的模板，请先查看 template ls。",
			);
		await rm(join(dir, "current.json"));
		await rm(join(dir, "versions"), { recursive: true, force: true });
	});
}

export function renameTemplate(
	name: string,
	newName: string,
): Promise<Template> {
	const dir = templateDir(name);
	const target = templateDir(newName);
	return withOrderedLocks(
		prepareTemplateLock(dir),
		prepareTemplateLock(target),
		async () => {
			const current = await readCurrent(dir);
			if (!current || current.name !== name) {
				throw new CommandError(
					"TEMPLATE_NOT_FOUND",
					"找不到要改名的模板，请先查看 template ls。",
				);
			}
			if (name === newName) return current;
			ensurePrivateDirectory(dir);
			if (await readLogin(dir)) {
				throw new CommandError(
					"LOGIN_IN_PROGRESS",
					"模板有进行中的登录任务，请先保存或取消登录。",
				);
			}
			const conflict = new CommandError(
				"TEMPLATE_EXISTS",
				`模板名 ${newName} 已被占用，请使用其他名字。`,
			);
			if (dir === target) throw conflict;
			const next = { ...current, name: newName };
			await renameRecordDirectory(
				dir,
				target,
				join(versionDir(target, next.version), "template.json"),
				next,
				conflict,
			);
			return next;
		},
	);
}

export function forgetLogin(name: string, loginSession: string): Promise<void> {
	return withTemplateLock(name, async (dir) => {
		if ((await readLogin(dir))?.loginSession === loginSession) {
			await rm(join(dir, "login.json"), { force: true });
		}
	});
}
