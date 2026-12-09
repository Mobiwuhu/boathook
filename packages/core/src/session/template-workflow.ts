import { resolve } from "node:path";
import { CommandError } from "@boathook/plugin-sdk";
import { type ConfigInput, resolveConfig } from "../config/session.ts";
import { checkLogin, requireLogin } from "./login-check.ts";
import { sessionPaths } from "./paths.ts";
import { requireSession } from "./request.ts";
import { readSession } from "./store.ts";
import {
	discardLoginSession,
	sessionStatus,
	startLockWaitMs,
	startSession,
	withProfileProbe,
	withStoppedSession,
} from "./supervisor.ts";
import { readTabSnapshot } from "./tab-state.ts";
import {
	clearLoginDraft,
	draftInProgress,
	editTemplate,
	getTemplate,
	loginNotFound,
	saveProfileTemplate,
	writeLoginDraft,
} from "./templates.ts";

export function loginToTemplate(
	name: string,
	url?: string,
	config?: ConfigInput,
) {
	return editTemplate(
		name,
		async (dir, current) => {
			const entry =
				url ?? current?.draft?.url ?? config?.url ?? current?.saved?.url;
			if (!entry)
				throw new CommandError(
					"URL_REQUIRED",
					`首次登录请通过 boathook template login ${name} --url URL 指定站点。`,
				);
			if (current?.draft && url && url !== current.draft.url)
				throw new CommandError(
					"LOGIN_IN_PROGRESS",
					`已有登录草稿。请用 boathook template login ${name} 继续，再用 boathook --template ${name} tab new URL 打开另一个站点。`,
				);
			const draft =
				current?.draft ??
				(await writeLoginDraft(dir, name, current?.saved?.version, entry));
			const { loginSession } = draft;
			const paths = sessionPaths(loginSession);
			// A stopped draft has its own profile and tab snapshot, including any SSO redirect.
			const previous = await readSession(paths.sessionPath);
			try {
				await startSession(loginSession, {
					template: current?.saved?.name,
					url: previous ? undefined : entry,
					config,
					editingTemplate: true,
				});
			} catch (error) {
				if (!current?.draft && !(await readSession(paths.sessionPath)))
					await clearLoginDraft(dir, current?.saved?.version);
				throw error;
			}
			const session = await requireSession(paths, loginSession);
			return {
				name,
				loginSession,
				state: session.config.login
					? await checkLogin(loginSession, session.config.login)
					: "in_progress",
			};
		},
		startLockWaitMs,
	);
}

export async function templateStatus(name: string) {
	const current = await getTemplate(name);
	if (!current)
		throw new CommandError("TEMPLATE_NOT_FOUND", "找不到模板或登录草稿。");
	if (!current.draft) return { ...current, draft: null };
	const { loginSession } = current.draft;
	const paths = sessionPaths(loginSession);
	const record = await readSession(paths.sessionPath);
	let state = record ? (await sessionStatus(loginSession)).state : "starting";
	if (state === "running")
		state = record?.config.login
			? await checkLogin(loginSession, record.config.login)
			: "in_progress";
	return { ...current, draft: { ...current.draft, state } };
}

type SaveOptions = {
	from?: string;
	fromSession?: string;
	url?: string;
	replace?: boolean;
	config?: ConfigInput;
};

export async function saveTemplate(
	name: string,
	{ from, fromSession, url, replace = false, config }: SaveOptions,
) {
	if (from && fromSession)
		throw new CommandError("INVALID_OPTIONS", "请只选择一个导入来源。");
	return editTemplate(name, async (dir, current) => {
		const external = !!(from || fromSession);
		const draft = current?.draft;
		if (external && draft) throw draftInProgress(name);
		if (external && current?.saved && !replace)
			throw new CommandError(
				"TEMPLATE_EXISTS",
				"模板已存在。要覆盖此模板，请显式传入 --replace。",
			);
		const check = config?.login && {
			...config.login,
			check: resolve(config.login.check),
		};
		if (from) {
			const entry = url ?? config?.url;
			return saveProfileTemplate(
				dir,
				name,
				{ directory: from },
				entry,
				config && check
					? (profile) =>
							withProfileProbe(
								profile,
								() => resolveConfig(config),
								entry ?? "about:blank",
								(session) => requireLogin(session, check),
							)
					: undefined,
			);
		}
		const source = fromSession ?? draft?.loginSession;
		if (!source) throw loginNotFound(name);
		const { config: sessionConfig } = await requireSession(
			sessionPaths(source),
			source,
		);
		const verify = check ?? sessionConfig.login;
		if (!draft && verify && (await sessionStatus(source)).state === "running")
			await requireLogin(source, verify);
		const saved = await withStoppedSession(source, (paths, record) => {
			let entry = url;
			if (entry === undefined) {
				if (draft) entry = current.saved ? current.saved.url : draft.url;
				else {
					const tabs = readTabSnapshot(paths.statePath);
					entry = tabs?.tabs[tabs.activeTabIndex]?.url ?? record.url;
				}
			}
			const probeUrl = entry ?? "about:blank";
			return saveProfileTemplate(
				dir,
				name,
				paths.profilePath,
				entry,
				verify
					? (profile) =>
							withProfileProbe(
								profile,
								() =>
									config
										? resolveConfig(config)
										: Promise.resolve(record.config),
								probeUrl,
								(session) => requireLogin(session, verify),
							)
					: undefined,
			);
		});
		if (draft) {
			try {
				await discardLoginSession(source);
			} catch {
				return {
					...saved,
					warnings: [
						`模板已保存。临时会话 ${source} 尚未回收，请通过 boathook status ${source} 查看。`,
					],
				};
			}
		}
		return saved;
	});
}

export function cancelTemplateLogin(name: string) {
	return editTemplate(name, async (dir, current) => {
		if (!current?.draft) throw loginNotFound(name);
		await discardLoginSession(current.draft.loginSession);
		await clearLoginDraft(dir, current.saved?.version);
		return { name, state: "cancelled" };
	});
}
