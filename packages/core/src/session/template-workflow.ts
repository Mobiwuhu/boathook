import { resolve } from "node:path";
import { CommandError } from "@boathook/plugin-sdk";
import {
	type ConfigInput,
	type LoginCheck,
	resolveConfig,
} from "../config/session.ts";
import { checkLogin, requireLogin } from "./login-check.ts";
import { sessionPaths } from "./paths.ts";
import { requireSession } from "./request.ts";
import {
	removeSession,
	sessionStatus,
	startSession,
	stopSession,
	withProfileProbe,
	withStoppedSession,
} from "./supervisor.ts";
import { readTabSnapshot } from "./tab-state.ts";
import {
	beginLogin,
	forgetLogin,
	getLogin,
	getTemplate,
	saveProfileTemplate,
} from "./templates.ts";

function resolveLogin(config?: ConfigInput): LoginCheck | undefined {
	const login = config?.login;
	return login && { ...login, check: resolve(login.check) };
}

export async function loginToTemplate(
	name: string,
	url: string,
	replace: boolean,
	config?: ConfigInput,
) {
	const login = await beginLogin(name, url, replace, resolveLogin(config));
	const { loginSession } = login;
	try {
		await startSession(loginSession, { url: login.url, config });
	} catch (error) {
		if (login.created) await forgetLogin(name, loginSession);
		throw error;
	}
	if ((await getLogin(name))?.loginSession !== loginSession) {
		await stopSession(loginSession);
		throw new CommandError("LOGIN_CANCELLED", "登录任务已结束。");
	}
	return {
		name,
		loginSession,
		state: login.check
			? await checkLogin(loginSession, login.check)
			: "in_progress",
	};
}

export async function templateStatus(name: string) {
	const login = await getLogin(name);
	if (!login) {
		const template = await getTemplate(name);
		if (!template)
			throw new CommandError("TEMPLATE_NOT_FOUND", "找不到模板或登录任务。");
		return template;
	}
	const { loginSession } = login;
	const current = await sessionStatus(loginSession).catch(() => null);
	let state: string = current?.state ?? "starting";
	if (current?.state === "running")
		state = login.check
			? await checkLogin(loginSession, login.check)
			: "in_progress";
	return { name, loginSession, state };
}

export async function saveTemplate(
	name: string,
	{
		from,
		fromSession,
		url,
		replace = false,
		config,
	}: {
		from?: string;
		fromSession?: string;
		url?: string;
		replace?: boolean;
		config?: ConfigInput;
	},
) {
	const login = resolveLogin(config);
	if (from && !fromSession) {
		const defaultUrl = url ?? config?.url;
		return saveProfileTemplate(
			name,
			{ directory: from },
			defaultUrl,
			replace,
			config && login
				? (profile) =>
						withProfileProbe(
							profile,
							() => resolveConfig(config),
							defaultUrl ?? "about:blank",
							(session) => requireLogin(session, login),
						)
				: undefined,
		);
	}
	if (!fromSession || from)
		throw new CommandError(
			"INVALID_OPTIONS",
			"请用 --from DIR 或 --from-session NAME 指定一个来源。",
		);
	if (!replace && (await getTemplate(name)))
		throw new CommandError(
			"TEMPLATE_EXISTS",
			"模板已存在。续登时请显式传入 --replace。",
		);
	const { config: sessionConfig } = await requireSession(
		sessionPaths(fromSession),
		fromSession,
	);
	const check = login ?? sessionConfig.login;
	if (check && (await sessionStatus(fromSession)).state === "running")
		await requireLogin(fromSession, check);
	const template = await withStoppedSession(fromSession, (paths, record) => {
		const tabs = readTabSnapshot(paths.statePath);
		const defaultUrl =
			url ?? tabs?.tabs[tabs.activeTabIndex]?.url ?? record.url;
		return saveProfileTemplate(
			name,
			paths.profilePath,
			defaultUrl,
			replace,
			check && defaultUrl
				? (profile) =>
						withProfileProbe(
							profile,
							() =>
								config ? resolveConfig(config) : Promise.resolve(record.config),
							defaultUrl,
							(session) => requireLogin(session, check),
						)
				: undefined,
		);
	});
	await forgetLogin(name, fromSession);
	return template;
}

export async function cancelTemplateLogin(name: string) {
	const login = await getLogin(name);
	if (!login)
		throw new CommandError("LOGIN_NOT_FOUND", "找不到待结束的登录任务。");
	try {
		await stopSession(login.loginSession);
		await removeSession(login.loginSession);
	} catch (error) {
		if (!(error instanceof CommandError) || error.code !== "SESSION_NOT_FOUND")
			throw error;
	}
	await forgetLogin(name, login.loginSession);
	return { name, state: "cancelled" };
}
