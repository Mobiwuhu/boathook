import { lstat, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { BrowserContext } from "playwright";
import { copyLoginProfile } from "../browser/profile.ts";
import { readAuthState } from "../commands/auth-state.ts";
import { ensurePrivateDirectory, writeRecord } from "../storage/files.ts";

// Travels with the profile through verification, derivation and reseeding.
// External Chrome directories only contribute allowlisted login files.
const pendingAuthState = ".boathook-auth-state.json";

export async function importTemplateSource(from: string, profile: string) {
	function unreadable(): never {
		throw new CommandError(
			"PROFILE_UNREADABLE",
			t("browser.profile.unableReadSource"),
		);
	}
	const source = await realpath(from).catch(unreadable);
	const file = await lstat(source).catch(unreadable);
	if (file.isDirectory()) return copyLoginProfile(source, profile);
	if (!file.isFile()) unreadable();
	const state = await readAuthState(source);
	await writeRecord(
		join(ensurePrivateDirectory(profile), pendingAuthState),
		state,
	);
}

// Apply session cookies in the actual browser, before its first request. A
// temporary Chrome closed at save time would discard these cookies on exit.
export async function restoreTemplateAuthState(
	profile: string,
	context: Pick<BrowserContext, "setStorageState">,
) {
	const path = join(profile, pendingAuthState);
	const file = await lstat(path).catch((error) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (!file) return;
	function restoreFailed(): never {
		// Driver validation errors can include cookie values.
		throw new CommandError(
			"AUTH_STATE_RESTORE_FAILED",
			t("session.templateSource.authStateRestoreFailed"),
			1,
		);
	}
	if (!file.isFile()) restoreFailed();
	await context.setStorageState(path).catch(restoreFailed);
	// Until startup is committed a failed reseed must be retryable.
	return () => unlink(path);
}
