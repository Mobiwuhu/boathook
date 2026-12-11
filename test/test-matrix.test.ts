import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import { handleTestMatrix } from "../packages/core/src/commands/test-matrix.ts";
import {
	type CommandConfig,
	TRUST_PROJECT_CONFIG_ENV,
} from "../packages/core/src/config/schema.ts";
import { createSessionCommands } from "../packages/core/src/daemon/commands.ts";
import { CustomReporterRegistry } from "../packages/core/src/flows/custom-reporter.ts";

const TEST_USER_ENV = "BOATHOOK_TEST_MATRIX_USER";
const TEST_PASS_ENV = "BOATHOOK_TEST_MATRIX_PASS";

const BASE_CONFIG: CommandConfig = {
	environments: {
		admin: {
			loginUrl: "https://example.com/login",
			userEnvVar: TEST_USER_ENV,
			passEnvVar: TEST_PASS_ENV,
			successCondition: { urlContains: "/dashboard" },
		},
		viewer: {
			loginUrl: "https://example.com/login",
			userEnvVar: TEST_USER_ENV,
			passEnvVar: TEST_PASS_ENV,
			successCondition: { urlContains: "/dashboard" },
		},
	},
};

function createMockRolePage() {
	return {
		goto: mock(async () => null),
		getByRole: mock(() => ({
			fill: mock(async () => {}),
			click: mock(async () => {}),
			first: () => ({
				isVisible: mock(async () => true),
				innerText: mock(async () => ""),
			}),
			count: mock(async () => 1),
		})),
		getByLabel: mock(() => ({ or: (locator: unknown) => locator })),
		waitForURL: mock(async () => null),
		url: mock(() => "https://example.com/dashboard"),
		on: mock(() => {}),
		once: mock(() => {}),
		isClosed: () => false,
		title: mock(async () => "Dashboard"),
		evaluate: mock(async () => null),
		innerText: mock(async () => ""),
		locator: mock(() => ({
			first: () => ({
				isVisible: mock(async () => true),
				innerText: mock(async () => ""),
			}),
			count: mock(async () => 1),
			innerText: mock(async () => ""),
		})),
	} as any;
}

function createDefaultContext() {
	const browser = {
		newContext: mock(async () => {
			const page = createMockRolePage();
			return {
				newPage: mock(async () => page),
				pages: () => [page],
				on: mock(() => {}),
				close: mock(async () => {}),
			};
		}),
	};

	return {
		browser: () => browser,
	} as any;
}

let projectDir: string;
async function createRuntime(context: BrowserContext, page: Page) {
	const commands = createSessionCommands(
		{ sessionName: "qa", context, page, config: BASE_CONFIG },
		undefined,
		() => {},
	);
	await commands.restore();
	return commands.flowRuntime({ cmd: "test-matrix", args: [] });
}

describe("handleTestMatrix reporter support", () => {
	const trust = process.env[TRUST_PROJECT_CONFIG_ENV];
	beforeEach(async () => {
		projectDir = await mkdtemp(join(tmpdir(), "boathook-matrix-"));
		await Bun.write(
			join(projectDir, "flows", "smoke.json"),
			JSON.stringify({
				steps: [{ cmd: "goto", args: ["https://example.com/app"] }],
			}),
		);
		process.env[TRUST_PROJECT_CONFIG_ENV] = "1";
	});
	afterEach(async () => {
		await rm(projectDir, { recursive: true, force: true });
		if (trust === undefined) delete process.env[TRUST_PROJECT_CONFIG_ENV];
		else process.env[TRUST_PROJECT_CONFIG_ENV] = trust;
	});
	test("rejects invalid reporter names", async () => {
		const result = await handleTestMatrix(
			{ ...BASE_CONFIG, projectDir },

			["--roles", "admin,viewer", "--flow", "smoke", "--reporter", "csv"],

			createDefaultContext(),
			{ createRuntime },
		);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Invalid reporter 'csv'");
			expect(result.error).toContain("tap");
			expect(result.error).toContain("allure");
			expect(result.error).toContain("html");
		}
	});

	test("returns TAP output with --reporter tap", async () => {
		const previousUser = process.env[TEST_USER_ENV];
		const previousPass = process.env[TEST_PASS_ENV];
		process.env[TEST_USER_ENV] = "user";
		process.env[TEST_PASS_ENV] = "pass";

		try {
			const result = await handleTestMatrix(
				{ ...BASE_CONFIG, projectDir },

				["--roles", "admin,viewer", "--flow", "smoke", "--reporter", "tap"],

				createDefaultContext(),
				{ createRuntime },
			);

			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.data).toContain("TAP version 13");
				expect(result.data).toContain("1..2");
				expect(result.data).toContain("[admin] goto");
				expect(result.data).toContain("[viewer] goto");
			}
		} finally {
			if (previousUser === undefined) {
				delete process.env[TEST_USER_ENV];
			} else {
				process.env[TEST_USER_ENV] = previousUser;
			}

			if (previousPass === undefined) {
				delete process.env[TEST_PASS_ENV];
			} else {
				process.env[TEST_PASS_ENV] = previousPass;
			}
		}
	});

	test("returns JUnit output with suite properties from --junit-property", async () => {
		const previousUser = process.env[TEST_USER_ENV];
		const previousPass = process.env[TEST_PASS_ENV];
		process.env[TEST_USER_ENV] = "user";
		process.env[TEST_PASS_ENV] = "pass";

		try {
			const result = await handleTestMatrix(
				{ ...BASE_CONFIG, projectDir },

				[
					"--roles",
					"admin,viewer",
					"--flow",
					"smoke",
					"--reporter",
					"junit",
					"--junit-property",
					"environment=ci",
					"--junit-property",
					"browser=chrome",
				],

				createDefaultContext(),
				{ createRuntime },
			);

			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.data).toContain(
					'<property name="environment" value="ci"/>',
				);
				expect(result.data).toContain(
					'<property name="browser" value="chrome"/>',
				);
			}
		} finally {
			if (previousUser === undefined) {
				delete process.env[TEST_USER_ENV];
			} else {
				process.env[TEST_USER_ENV] = previousUser;
			}

			if (previousPass === undefined) {
				delete process.env[TEST_PASS_ENV];
			} else {
				process.env[TEST_PASS_ENV] = previousPass;
			}
		}
	});

	test("returns plugin reporter output with a registered custom reporter", async () => {
		const previousUser = process.env[TEST_USER_ENV];
		const previousPass = process.env[TEST_PASS_ENV];
		process.env[TEST_USER_ENV] = "user";
		process.env[TEST_PASS_ENV] = "pass";
		const reporters = new CustomReporterRegistry();
		reporters.register({
			name: "teamcity",
			render: ({ flowName, results }) =>
				`teamcity:${flowName}:${results.length}`,
		});

		try {
			const result = await handleTestMatrix(
				{ ...BASE_CONFIG, projectDir },

				[
					"--roles",
					"admin,viewer",
					"--flow",
					"smoke",
					"--reporter",
					"teamcity",
				],

				createDefaultContext(),
				{ createRuntime, customReporters: reporters },
			);

			expect(result).toEqual({
				ok: true,
				data: "teamcity:test-matrix-smoke:2",
			});
		} finally {
			if (previousUser === undefined) {
				delete process.env[TEST_USER_ENV];
			} else {
				process.env[TEST_USER_ENV] = previousUser;
			}

			if (previousPass === undefined) {
				delete process.env[TEST_PASS_ENV];
			} else {
				process.env[TEST_PASS_ENV] = previousPass;
			}
		}
	});
});
