import { validateHeaderName, validateHeaderValue } from "node:http";
import { t } from "@boathook/i18n";
import {
	type BrowserContext,
	type CDPSession,
	CommandError,
	type CommandInput,
	definePlugin,
	type NetworkRules,
} from "@boathook/plugin-sdk";
import { compileSafePattern, RingBuffer } from "@boathook/plugin-sdk/utilities";
import { z } from "incur";
import { version } from "../package.json";
import { compileHeaderRules } from "./rules.ts";

const scopeSchema = z.strictObject({
	hosts: z.array(z.string()).default([]),
	hostRegex: z.array(z.string()).default([]),
});
const optionsSchema = z
	.strictObject({
		scope: z.union([z.literal("all"), scopeSchema]).default("all"),
		set: z.record(z.string(), z.string()).default({}),
	})
	.transform(normalizeOptions)
	.check(({ value: { set, scope } }) => {
		compileHeaderRules(set, scope);
	});
type Options = z.infer<typeof optionsSchema>;
type Transport = "http" | "ws";
type Evidence = {
	version: number;
	transport: Transport;
	host: string;
	matched: boolean;
};
type HeaderVersion = {
	options: Options;
	version: number;
	matches: (host: string) => boolean;
};

type RecordEvidence = (
	transport: Transport,
	url: string,
	version: HeaderVersion,
	matched: boolean,
) => void;

function hostname(input: string): string {
	try {
		const url = new URL(input.includes("://") ? input : `http://${input}`);
		if (url.username || url.password || !url.hostname) throw new Error();
		return url.hostname.toLowerCase().replace(/\.$/, "");
	} catch {
		throw new CommandError(
			"INVALID_HOST",
			t("headers.pleaseProvideValidTargetDomain"),
		);
	}
}

function normalizeOptions(options: {
	scope: "all" | z.infer<typeof scopeSchema>;
	set: Record<string, string>;
}) {
	const headers = new Headers();
	for (const [name, value] of Object.entries(options.set)) {
		try {
			validateHeaderName(name);
			validateHeaderValue(name, value);
			headers.set(name, value);
		} catch {
			throw new CommandError(
				"INVALID_HEADER",
				t("headers.pleaseCheckFormatRequestHeaderName"),
			);
		}
	}
	const { scope } = options;
	if (scope === "all") return { set: Object.fromEntries(headers), scope };
	if (!scope.hosts.length && !scope.hostRegex.length) {
		throw new CommandError(
			"EMPTY_HEADER_SCOPE",
			t("headers.pleaseRetainAtLeastOneFilter"),
		);
	}
	for (const pattern of scope.hostRegex) {
		try {
			compileSafePattern(pattern);
		} catch {
			throw new CommandError(
				"INVALID_HOST_REGEX",
				t("headers.cannotCompileDomainRegexPleaseCorrect", { pattern }),
			);
		}
	}
	return {
		set: Object.fromEntries(headers),
		scope: {
			hosts: [...new Set(scope.hosts.map(hostname))],
			hostRegex: [...new Set(scope.hostRegex)],
		},
	};
}

function describe(options: Options, version?: number) {
	return { scope: options.scope, names: Object.keys(options.set), version };
}

function scopeMatcher(scope: Options["scope"]): (host: string) => boolean {
	if (scope === "all") return () => true;
	const hosts = new Set(scope.hosts);
	const patterns = scope.hostRegex.map(compileSafePattern);
	return (host) =>
		hosts.has(host) || patterns.some((pattern) => pattern.test(host));
}

async function apply(
	options: Options,
	version: number,
	networkRules: NetworkRules | undefined,
): Promise<HeaderVersion> {
	const { scope, set } = options;
	const matches = scopeMatcher(scope);
	const rules = compileHeaderRules(set, scope);
	if (networkRules) {
		await networkRules.replace(rules);
	} else if (rules.length) {
		throw new CommandError(
			"NETWORK_RULES_UNAVAILABLE",
			t("headers.currentSessionCannotModifyHttpAnd"),
		);
	}
	return { options, version, matches };
}

function matchesHeaders(
	options: Options,
	headers: Record<string, unknown>,
): boolean {
	const actual = Object.fromEntries(
		Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
	);
	return Object.entries(options.set).every(
		([key, value]) => actual[key] === value,
	);
}

function watchHttp(
	cdp: CDPSession,
	current: () => HeaderVersion,
	record: RecordEvidence,
): void {
	type Hop = { url: string; version: HeaderVersion; preflight: boolean };
	type Comparison = { version: HeaderVersion; matched: boolean };
	type Pending = { active?: Hop; sent: Hop[]; comparisons: Comparison[] };
	const requests = new Map<string, Pending>();
	function requestFor(id: string): Pending {
		const existing = requests.get(id);
		if (existing) return existing;
		if (requests.size >= 500) {
			const oldest = requests.keys().next().value;
			if (oldest !== undefined) requests.delete(oldest);
		}
		const pending: Pending = { sent: [], comparisons: [] };
		requests.set(id, pending);
		return pending;
	}
	// Redirect hops reuse the CDP request ID. Pair only hops with real wire headers.
	function recordCompleted(pending: Pending) {
		while (pending.sent.length && pending.comparisons.length) {
			const hop = pending.sent.shift();
			const comparison = pending.comparisons.shift();
			if (
				hop &&
				comparison &&
				!hop.preflight &&
				hop.version === comparison.version &&
				/^https?:/.test(hop.url)
			) {
				record("http", hop.url, hop.version, comparison.matched);
			}
		}
	}
	function finishHop(pending: Pending, sent: boolean): void {
		if (sent && pending.active) pending.sent.push(pending.active);
		pending.active = undefined;
		recordCompleted(pending);
	}
	cdp.on(
		"Network.requestWillBeSent",
		({ requestId, request, redirectResponse, redirectHasExtraInfo, type }) => {
			const pending = requestFor(requestId);
			if (redirectResponse) finishHop(pending, redirectHasExtraInfo);
			pending.active = {
				url: request.url,
				version: current(),
				preflight: type === "Preflight",
			};
		},
	);
	cdp.on("Network.requestWillBeSentExtraInfo", ({ requestId, headers }) => {
		const pending = requestFor(requestId);
		const version = current();
		pending.comparisons.push({
			version,
			matched: matchesHeaders(version.options, headers),
		});
		recordCompleted(pending);
		if (!pending.active && !pending.sent.length && !pending.comparisons.length)
			requests.delete(requestId);
	});
	cdp.on("Network.responseReceived", ({ requestId, hasExtraInfo }) => {
		const pending = requests.get(requestId);
		if (!pending) return;
		finishHop(pending, hasExtraInfo);
		if (!pending.sent.length && !pending.comparisons.length)
			requests.delete(requestId);
	});
	cdp.on("Network.loadingFailed", ({ requestId }) =>
		requests.delete(requestId),
	);
}

function watchWebSocket(
	cdp: CDPSession,
	current: () => HeaderVersion,
	record: RecordEvidence,
): void {
	const urls = new Map<string, string>();
	cdp.on("Network.webSocketCreated", ({ requestId, url }) => {
		if (urls.size >= 500) urls.delete(urls.keys().next().value ?? "");
		urls.set(requestId, url);
	});
	cdp.on("Network.webSocketClosed", ({ requestId }) => urls.delete(requestId));
	cdp.on(
		"Network.webSocketWillSendHandshakeRequest",
		({ requestId, request }) => {
			const url = urls.get(requestId);
			if (url) {
				const version = current();
				record(
					"ws",
					url,
					version,
					matchesHeaders(version.options, request.headers),
				);
			}
		},
	);
}

function parseHeaderPairs(headers: string[]): Record<string, string> {
	return Object.fromEntries(
		headers.map((pair) => {
			const separator = pair.indexOf("=");
			if (separator <= 0)
				throw new CommandError(
					"INVALID_HEADER",
					t("headers.provideRequestHeadersUsingHeaderName"),
				);
			return [pair.slice(0, separator), pair.slice(separator + 1)];
		}),
	);
}

const scopeFlags = z.object({
	host: z.array(z.string()).optional(),
	regex: z.array(z.string()).optional(),
});

export default definePlugin({
	name: "headers",
	version,
	optionsSchema,
	create({ command }) {
		const headerName = z.string().describe(t("headers.requestHeaderName"));
		let context: BrowserContext;
		let networkRules: NetworkRules | undefined;
		let live: HeaderVersion;
		const evidence = new RingBuffer<Evidence>(500);

		function record(
			transport: Transport,
			url: string,
			version: HeaderVersion,
			matched: boolean,
		): void {
			if (live !== version) return;
			const host = hostname(url);
			if (version.matches(host))
				evidence.push({ version: version.version, transport, host, matched });
		}

		function mutate<
			Args extends z.ZodObject | undefined = undefined,
			Flags extends z.ZodObject | undefined = undefined,
		>(
			name: string,
			summary: string,
			usage: string,
			input: { args?: Args; flags?: Flags },
			change: (options: Options, input: CommandInput<Args, Flags>) => Options,
		) {
			return command.session({
				name,
				summary,
				usage: t("headers.sessionNamePluginHeaders", { usage }),
				...input,
				run({ config, input }) {
					const next = optionsSchema.parse(change(config.current, input));
					return config.change(() => ({ options: next, data: describe(next) }));
				},
			});
		}

		const read = (name: "list" | "scope list") =>
			command.inspect({
				name,
				summary: t("headers.viewRequestHeaderNameScopeAnd"),
				usage: t("headers.sessionNamePluginHeaders2", { name }),
				run({ config }) {
					return {
						...describe(config.current, live.version),
						capabilities: {
							networkRules: Boolean(networkRules),
							networkObservation: true,
						},
					};
				},
			});

		const scopeCommands = ["add", "remove"].map((action) =>
			mutate(
				`scope ${action}`,
				t("headers.modifyRequestTargetDomainCondition"),
				t("headers.scopeHostHostRegexPattern", { action }),
				{ flags: scopeFlags },
				(options, { host, regex }) => {
					const hosts = (host ?? []).map(hostname);
					const hostRegex = regex ?? [];
					if (!hosts.length && !hostRegex.length)
						throw new CommandError(
							"INVALID_ARGUMENTS",
							t("headers.pleaseProvideHostHostOrRegex"),
						);
					if (action === "remove" && options.scope === "all") return options;
					const before =
						options.scope === "all"
							? { hosts: [], hostRegex: [] }
							: options.scope;
					return {
						...options,
						scope: {
							hosts:
								action === "add"
									? [...before.hosts, ...hosts]
									: before.hosts.filter((host) => !hosts.includes(host)),
							hostRegex:
								action === "add"
									? [...before.hostRegex, ...hostRegex]
									: before.hostRegex.filter(
											(regex) => !hostRegex.includes(regex),
										),
						},
					};
				},
			),
		);

		return {
			async prepareContext({
				context: browserContext,
				options,
				capabilities,
				onDispose,
			}) {
				context = browserContext;
				networkRules = capabilities.networkRules;
				live = await apply(options, 1, networkRules);
				onDispose(() => {
					if (context.browser()?.isConnected())
						return networkRules?.replace([]);
				});
			},
			async preparePage({ rawPage, onDispose }) {
				const cdp = await context.newCDPSession(rawPage);
				onDispose(async () => {
					try {
						await cdp.detach();
					} catch (error) {
						if (!rawPage.isClosed()) throw error;
					}
				});
				const current = () => live;
				watchHttp(cdp, current, record);
				watchWebSocket(cdp, current, record);
				await cdp.send("Network.enable");
			},
			async applyOptions({ previous, next, execution, onRollback }) {
				execution.signal.throwIfAborted();
				const { version } = live;
				onRollback(async () => {
					live = await apply(previous, version, networkRules);
					evidence.clear();
				});
				live = await apply(next, version + 1, networkRules);
			},
			commands: [
				read("list"),
				read(
					/* i18n-technical: Machine-readable syntax or value */ "scope list",
				),
				mutate(
					"replace",
					t("headers.replaceEntireRequestHeaders"),
					t("headers.replaceHeaderNameValueHeaderName"),
					{ flags: z.object({ header: z.array(z.string()).min(1) }) },
					(options, { header }) => ({
						...options,
						set: parseHeaderPairs(header),
					}),
				),
				mutate(
					"set",
					t("headers.setRequestHeaderOverrideValue"),
					t("headers.setNameValue"),
					{ args: z.object({ name: headerName, value: z.string() }) },
					(options, { name, value }) => ({
						...options,
						set: { ...options.set, [name.toLowerCase()]: value },
					}),
				),
				mutate(
					"remove",
					t("headers.removeRequestHeaderOverrideValue"),
					t("headers.removeName"),
					{ args: z.object({ name: headerName }) },
					(options, { name }) => ({
						...options,
						set: Object.fromEntries(
							Object.entries(options.set).filter(
								([key]) => key !== name.toLowerCase(),
							),
						),
					}),
				),
				...scopeCommands,
				mutate(
					/* i18n-technical: Machine-readable syntax or value */ "scope all",
					t("headers.restoreGlobalScope"),
					t("headers.scopeAll"),
					{},
					(options) => ({
						...options,
						scope: "all",
					}),
				),
				command.session({
					name: "verify",
					summary: t("headers.inspectActualBrowserRequestsInCurrent"),
					usage: t("headers.sessionNamePluginHeadersVerifyTransport"),
					flags: z.object({
						transport: z.enum(["http", "ws"]).optional(),
						host: z.string().optional(),
					}),
					run({ input }) {
						const { version } = live;
						const host = input.host && hostname(input.host);
						const observed = evidence.peek(
							(item) =>
								item.version === version &&
								(!host || item.host === host) &&
								(!input.transport || item.transport === input.transport),
						);
						const required = input.transport
							? [input.transport]
							: ["http", "ws"];
						if (
							!required.every((type) =>
								observed.some(({ transport }) => transport === type),
							)
						) {
							throw new CommandError(
								"INSUFFICIENT_EVIDENCE",
								t("headers.triggerDesiredHttpRequestOrCreate"),
								4,
							);
						}
						if (observed.some(({ matched }) => !matched))
							throw new CommandError(
								"HEADER_MISMATCH",
								t("headers.observedInconsistencyBetweenRequestHeadersAnd"),
								4,
							);
						return { version, observed };
					},
				}),
			],
		};
	},
});
