import { join } from "node:path";
import { t } from "@boathook/i18n";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import type { Page } from "playwright";
import { artifactDirectory } from "../artifacts/store.ts";
import type { PageEnvironment } from "../browser/environment.ts";
import {
	type CommandConfig,
	type EnvironmentConfig,
	TRUST_PROJECT_CONFIG_ENV,
	trustsConfiguredLogin,
} from "../config/schema.ts";
import type { Response } from "../ipc/protocol.ts";

const DEFAULT_USERNAME_FIELDS = ["Username", "Email"];
const DEFAULT_PASSWORD_FIELDS = ["Password"];
const DEFAULT_SUBMIT_BUTTONS = [
	/* i18n-technical: Machine-readable syntax or value */ "Sign in",
	/* i18n-technical: Machine-readable syntax or value */ "Log in",
];

export function configuredLoginError(): string | undefined {
	if (!trustsConfiguredLogin()) {
		return t("commands.login.loginCredentialsFromThisConfigAre", {
			TRUST_PROJECT_CONFIG_ENV,
		});
	}
}

export async function handleLogin(
	config: CommandConfig | null,
	page: Page,
	envName: string,
	saveImage: PageEnvironment["saveImage"],
): Promise<Response> {
	if (!config) {
		return {
			ok: false,
			error: t("commands.login.noSessionConfigurationLoadedStartSession"),
		};
	}

	const environments = config.environments ?? {};
	const envConfig = environments[envName];
	if (!Object.hasOwn(environments, envName) || !envConfig) {
		const keys = Object.keys(environments);
		const available = keys.length > 0 ? keys.join(", ") : "(none)";
		return {
			ok: false,
			error: t("commands.login.unknownEnvironmentAvailable", {
				envName,
				available,
			}),
		};
	}

	const error = configuredLoginError();
	if (error) return { ok: false, error };

	// Read credentials from environment variables
	const username = process.env[envConfig.userEnvVar];
	const password = process.env[envConfig.passEnvVar];

	if (!username || !password) {
		return {
			ok: false,
			error: t("commands.login.missingCredentialsSetAndEnvironmentVariables", {
				userEnvVar: envConfig.userEnvVar,
				passEnvVar: envConfig.passEnvVar,
			}),
		};
	}

	try {
		// Navigate to login page
		await page.goto(envConfig.loginUrl, {
			waitUntil: "domcontentloaded",
			timeout: 30_000,
		});

		// Fill username field
		const usernameNames = envConfig.usernameField
			? [envConfig.usernameField]
			: DEFAULT_USERNAME_FIELDS;
		await fillField(page, usernameNames, username);

		// Fill password field
		const passwordNames = envConfig.passwordField
			? [envConfig.passwordField]
			: DEFAULT_PASSWORD_FIELDS;
		await fillField(page, passwordNames, password);

		// Click submit button
		const submitNames = envConfig.submitButton
			? [envConfig.submitButton]
			: DEFAULT_SUBMIT_BUTTONS;
		await clickButton(page, submitNames);

		// Wait for success condition
		await waitForSuccess(page, envConfig);

		const currentUrl = page.url();
		return {
			ok: true,
			data: t("commands.login.loggedInCurrentPage", { envName, currentUrl }),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);

		// Auto-screenshot on failure
		let screenshotInfo = "";
		try {
			const screenshotPath = join(
				artifactDirectory("screenshots"),
				`login-failure-${Date.now()}.png`,
			);
			await saveImage({ path: screenshotPath, viewport: true });
			screenshotInfo = t("commands.login.screenshotSaved", { screenshotPath });
		} catch {
			// Ignore screenshot failure
		}

		return {
			ok: false,
			error: t("commands.login.loginFailed", { message, screenshotInfo }),
		};
	}
}

async function fillField(
	page: Page,
	names: string[],
	value: string,
): Promise<void> {
	for (const name of names) {
		try {
			const locator = page
				.getByLabel(name)
				.or(page.getByRole("textbox", { name }));
			await locator.fill(value, { timeout: 5_000 });
			return;
		} catch (error) {
			// An ambiguous match or failed action must never try another control.
			if (!(error instanceof Error && error.name === "TimeoutError"))
				throw error;
		}
	}
	throw new Error(
		t("commands.login.couldNotFindInputFieldMatching", {
			names: names.join(", "),
		}),
	);
}

async function clickButton(page: Page, names: string[]): Promise<void> {
	for (const name of names) {
		try {
			const locator = page.getByRole("button", { name });
			await locator.click({ timeout: 5_000 });
			return;
		} catch (error) {
			// An ambiguous match or failed action must never try another control.
			if (!(error instanceof Error && error.name === "TimeoutError"))
				throw error;
		}
	}
	throw new Error(
		t("commands.login.couldNotFindSubmitButtonMatching", {
			names: names.join(", "),
		}),
	);
}

async function waitForSuccess(
	page: Page,
	config: EnvironmentConfig,
): Promise<void> {
	const condition = config.successCondition;

	if ("urlContains" in condition) {
		await page.waitForURL(`**/*${condition.urlContains}*`, {
			timeout: 10_000,
		});
	} else if ("urlPattern" in condition) {
		await page.waitForURL(compileSafePattern(condition.urlPattern), {
			timeout: 10_000,
		});
	} else if ("elementVisible" in condition) {
		await page.waitForSelector(condition.elementVisible, {
			state: "visible",
			timeout: 10_000,
		});
	}
}
