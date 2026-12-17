import { cp, lstat, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { readJson, writeRecord } from "../storage/files.ts";

const defaultProfile = "Default";
const localStateFile =
	/* i18n-technical: Chrome profile file name */ "Local State";
const excluded = new Set([
	"Cache",
	/* i18n-technical: Chrome profile file name */ "Code Cache",
	"GPUCache",
	"DevToolsActivePort",
]);

// Import the same login entries as pw-pool (44e1811, lib/profile.js).
const loginFiles = [
	"Preferences",
	"Cookies",
	"Cookies-journal",
	"Network/Cookies",
	"Network/Cookies-journal",
	"Network/TransportSecurity",
	/* i18n-technical: Chrome profile file name */ "Network/Trust Tokens",
	/* i18n-technical: Chrome profile file name */ "Login Data",
	/* i18n-technical: Chrome profile file name */ "Login Data-journal",
	/* i18n-technical: Chrome profile file name */ "Login Data For Account",
	/* i18n-technical: Chrome profile file name */ "Login Data For Account-journal",
	/* i18n-technical: Chrome profile file name */ "Web Data",
	/* i18n-technical: Chrome profile file name */ "Web Data-journal",
	/* i18n-technical: Chrome profile file name */ "Local Storage",
	"IndexedDB",
	"Storage",
	/* i18n-technical: Chrome profile file name */ "Extension Cookies",
];
const loginPaths = [
	localStateFile,
	...loginFiles.map((file) => join(defaultProfile, file)),
];

const chromeLocalStateSchema = z.looseObject({
	profile: z
		.looseObject({ info_cache: z.record(z.string(), z.unknown()).optional() })
		.optional(),
});

function isLoginPath(path: string): boolean {
	return (
		path === "" ||
		loginPaths.some(
			(entry) =>
				path === entry ||
				path.startsWith(entry + sep) ||
				entry.startsWith(path + sep),
		)
	);
}

export async function copyProfile(
	source: string,
	target: string,
	include?: (relativePath: string) => boolean,
): Promise<void> {
	const temporary = await mkdtemp(join(dirname(target), ".profile-"));
	try {
		await cp(source, temporary, {
			recursive: true,
			filter: async (path) => {
				if (include && !include(relative(source, path))) return false;
				const name = basename(path);
				if (excluded.has(name) || name.startsWith("Singleton")) return false;
				const file = await lstat(path);
				return file.isDirectory() || file.isFile();
			},
		});
		await rename(temporary, target);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}

export async function copyLoginProfile(
	directory: string,
	target: string,
): Promise<void> {
	const source = await realpath(directory).catch(() => {
		throw new CommandError(
			"PROFILE_UNREADABLE",
			t("browser.profile.unableReadDirectorySpecifiedByFrom"),
		);
	});
	const profile = await lstat(join(source, defaultProfile)).catch((error) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
		throw new CommandError(
			"PROFILE_UNREADABLE",
			t("browser.profile.unableReadPleaseCheckDirectoryPermissions", {
				defaultProfile,
			}),
		);
	});
	if (!profile?.isDirectory()) {
		throw new CommandError(
			"INVALID_PROFILE",
			t("browser.profile.pleasePointFromChromeUserData", { defaultProfile }),
		);
	}
	await copyProfile(source, target, isLoginPath);

	const statePath = join(target, localStateFile);
	const localState = await readJson(statePath, chromeLocalStateSchema).catch(
		() => {
			throw new CommandError(
				"INVALID_PROFILE",
				t("browser.profile.failedReadChromeSPleaseCheck", { localStateFile }),
			);
		},
	);
	if (!localState) return;
	// Chrome may have last opened a profile outside the login file selection.
	const info = localState.profile?.info_cache?.[defaultProfile];
	await writeRecord(statePath, {
		...localState,
		profile: {
			...localState.profile,
			last_used: defaultProfile,
			last_active_profiles: [defaultProfile],
			profiles_order: [defaultProfile],
			info_cache: info === undefined ? {} : { [defaultProfile]: info },
		},
	});
}
