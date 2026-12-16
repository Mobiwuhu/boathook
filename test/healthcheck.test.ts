import { describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { RingBuffer } from "@boathook/plugin-sdk/utilities";
import { Parser } from "incur";
import type { Page } from "playwright";
import type { ConsoleEntry } from "../packages/core/src/browser/cdp-console.ts";
import { workflowsCommands } from "../packages/core/src/commands/definitions/workflows.ts";
import {
	handleHealthcheck,
	healthcheckOptions,
} from "../packages/core/src/commands/healthcheck.ts";
import type { CommandConfig } from "../packages/core/src/config/schema.ts";

const BASE_CONFIG: CommandConfig = {
	environments: {
		staging: {
			loginUrl: "https://example.com/login",
			userEnvVar: "U",
			passEnvVar: "P",
			successCondition: { urlContains: "/dashboard" },
		},
	},
	healthcheck: {
		pages: [
			{ url: "{{base_url}}/api/health", name: "API Health", screenshot: false },
			{ url: "{{base_url}}/dashboard", name: "Dashboard" },
			{ url: "{{base_url}}/settings", name: "Settings" },
		],
	},
};

test.each([
	"0",
	"-1",
	"1.5",
	"not-a-number",
	"Infinity",
])("rejects invalid concurrency %s before executing the healthcheck", (value) => {
	const prepared = workflowsCommands.healthcheck.prepare("healthcheck", [
		"--parallel",
		"--concurrency",
		value,
	]);
	expect(prepared).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
});

const prepare = (args: string[]) =>
	workflowsCommands.healthcheck.prepare("healthcheck", args);

describe("healthcheck command arguments", () => {
	test("accepts no flags and each supported reporter", () => {
		for (const args of [
			[],
			["--reporter", "json"],
			["--reporter", "markdown"],
			["--reporter", "junit"],
		]) {
			expect(prepare(args).ok).toBe(true);
		}
	});

	test.each([
		["--reporter", "csv"],
		["--reporter"],
		["--var", "key"],
		["--junit-property", "=value", "--reporter", "junit"],
		["--junit-property", "ci=yes", "--reporter", "json"],
		["--concurrency", "2"],
		["--parallel", "--concurrency"],
	])("rejects invalid option combinations: %s %s", (...args) => {
		expect(prepare(args)).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
		});
	});

	test("advertises the supported negative flag", () => {
		expect(prepare(["--no-screenshots"]).ok).toBe(true);
		expect(workflowsCommands.healthcheck.options?.shape).toHaveProperty(
			"--no-screenshots",
		);
	});
});

describe("handleHealthcheck — validation", () => {
	test("returns error when no config", async () => {
		const result = await handleHealthcheck(null, {}, { page: mockPage() });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("session configuration");
		}
	});

	test("returns error when no healthcheck config", async () => {
		const configNoHc: CommandConfig = {
			environments: BASE_CONFIG.environments,
		};
		const result = await handleHealthcheck(
			configNoHc,
			{},
			{ page: mockPage() },
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("No healthcheck pages defined");
		}
	});
});

// -- Helpers for runtime tests --

test("a repeated webhook sends the report to the first destination", async () => {
	const sent = Promise.withResolvers<string>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			sent.resolve(new URL(request.url).pathname);
			return new Response(null, { status: 204 });
		},
	});
	try {
		const { options } = Parser.parse(
			[
				"--webhook",
				new URL("/first", server.url).href,
				"--webhook",
				new URL("/second", server.url).href,
			],
			{ options: healthcheckOptions },
		);
		const result = await handleHealthcheck(
			singlePageConfig({ screenshot: false }),
			options,
			{ page: mockPage(), ...makeDeps() },
		);
		expect(result.ok).toBe(true);
		expect(await sent.promise).toBe("/first");
	} finally {
		server.stop(true);
	}
});

function makeDeps() {
	return { consoleBuffer: new RingBuffer<ConsoleEntry>() };
}

function makeConsoleEntry(overrides: Partial<ConsoleEntry> = {}): ConsoleEntry {
	return {
		level: "error",
		text: "Uncaught TypeError",
		location: {
			url: "https://example.com/app.js",
			lineNumber: 42,
			columnNumber: 1,
		},
		...overrides,
	};
}

/**
 * Build a mock Playwright Page with configurable behaviour.
 * - `gotoFn` controls navigation (defaults to resolving successfully).
 * - `bodyText` is returned by `innerText("body")`.
 * - `currentUrl` is returned by `url()`.
 * - `visibleSelectors` controls which selectors report as visible.
 * - `elementCounts` maps selectors to the count returned by `locator(sel).count()`.
 */
function mockPage(
	opts: {
		gotoFn?: (...args: any[]) => Promise<any>;
		bodyText?: string;
		currentUrl?: string;
		visibleSelectors?: Set<string>;
		elementCounts?: Record<string, number>;
		elementTexts?: Record<string, string>;
	} = {},
) {
	const {
		gotoFn = mock(() => Promise.resolve()),
		bodyText = "",
		currentUrl = "https://example.com/dashboard",
		visibleSelectors = new Set<string>(),
		elementCounts = {},
		elementTexts = {},
	} = opts;

	const page: any = {
		context: () => ({
			newCDPSession: async () =>
				Object.assign(new EventEmitter(), {
					send: mock(async () => {}),
					detach: mock(async () => {}),
				}),
		}),
		goto: gotoFn,
		screenshot: mock(() => Promise.resolve()),
		innerText: mock((sel: string) => {
			if (sel === "body") return Promise.resolve(bodyText);
			if (elementTexts[sel]) return Promise.resolve(elementTexts[sel]);
			return Promise.resolve("");
		}),
		url: mock(() => currentUrl),
		locator: mock((selector: string) => {
			const isVisible = visibleSelectors.has(selector);
			const count = elementCounts[selector] ?? (isVisible ? 1 : 0);
			const text = elementTexts[selector] ?? "";
			return {
				isVisible: () => Promise.resolve(isVisible),
				count: () => Promise.resolve(count),
				innerText: () => Promise.resolve(text),
			};
		}),
	};
	return page;
}

function singlePageConfig(
	pageOverrides: Record<string, any> = {},
): CommandConfig {
	return {
		environments: BASE_CONFIG.environments,
		healthcheck: {
			pages: [
				{
					url: "https://example.com/home",
					name: "Home",
					screenshot: false,
					...pageOverrides,
				},
			],
		},
	};
}

// -- Runtime tests --

describe("handleHealthcheck — successful navigation", () => {
	test("parallel checks honor a positive concurrency limit and release scratch tabs", async () => {
		let active = 0;
		let peak = 0;
		const checked: string[] = [];
		const options = Parser.parse(
			[
				"--parallel",
				"--concurrency",
				"2",
				"--no-screenshots",
				"--var",
				"base_url=https://example.com",
			],
			{ options: healthcheckOptions },
		).options;
		const result = await handleHealthcheck(BASE_CONFIG, options, {
			async withScratchPage<T>(run: (page: Page) => Promise<T>): Promise<T> {
				active++;
				peak = Math.max(peak, active);
				try {
					return await run(
						mockPage({
							gotoFn: async (url) => {
								checked.push(url);
							},
						}),
					);
				} finally {
					active--;
				}
			},
		});
		expect(result.ok).toBe(true);
		expect(checked).toEqual(
			BASE_CONFIG.healthcheck?.pages.map(({ url }) =>
				url.replace("{{base_url}}", "https://example.com"),
			),
		);
		expect(peak).toBe(2);
		expect(active).toBe(0);
	});

	test("reports failing HTTP status even without a configured assertion", async () => {
		const page = mockPage({ gotoFn: async () => ({ status: () => 503 }) });
		expect(
			await handleHealthcheck(singlePageConfig(), {}, { page }),
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("HTTP 503"),
		});
	});

	test("fails a parallel page if it logs the explicitly configured console level", async () => {
		const page = mockPage();
		const client = await page.context().newCDPSession();
		page.context = () => ({ newCDPSession: async () => client });
		page.goto = mock(async () => {
			client.emit("Runtime.consoleAPICalled", {
				type: "error",
				args: [{ value: "scratch failure" }],
			});
		});
		const result = await handleHealthcheck(
			singlePageConfig({ console: "error" }),
			{ parallel: true },
			{
				withScratchPage: (run) => run(page),
			},
		);
		expect(result).toMatchObject({
			ok: false,
			error: expect.stringContaining("scratch failure"),
		});
		expect(client.detach).toHaveBeenCalled();
	});

	test("returns ok when all pages pass", async () => {
		const config = singlePageConfig();
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		expect(page.goto).toHaveBeenCalledTimes(1);
		expect(page.goto).toHaveBeenCalledWith("https://example.com/home", {
			waitUntil: "domcontentloaded",
			timeout: 30_000,
		});
	});

	test("report contains page name and URL on success", async () => {
		const config = singlePageConfig();
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("1/1 pages passed");
			expect(result.data).toContain("Home");
			expect(result.data).toContain("https://example.com/home");
			// Console should be clean when no errors
			expect(result.data).toContain("Console: clean");
		}
	});
});

describe("handleHealthcheck — navigation failure", () => {
	test("marks page as failed when goto throws", async () => {
		const config = singlePageConfig();
		const page = mockPage({
			gotoFn: mock(() =>
				Promise.reject(new Error("net::ERR_CONNECTION_REFUSED")),
			),
		});
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("0/1 pages passed");
			expect(result.error).toContain("Navigation failed");
			expect(result.error).toContain("net::ERR_CONNECTION_REFUSED");
		}
	});

	test("handles non-Error throw in navigation", async () => {
		const config = singlePageConfig();
		const page = mockPage({
			gotoFn: mock(() => Promise.reject("timeout")),
		});
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Navigation failed: timeout");
		}
	});
});

describe("handleHealthcheck — screenshots", () => {
	test("skips screenshot when --no-screenshots is passed", async () => {
		const config = singlePageConfig({ screenshot: true });
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(
			config,
			Parser.parse(["--no-screenshots"], { options: healthcheckOptions })
				.options,
			{ page, ...deps },
		);

		expect(result.ok).toBe(true);
		expect(page.screenshot).not.toHaveBeenCalled();
	});

	test("skips screenshot when page config has screenshot: false", async () => {
		const config = singlePageConfig({ screenshot: false });
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		expect(page.screenshot).not.toHaveBeenCalled();
	});

	test("takes screenshot when enabled and report includes path", async () => {
		const config = singlePageConfig({ screenshot: true });
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		expect(page.screenshot).toHaveBeenCalledTimes(1);
		if (result.ok) {
			expect(result.data).toContain("Screenshot:");
			expect(result.data).toContain("healthcheck-home-");
			// Screenshots section at the bottom
			expect(result.data).toContain("Screenshots:");
		}
	});

	test("reports capture failure without claiming a screenshot was produced", async () => {
		const page = mockPage();
		page.screenshot.mockRejectedValueOnce(new Error("capture failed"));
		const result = await handleHealthcheck(
			singlePageConfig({ screenshot: true }),
			{},
			{ page },
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Screenshot failed: capture failed");
			expect(result.error).not.toContain("Screenshots:");
		}
	});

	test("screenshot defaults to enabled when not explicitly set", async () => {
		// Remove the screenshot: false override
		const config: CommandConfig = {
			environments: BASE_CONFIG.environments,
			healthcheck: {
				pages: [{ url: "https://example.com/page", name: "Page" }],
			},
		};
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		expect(page.screenshot).toHaveBeenCalledTimes(1);
	});
});

describe("handleHealthcheck — console errors", () => {
	test("passes with console warnings when console is not explicitly configured", async () => {
		const config = singlePageConfig();
		const page = mockPage();
		const deps = makeDeps();

		// Push console errors after drain is called (simulating browser console output)
		const originalGoto = page.goto;
		page.goto = mock(async (...args: any[]) => {
			await originalGoto(...args);
			deps.consoleBuffer.push(makeConsoleEntry());
		});

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		// Page should PASS — console errors are warnings by default
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Console warnings:");
			expect(result.data).toContain("Uncaught TypeError");
			expect(result.data).not.toContain("Console errors:");
		}
	});

	test("fails when console is explicitly configured and buffer has errors", async () => {
		const config = singlePageConfig({ console: "error" });
		const page = mockPage();
		const deps = makeDeps();

		const originalGoto = page.goto;
		page.goto = mock(async (...args: any[]) => {
			await originalGoto(...args);
			deps.consoleBuffer.push(makeConsoleEntry());
		});

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		// Page should FAIL — console checking was explicitly opted into
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Console errors:");
			expect(result.error).toContain("Uncaught TypeError");
		}
	});

	test("fails when console: warning is explicitly configured and buffer has warnings", async () => {
		const config = singlePageConfig({ console: "warning" });
		const page = mockPage();
		const deps = makeDeps();

		const originalGoto = page.goto;
		page.goto = mock(async (...args: any[]) => {
			await originalGoto(...args);
			deps.consoleBuffer.push(
				makeConsoleEntry({ level: "warning", text: "Deprecated API usage" }),
			);
		});

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		// Page should FAIL — console checking was explicitly opted into
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Console warnings:");
			expect(result.error).toContain("Deprecated API usage");
		}
	});

	test("passes when console buffer is empty", async () => {
		const config = singlePageConfig();
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
	});

	test("drains console buffer before each page navigation", async () => {
		const config = singlePageConfig();
		const page = mockPage();
		const deps = makeDeps();

		// Push a stale console error that should be drained before navigation
		deps.consoleBuffer.push(makeConsoleEntry({ text: "stale error" }));

		// The drain before navigation should clear this, and no new errors appear
		// after navigation, so the page should pass.
		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
	});

	test("shows Console: clean when no console entries and console not configured", async () => {
		const config = singlePageConfig();
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Console: clean");
		}
	});

	test("shows Console: clean when console explicitly configured but buffer empty", async () => {
		const config = singlePageConfig({ console: "error" });
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Console: clean");
		}
	});
});

describe("handleHealthcheck — assertions", () => {
	test("passes when textContains assertion matches", async () => {
		const config = singlePageConfig({
			assertions: [{ textContains: "Welcome" }],
		});
		const page = mockPage({ bodyText: "Welcome to the dashboard" });
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Assertions: 1/1 passed");
		}
	});

	test("fails when textContains assertion does not match", async () => {
		const config = singlePageConfig({
			assertions: [{ textContains: "Admin Panel" }],
		});
		const page = mockPage({ bodyText: "Welcome to the dashboard" });
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Assertions: 0/1 passed");
			expect(result.error).toContain('textContains "Admin Panel"');
		}
	});

	test("passes when urlContains assertion matches", async () => {
		const config = singlePageConfig({
			assertions: [{ urlContains: "/dashboard" }],
		});
		const page = mockPage({ currentUrl: "https://example.com/dashboard" });
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
	});

	test("fails when urlContains assertion does not match", async () => {
		const config = singlePageConfig({
			assertions: [{ urlContains: "/settings" }],
		});
		const page = mockPage({ currentUrl: "https://example.com/dashboard" });
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain('urlContains "/settings"');
		}
	});

	test("passes when visible assertion matches", async () => {
		const config = singlePageConfig({
			assertions: [{ visible: "#main-content" }],
		});
		const page = mockPage({ visibleSelectors: new Set(["#main-content"]) });
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Assertions: 1/1 passed");
		}
	});

	test("fails when visible assertion does not match", async () => {
		const config = singlePageConfig({
			assertions: [{ visible: "#missing-element" }],
		});
		const page = mockPage({ visibleSelectors: new Set() });
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain('visible "#missing-element"');
		}
	});

	test("handles multiple assertions with mixed results", async () => {
		const config = singlePageConfig({
			assertions: [
				{ textContains: "Welcome" },
				{ urlContains: "/admin" },
				{ visible: "#header" },
			],
		});
		const page = mockPage({
			bodyText: "Welcome to the app",
			currentUrl: "https://example.com/dashboard",
			visibleSelectors: new Set(["#header"]),
		});
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		// textContains passes, urlContains fails, visible passes => overall fail
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Assertions: 2/3 passed");
			expect(result.error).toContain('urlContains "/admin"');
		}
	});

	test("skips assertions when none are configured", async () => {
		const config = singlePageConfig();
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).not.toContain("Assertions:");
		}
	});
});

describe("handleHealthcheck — variable interpolation", () => {
	test("interpolates vars in page URLs", async () => {
		const config: CommandConfig = {
			environments: BASE_CONFIG.environments,
			healthcheck: {
				pages: [
					{
						url: "{{base_url}}/status",
						name: "Status",
						screenshot: false,
					},
				],
			},
		};
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(
			config,
			Parser.parse(
				[
					"--var",
					"base_url=https://superseded.example.com",
					"--var",
					"base_url=https://staging.example.com",
				],
				{ options: healthcheckOptions },
			).options,
			{ page, ...deps },
		);

		expect(result.ok).toBe(true);
		expect(page.goto).toHaveBeenCalledWith(
			"https://staging.example.com/status",
			expect.objectContaining({ waitUntil: "domcontentloaded" }),
		);
	});

	test("fails without visiting a URL with a missing template variable", async () => {
		const config: CommandConfig = {
			environments: BASE_CONFIG.environments,
			healthcheck: {
				pages: [
					{
						url: "{{base_url}}/api",
						name: "API",
						screenshot: false,
					},
				],
			},
		};
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });
		expect(result).toMatchObject({
			ok: false,
			error: expect.stringContaining("Missing healthcheck variable 'base_url'"),
		});
		expect(page.goto).not.toHaveBeenCalled();
	});
});

describe("handleHealthcheck — report formatting", () => {
	test("returns JUnit output with suite properties from --junit-property", async () => {
		const config = singlePageConfig();
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(
			config,
			Parser.parse(
				[
					"--reporter",
					"junit",
					"--junit-property",
					"environment=staging",
					"--junit-property",
					"browser=chrome",
				],
				{ options: healthcheckOptions },
			).options,
			{ page, ...deps },
		);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain(
				'<property name="environment" value="staging"/>',
			);
			expect(result.data).toContain(
				'<property name="browser" value="chrome"/>',
			);
		}
	});

	test("report includes tick mark for passing pages", async () => {
		const config = singlePageConfig();
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		if (result.ok) {
			// Unicode tick mark for passing pages
			expect(result.data).toContain("\u2713 Home");
		}
	});

	test("report includes cross mark for failing pages", async () => {
		const config = singlePageConfig({
			assertions: [{ textContains: "nonexistent" }],
		});
		const page = mockPage({ bodyText: "Hello" });
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(false);
		if (!result.ok) {
			// Unicode cross mark for failing pages
			expect(result.error).toContain("\u2717 Home");
		}
	});

	test("uses URL path as name when no name is configured", async () => {
		const config: CommandConfig = {
			environments: BASE_CONFIG.environments,
			healthcheck: {
				pages: [
					{
						url: "https://example.com/api/health",
						screenshot: false,
					},
				],
			},
		};
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		if (result.ok) {
			// When no name is provided, the path portion of the URL is used
			expect(result.data).toContain("/api/health");
		}
	});

	test("report counts multiple pages correctly", async () => {
		const config: CommandConfig = {
			environments: BASE_CONFIG.environments,
			healthcheck: {
				pages: [
					{ url: "https://example.com/a", name: "Page A", screenshot: false },
					{ url: "https://example.com/b", name: "Page B", screenshot: false },
					{ url: "https://example.com/c", name: "Page C", screenshot: false },
				],
			},
		};
		const page = mockPage();
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("3/3 pages passed");
		}
	});

	test("report shows partial pass count with mixed results", async () => {
		const config: CommandConfig = {
			environments: BASE_CONFIG.environments,
			healthcheck: {
				pages: [
					{ url: "https://example.com/ok", name: "OK Page", screenshot: false },
					{
						url: "https://example.com/fail",
						name: "Fail Page",
						screenshot: false,
						assertions: [{ textContains: "missing text" }],
					},
				],
			},
		};
		const page = mockPage({ bodyText: "Hello world" });
		const deps = makeDeps();

		const result = await handleHealthcheck(config, {}, { page, ...deps });

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("1/2 pages passed");
		}
	});
});

describe("handleHealthcheck — null deps", () => {
	test("works without deps (no console checking)", async () => {
		const config = singlePageConfig();
		const page = mockPage();

		const result = await handleHealthcheck(config, {}, { page });

		expect(result.ok).toBe(true);
		if (result.ok) {
			// No console section when deps is null (no buffer to check)
			expect(result.data).not.toContain("Console errors:");
		}
	});
});
