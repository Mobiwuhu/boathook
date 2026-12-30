import { t } from "@boathook/i18n";
import { z } from "zod";
import { jsonResponse } from "../../ipc/result.ts";
import { loadAuthState, saveAuthState } from "../auth-state.ts";
import {
	clearCookies,
	cookieName,
	cookiePath,
	cookieValue,
	getCookies,
	setCookie,
} from "../cookies.ts";
import { configureDialogs } from "../dialog.ts";
import { listFrames, prepareFrameTarget, selectFrame } from "../frame.ts";
import {
	addInterceptRule,
	listInterceptRules,
	prepareInterceptRule,
	removeInterceptRule,
	validInterceptPattern,
} from "../intercept.ts";
import { handleLogin } from "../login.ts";
import { handleStorage, type StorageType } from "../storage.ts";
import { tabCommands } from "../tab.ts";
import {
	handleThrottle,
	resolveThrottle,
	throttleArgs,
	throttleOptions,
} from "../throttle.ts";
import { httpOrigin } from "../web-origin.ts";
import { clipboardCommands } from "./clipboard.ts";
import {
	callerPath,
	commandGroup,
	dialogControl,
	parsedContextCommand,
	parsedPageCommand,
	readPage,
} from "./definition.ts";

const storageOrigin = z
	.string({ error: () => t("help.session.provideOriginSelectedTabSHttp") })
	.refine((value) => !!httpOrigin(value), {
		error: () => t("help.session.originMustBeAnHttpS"),
	});
const cookieOrigin = z
	.string({ error: () => t("help.session.provideUrlSelectedTabSHttp") })
	.refine((value) => !!httpOrigin(value), {
		error: () => t("help.session.urlMustBeAnHttpS"),
	});
const interceptPattern = z.string().refine(validInterceptPattern, {
	error: () => t("help.session.expectedNonEmptyValidUrlPattern"),
});
const cookieOptions = z.object({
	url: cookieOrigin,
	path: cookiePath.optional(),
});

function storageCommands(type: StorageType) {
	const area = type === "local" ? "localStorage" : "sessionStorage";
	return commandGroup(
		{
			description: t("help.session.inspectAndManage", { area }),
			usage: t("help.session.sessionNameStorageGetSetClear", { type }),
		},
		{
			get: parsedPageCommand({
				behavior: readPage,
				description: t("help.session.readKeyOrListKeysSelected"),
				syntax: "delimited",
				args: z.object({ key: z.string().optional() }),
				options: z.object({ values: z.boolean().default(false) }),
				run: ({ page, input, request }) =>
					handleStorage(
						page,
						type,
						{ action: "get", ...input.args, ...input.options },
						request.json,
					),
			}),
			set: parsedPageCommand({
				access: type === "local" ? "exclusive" : undefined,
				behavior: readPage,
				description: t("help.session.storeValueAfterConfirmingSelectedTab"),
				syntax: "delimited",
				args: z.object({ key: z.string(), value: z.string() }),
				options: z.object({ origin: storageOrigin }),
				plan: ({ args, options }) => {
					const origin = new URL(options.origin).origin;
					return {
						run: ({ page, request }) =>
							handleStorage(
								page,
								type,
								{ action: "set", ...args, origin },
								request.json,
							),
					};
				},
			}),
			clear: parsedPageCommand({
				access: type === "local" ? "exclusive" : undefined,
				behavior: readPage,
				description: t("help.session.clearKeyOrThisStorageArea"),
				syntax: "delimited",
				args: z.object({ key: z.string().optional() }),
				options: z.object({
					origin: storageOrigin,
					dryRun: z.boolean().default(false),
				}),
				plan: ({ args, options }) => {
					const origin = new URL(options.origin).origin;
					return {
						run: ({ page, request }) =>
							handleStorage(
								page,
								type,
								{ action: "clear", ...args, origin, dryRun: options.dryRun },
								request.json,
							),
					};
				},
			}),
		},
	);
}

const authPath = z.object({
	path: z
		.string({ error: () => t("help.session.provideAnAuthStatePath") })
		.min(1)
		.meta({ callerPath: true }),
});
const dialogId = z.object({ dialogId: z.string().min(1).optional() });
function dialogPolicy(
	mode: "accept" | "dismiss" | "none",
	description: string,
) {
	return parsedPageCommand({
		behavior: readPage,
		description,
		run: ({ activeTabState, request }) =>
			configureDialogs(
				activeTabState.dialogs,
				mode,
				request.json,
				activeTabState.identity.id,
			),
	});
}
function offlineMode(offline: boolean) {
	return parsedContextCommand({
		annotate: true,
		description: offline
			? t("help.session.disconnectThisSession")
			: t("help.session.restoreConnectivityInThisSession"),
		keepsSnapshot: true,
		run: async ({ setOffline, request }) => {
			await setOffline(offline);
			if (request.json) return jsonResponse({ offline });
			return {
				ok: true,
				data: offline
					? t("help.session.offlineMode")
					: t("help.session.offlineModeOff"),
			};
		},
	});
}
export const sessionCommands = {
	clipboard: clipboardCommands,
	"auth-state": commandGroup(
		{
			description: t("help.session.saveOrLoadAuthState"),
			usage: t("help.session.sessionNameAuthStateSaveLoad"),
		},
		{
			save: parsedContextCommand({
				description: t("help.session.saveCookiesAndLocalstorageFile"),
				args: authPath,
				run: ({ sessionContext, input, request }) =>
					saveAuthState(sessionContext, input.args.path, request.json),
			}),
			load: parsedContextCommand({
				annotate: true,
				target: "page",
				description: t("help.session.loadCookiesAndLocalstorageFromFile"),
				args: authPath,
				run: (context) =>
					context.withPage(({ page }) =>
						loadAuthState(
							context,
							page,
							context.input.args.path,
							context.request.json,
						),
					),
			}),
		},
	),
	login: parsedPageCommand({
		behavior: { effect: "invalidate", inputUse: "unheld" },
		description: t("help.session.logInUsingConfiguredEnvironment"),
		usage: t("help.session.sessionNameLoginEnvEnvironmentFlags"),
		options: z.object({
			env: z
				.string({ error: () => t("help.session.provideEnv") })
				.trim()
				.min(1, { error: () => t("help.session.provideEnv") }),
		}),

		run: ({ page, input, config, environment, request }) =>
			handleLogin(
				config,
				page,
				input.options.env,
				environment.saveImage,
				request.json,
			),
	}),
	tab: tabCommands,

	dialog: commandGroup(
		{
			description: t("help.session.handleNativeBrowserDialogsAndSet"),
			usage: t("help.session.sessionNameDialogAcceptTextDialog"),
		},
		{
			accept: dialogControl({
				description: t("help.session.acceptPendingDialog"),
				args: z.object({ text: z.string().optional() }),
				options: dialogId,
				reply: ({ args, options }) => ({
					action: "accept",
					...args,
					...options,
				}),
			}),
			dismiss: dialogControl({
				description: t("help.session.dismissPendingDialog"),
				options: dialogId,
				reply: ({ options }) => ({ action: "dismiss", ...options }),
			}),
			status: dialogControl({
				description: t("help.session.inspectPendingDialogOrHandedOff"),
				options: z.object({ actionId: z.string().min(1).optional() }),
				reply: ({ options }) => ({ action: "status", ...options }),
			}),
			"auto-accept": dialogPolicy(
				"accept",
				t("help.session.acceptFutureDialogsThisTab"),
			),
			"auto-dismiss": dialogPolicy(
				"dismiss",
				t("help.session.dismissFutureDialogsThisTab"),
			),
			"auto-off": dialogPolicy(
				"none",
				t("help.session.waitManualRepliesThisTab"),
			),
		},
	),
	frame: commandGroup(
		{
			description: t("help.session.selectDocumentDomCommandsInThis"),
			usage: t("help.session.sessionNameFrameListListAll"),
		},
		{
			list: parsedPageCommand({
				behavior: readPage,
				description: t("help.session.listAllFrames"),
				plan: () => ({ inspection: true }),
				run: ({ page, activeTabState, request }) =>
					listFrames(page, activeTabState, request.json),
			}),
			switch: parsedPageCommand({
				behavior: readPage,
				description: t("help.session.selectFrameByIndexNameUrl"),
				args: z.object({ target: z.string().optional() }),
				options: z.object({ selector: z.string().optional() }),
				plan: ({ args, options }) => {
					const selection = prepareFrameTarget(args.target, options.selector);
					return {
						run: ({ page, activeTabState, request }) =>
							selectFrame(page, activeTabState, selection, request.json),
					};
				},
			}),
			main: parsedPageCommand({
				behavior: readPage,
				description: t("help.session.returnMainDocument"),
				run: ({ page, activeTabState, request }) =>
					selectFrame(page, activeTabState, undefined, request.json),
			}),
		},
	),
	intercept: commandGroup(
		{
			description: t("help.session.mockOrBlockNetworkRequests"),
			usage: t("help.session.interceptManagementUsage"),
		},
		{
			add: parsedPageCommand({
				behavior: { effect: "invalidate" },
				description: t("help.session.mockOrBlockRequestsMatchingUrl"),
				usage: t("help.session.interceptAddUsage"),
				args: z.object({
					pattern: interceptPattern.describe(t("help.session.interceptGlob")),
				}),
				options: z.object({
					method: z
						.string()
						.optional()
						.describe(t("help.session.interceptMethod")),
					type: z.string().optional().describe(t("help.session.interceptType")),
					status: z
						.string()
						.optional()
						.describe(t("help.session.interceptStatus")),
					body: z.string().optional().describe(t("help.session.interceptBody")),
					contentType: z
						.string()
						.optional()
						.describe(t("help.session.interceptContentType")),
					allowOrigin: z
						.string()
						.optional()
						.describe(t("help.session.interceptAllowOrigin")),
					abort: z
						.boolean()
						.optional()
						.describe(t("help.session.interceptAbort")),
					handler: callerPath()
						.min(1)
						.optional()
						.meta({
							callerPath: true,
							description: t("help.session.interceptHandler"),
						}),
					passthrough: z
						.boolean()
						.optional()
						.describe(t("help.session.interceptPassthrough")),
				}),
				plan: ({ args, options }) => {
					const rule = prepareInterceptRule(args.pattern, options);
					return {
						run: ({ activeTabState, withPageLifetime, request, signal }) =>
							withPageLifetime(() =>
								addInterceptRule(
									activeTabState.interceptState,
									args.pattern,
									rule,
									request.json,
									signal,
								),
							),
					};
				},
			}),
			remove: parsedPageCommand({
				behavior: { effect: "invalidate" },
				description: t("help.session.removeRuleUrlPattern"),
				args: z.object({ pattern: interceptPattern }),
				run: ({ activeTabState, withPageLifetime, request, input: { args } }) =>
					withPageLifetime(() =>
						removeInterceptRule(
							activeTabState.interceptState,
							args.pattern,
							request.json,
						),
					),
			}),
			list: parsedPageCommand({
				behavior: readPage,
				description: t("help.session.listInterceptionRulesInThisTab"),
				plan: () => ({ inspection: true }),
				run: ({ activeTabState, request }) =>
					listInterceptRules(activeTabState.interceptState, request.json),
			}),
			clear: parsedPageCommand({
				behavior: { effect: "invalidate" },
				description: t("help.session.removeAllInterceptionRulesInThis"),
				run: ({ activeTabState, withPageLifetime, request }) =>
					withPageLifetime(() =>
						removeInterceptRule(
							activeTabState.interceptState,
							undefined,
							request.json,
						),
					),
			}),
		},
	),
	cookies: commandGroup(
		{
			description: t("help.session.inspectAndManageCookies"),
			usage: t("help.session.sessionNameCookiesGetSetClear"),
		},
		{
			get: parsedContextCommand({
				target: "inventory",
				description: t("help.session.readCookieMetadataAcrossSession"),
				options: z.object({ domain: z.string().min(1).optional() }),
				keepsSnapshot: true,
				run: ({ sessionContext, input, request }) =>
					getCookies(sessionContext, input.options.domain, request.json),
			}),
			set: parsedContextCommand({
				annotate: true,
				target: "page",
				description: t("help.session.setHostOnlyCookieSelectedTab"),
				syntax: "delimited",
				args: z.object({ name: cookieName, value: cookieValue }),
				options: cookieOptions.extend({
					expires: z
						.number()
						.int()
						.refine((value) => value > Date.now() / 1000, {
							error: () => t("help.session.expiresMustBeFutureUnixTime"),
						})
						.optional(),
					secure: z.boolean().default(false),
					httpOnly: z.boolean().default(false),
					sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
				}),
				keepsSnapshot: true,
				run: ({ withPage, sessionContext, input, request }) =>
					withPage(({ page }) =>
						setCookie(
							sessionContext,
							page,
							input.args.name,
							input.args.value,
							input.options,
							request.json,
						),
					),
			}),
			clear: parsedContextCommand({
				annotate: true,
				target: "page",
				description: t(
					"help.session.deleteUnpartitionedHostOnlyCookiesSelected",
				),
				options: cookieOptions.extend({ name: cookieName.optional() }),
				keepsSnapshot: true,
				run: ({ withPage, sessionContext, input, request }) =>
					withPage(({ page }) =>
						clearCookies(sessionContext, page, input.options, request.json),
					),
			}),
		},
	),
	storage: commandGroup(
		{
			description: t("help.session.inspectAndManageWebStorage"),
			usage: t("help.session.sessionNameStorageLocalSessionGet"),
		},
		{ local: storageCommands("local"), session: storageCommands("session") },
	),
	throttle: parsedPageCommand({
		behavior: readPage,
		description: t("help.session.throttleThisTabUntilDisabledOr"),
		usage: t("help.session.sessionNameThrottlePresetOffStatus"),
		args: throttleArgs,
		options: throttleOptions,
		plan: ({ args, options }) => {
			const mode = resolveThrottle(args.preset, options);
			return {
				inspection: mode === "status",
				run: ({ environment, request }) =>
					handleThrottle(environment, mode, request.json),
			};
		},
	}),
	offline: commandGroup(
		{
			description: t("help.session.setOfflineModeSession"),
			usage: t("help.session.sessionNameOfflineOffAppliesOpen"),
		},
		{ on: offlineMode(true), off: offlineMode(false) },
	),
};
