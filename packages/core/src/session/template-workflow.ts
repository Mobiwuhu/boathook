import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { readLocalConfig } from "../config/local.ts";
import {
	type ConfigInput,
	resolveConfig,
	resolveLogin,
} from "../config/session.ts";
import { readStartingSession } from "./admission.ts";
import { sessionStatus } from "./inspect.ts";
import { checkLogin, requireLogin } from "./login-check.ts";
import { sessionPaths } from "./paths.ts";
import { requireSession } from "./request.ts";
import { readSession, readStoredSession } from "./store.ts";
import {
	discardLoginSession,
	startLockWaitMs,
	startSession,
	withProfileProbe,
	withStoppedSession,
} from "./supervisor.ts";
import { readActiveTabUrl } from "./tab-state.ts";
import {
	assertTemplateCapacity,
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
				url ??
				current?.draft?.url ??
				config?.session?.startUrl ??
				current?.saved?.url ??
				(await readLocalConfig()).session?.startUrl;
			if (!entry)
				throw new CommandError(
					"URL_REQUIRED",
					t("session.templateWorkflow.firstLoginPleaseSpecifySiteUsing", {
						name,
					}),
				);
			if (current?.draft && url && url !== current.draft.url)
				throw new CommandError(
					"LOGIN_IN_PROGRESS",
					t("session.templateWorkflow.loginDraftAlreadyExistsPleaseContinue", {
						name,
						name2: name,
					}),
				);
			const draft =
				current?.draft ??
				(await writeLoginDraft(dir, name, current?.saved?.version, entry));
			const { loginSession } = draft;
			const paths = sessionPaths(loginSession);
			// A stopped draft has its own profile and tab snapshot, including any SSO redirect.
			const previous = readSession(paths.dir);
			try {
				await startSession(loginSession, {
					template: current?.saved?.name,
					url: previous ? undefined : entry,
					config,
					editingTemplate: true,
				});
			} catch (error) {
				if (!current?.draft && !readSession(paths.dir))
					await clearLoginDraft(dir, current?.saved?.version);
				throw error;
			}
			const session = requireSession(paths, loginSession);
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
		throw new CommandError(
			"TEMPLATE_NOT_FOUND",
			t("session.templateWorkflow.noTemplateOrLoginDraftFound"),
		);
	if (!current.draft) return { ...current, draft: null };
	const { loginSession } = current.draft;
	const paths = sessionPaths(loginSession);
	const record = readStoredSession(
		paths.dir,
		!!(await readStartingSession(paths)),
	)?.record;
	let state = "starting";
	if (record) {
		state = (await sessionStatus(loginSession)).state;
		if (state === "running")
			state = record.config.login
				? await checkLogin(loginSession, record.config.login)
				: "in_progress";
	}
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
		throw new CommandError(
			"INVALID_OPTIONS",
			t("session.templateWorkflow.pleaseSelectOnlyOneImportSource"),
		);
	return editTemplate(name, async (dir, current) => {
		const external = !!(from || fromSession);
		const draft = current?.draft;
		if (external && draft) throw draftInProgress(name);
		if (external && current?.saved && !replace)
			throw new CommandError(
				"TEMPLATE_EXISTS",
				t(
					"session.templateWorkflow.templateAlreadyExistsOverwriteThisTemplate",
				),
			);
		const local = from || config ? await readLocalConfig() : {};
		const check = resolveLogin(
			config?.login ?? local.login,
			config?.login ? process.cwd() : undefined,
		);
		if (from) {
			await assertTemplateCapacity(dir);
			const entry = url ?? config?.session?.startUrl ?? local.session?.startUrl;
			return saveProfileTemplate(
				dir,
				name,
				{ from },
				entry,
				check
					? (profile) =>
							withProfileProbe(
								profile,
								() => resolveConfig(config ?? {}, process.cwd(), local),
								entry ?? "about:blank",
								(session) => requireLogin(session, check),
							)
					: undefined,
			);
		}
		const source = fromSession ?? draft?.loginSession;
		if (!source) throw loginNotFound(name);
		const { config: sessionConfig } = requireSession(
			sessionPaths(source),
			source,
		);
		await assertTemplateCapacity(dir);
		const verify = check ?? sessionConfig.login;
		if (!draft && verify && (await sessionStatus(source)).state === "running")
			await requireLogin(source, verify);
		const saved = await withStoppedSession(source, (paths, record) => {
			let entry = url;
			if (entry === undefined) {
				if (draft) entry = current.saved ? current.saved.url : draft.url;
				else
					entry =
						readActiveTabUrl(paths.dir) ?? record.config.session?.startUrl;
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
						{ code: "LOGIN_CLEANUP_FAILED" as const, loginSession: source },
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
