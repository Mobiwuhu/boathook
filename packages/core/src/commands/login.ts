import { join } from "node:path";
import { t } from "@boathook/i18n";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import type { Locator, Page } from "playwright";
import { artifactDirectory } from "../artifacts/store.ts";
import { driverOptions, optionalDriverWait } from "../browser/driver.ts";
import type { PageEnvironment } from "../browser/environment.ts";
import {
	type CommandConfig,
	type EnvironmentConfig,
	TRUST_PROJECT_CONFIG_ENV,
	trustsConfiguredLogin,
} from "../config/schema.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

const PREFERRED_CONTROL_MS = 5_000;
const DEFAULT_USERNAME_FIELDS = ["Username", "Email"] as const;
const DEFAULT_PASSWORD_FIELDS = ["Password"] as const;
const DEFAULT_SUBMIT_BUTTONS = [
	/* i18n-technical: Machine-readable syntax or value */ "Sign in",
	/* i18n-technical: Machine-readable syntax or value */ "Log in",
] as const;

export async function handleLogin(
	config: CommandConfig | null,
	page: Page,
	envName: string,
	saveImage: PageEnvironment["saveImage"],
	json = false,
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

	if (!trustsConfiguredLogin()) {
		return {
			ok: false,
			error: t("commands.login.loginCredentialsFromThisConfigAre", {
				TRUST_PROJECT_CONFIG_ENV,
			}),
		};
	}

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
			...driverOptions(),
		});

		await fillField(
			page,
			envConfig.usernameField,
			DEFAULT_USERNAME_FIELDS,
			username,
		);
		await fillField(
			page,
			envConfig.passwordField,
			DEFAULT_PASSWORD_FIELDS,
			password,
		);
		const button = await loginControl(
			envConfig.submitButton,
			DEFAULT_SUBMIT_BUTTONS,
			(name) => page.getByRole("button", { name }),
		);
		await button.click(driverOptions());

		// Wait for success condition
		await waitForSuccess(page, envConfig);

		const currentUrl = page.url();
		if (json) return jsonResponse({ environment: envName, url: currentUrl });
		return {
			ok: true,
			data: t("commands.login.loggedInCurrentPage", { envName, currentUrl }),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);

		// Auto-screenshot on failure
		let screenshotInfo = "";
		let attachments: Response["attachments"];
		try {
			const screenshotPath = join(
				artifactDirectory("screenshots"),
				`login-failure-${Date.now()}.png`,
			);
			await saveImage({ path: screenshotPath, viewport: true });
			screenshotInfo = t("commands.login.screenshotSaved", { screenshotPath });
			if (json)
				attachments = [
					{
						name: t("commands.login.failureScreenshot"),
						path: screenshotPath,
						contentType: "image/png",
					},
				];
		} catch {
			// Ignore screenshot failure
		}

		return {
			ok: false,
			error: t("commands.login.loginFailed", { message, screenshotInfo }),
			...(attachments && { attachments }),
		};
	}
}

// Only probe alternatives before dispatch. A timed-out fill or submit may have taken effect.
type ControlNames = readonly [string, ...string[]];
async function loginControl(
	configured: string | undefined,
	[first, ...others]: ControlNames,
	locate: (name: string) => Locator,
) {
	if (configured) return locate(configured);
	let control = locate(first);
	for (const name of others) {
		if (
			await optionalDriverWait(PREFERRED_CONTROL_MS, (options) =>
				control.waitFor({ state: "visible", ...options }),
			)
		)
			break;
		control = locate(name);
	}
	return control;
}

async function fillField(
	page: Page,
	configured: string | undefined,
	names: ControlNames,
	value: string,
) {
	const field = await loginControl(configured, names, (name) =>
		page.getByLabel(name).or(page.getByRole("textbox", { name })),
	);
	const options = driverOptions();
	try {
		await field.fill(value, options);
	} catch {
		// A driver error may contain the supplied username or password.
		options.signal?.throwIfAborted();
		throw new Error(
			t("commands.login.couldNotFillField", {
				names: configured || names.join(", "),
			}),
		);
	}
}

async function waitForSuccess(
	page: Page,
	config: EnvironmentConfig,
): Promise<void> {
	const condition = config.successCondition;

	if ("urlContains" in condition) {
		await page.waitForURL(`**/*${condition.urlContains}*`, driverOptions());
	} else if ("urlPattern" in condition) {
		await page.waitForURL(
			compileSafePattern(condition.urlPattern),
			driverOptions(),
		);
	} else if ("elementVisible" in condition) {
		await page.waitForSelector(condition.elementVisible, {
			state: "visible",
			...driverOptions(),
		});
	}
}
