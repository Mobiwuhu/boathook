import { mkdtemp, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError, PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
import parsePackageArg from "npm-package-arg";
import { bunCliEnv } from "../runtime/executables.ts";
import { ensurePrivateDirectory, writeRecord } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import {
	installedPackageName,
	pluginDirectory,
	readPackagedPluginManifest,
	withPluginCatalogLock,
	writeInstalledPlugin,
} from "./catalog.ts";
import { pluginManifestFile } from "./manifest.ts";
import { collectUnusedPluginPackages } from "./retention.ts";

function isRegistryPackage(source: string): boolean {
	if (source.startsWith("-")) return false;
	try {
		const { type } = parsePackageArg(source);
		return type === "tag" || type === "version" || type === "range";
	} catch {
		return false;
	}
}

function runBun(args: string[], cwd: string): Promise<number> {
	return Bun.spawn([process.execPath, ...args], {
		cwd,
		env: bunCliEnv(),
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	}).exited;
}

export async function installPlugin(source: string) {
	let packDirectory = false;
	const local =
		isAbsolute(source) || source.startsWith("./") || source.startsWith("../");
	if (local) {
		source = resolve(source);
		const directory = await stat(source).catch(() => null);
		packDirectory = directory?.isDirectory() ?? false;
		if (!packDirectory && !(directory?.isFile() && source.endsWith(".tgz")))
			throw new CommandError(
				"INVALID_PLUGIN_SOURCE",
				t("plugins.install.pleaseSpecifyPluginDirectoryOrTgz"),
			);
	} else if (!isRegistryPackage(source)) {
		throw new CommandError(
			"INVALID_PLUGIN_SOURCE",
			t("plugins.install.pleaseProvideLocalPluginPackageOr"),
		);
	}
	ensurePrivateDirectory(stateRoot());
	const root = ensurePrivateDirectory(pluginDirectory());
	const packages = ensurePrivateDirectory(join(root, "packages"));
	const stage = await mkdtemp(join(packages, ".stage-"));
	try {
		const manifest = join(stage, "package.json");
		await writeRecord(manifest, { private: true });
		let input = source;
		if (packDirectory) {
			const filename = "plugin.tgz";
			const packed = await runBun(
				["pm", "pack", "--ignore-scripts", "--filename", join(stage, filename)],
				source,
			);
			if (packed !== 0)
				throw new CommandError(
					"PLUGIN_PACK_FAILED",
					t("plugins.install.bunFailedBundleLocalPluginPlease"),
					1,
				);
			input = `./${filename}`;
		}
		if (
			(await runBun(
				["add", "--ignore-scripts", "--exact", "--save-text-lockfile", input],
				stage,
			)) !== 0
		)
			throw new CommandError(
				"PLUGIN_INSTALL_FAILED",
				t("plugins.install.bunFailedInstallPluginPleaseCheck"),
				1,
			);
		const packageName = await installedPackageName(stage);
		if (!packageName)
			throw new CommandError(
				"PLUGIN_INSTALL_FAILED",
				t("plugins.install.noInstalledPackageFoundPleaseCheck"),
				1,
			);
		const installedManifest = await readPackagedPluginManifest(
			stage,
			packageName,
		).catch(() => null);
		if (!installedManifest)
			throw new CommandError(
				"INVALID_PLUGIN_MANIFEST",
				t("plugins.install.pluginPackageMustContainValid", {
					packageName,
					pluginManifestFile,
				}),
			);
		if (installedManifest.apiVersion !== PLUGIN_API_VERSION)
			throw new CommandError(
				"PLUGIN_API_UNSUPPORTED",
				t("plugins.install.pluginPackageRequiresApiVersion", {
					packageName,
					PLUGIN_API_VERSION,
				}),
			);
		const { commands, ...identity } = installedManifest;
		const receipt = await withPluginCatalogLock(async () => {
			const directory = await mkdtemp(join(packages, "pkg-"));
			try {
				await rename(stage, directory);
				const entry = Bun.resolveSync(packageName, directory);
				await writeInstalledPlugin({ ...identity, source, entry, commands });
				return { ...identity, source, entry };
			} catch (error) {
				await rm(directory, { recursive: true, force: true });
				throw error;
			}
		});
		await collectUnusedPluginPackages();
		return receipt;
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}
