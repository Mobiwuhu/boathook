import { chmod, copyFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { loadProductPlugin } from "@boathook/core";
import { t } from "@boathook/i18n";
import {
	type PluginManifest,
	pluginManifestFile,
} from "@boathook/plugin-sdk/manifest";
import {
	githubRepository,
	isReleasePlatform,
	type ReleasePlatform,
	releaseArchiveName,
	releaseDirectoryName,
	releasePlatform,
} from "../apps/cli/src/cli/release.ts";
import { assertPluginManifest } from "../packages/core/src/plugins/manifest.ts";
import { writeBundleLicenses } from "./release-licenses.ts";
import {
	npmArchiveName,
	npmPackages,
	readReleaseVersion,
	stagePluginSdk,
} from "./release-packages.ts";

const repo = join(import.meta.dir, "..");
const output = join(repo, "dist");
const version = await readReleaseVersion(repo);
const repository =
	process.env.BOATHOOK_RELEASE_REPO ?? process.env.GITHUB_REPOSITORY;
if (repository && !githubRepository.test(repository)) {
	throw new Error(t("release.buildRelease.pleaseSpecifyValidGithubOwnerRepo"));
}
const chromeVersion = "159.0.8154.112";
const chromeBuilds = {
	"linux-x64": {
		platform: "linux64",
		sha256: "6b10f4a9d82f26bff4c2ad4884f3ff955245de7cd8c9ec0745eee485fdd2f4eb",
	},
	"darwin-arm64": {
		platform: "mac-arm64",
		sha256: "5e17989f49537c43cc79c976d395f59fdae24d3e5c819922fd7ead662d9ad743",
	},
	"darwin-x64": {
		platform: "mac-x64",
		sha256: "01d22a50096e9d46979845ec0b71ae54c2bc13334a474575ef7c7bd3f6c3a2dd",
	},
} satisfies Record<ReleasePlatform, unknown>;
if (!isReleasePlatform(releasePlatform)) {
	throw new Error(
		t("release.buildRelease.thisPlatformDoesNotCurrentlySupport", {
			releasePlatform,
		}),
	);
}
const chromeBuild = chromeBuilds[releasePlatform];
const chromeDirectory = `chrome-${chromeBuild.platform}`;
const chrome = {
	version: chromeVersion,
	url: `https://storage.googleapis.com/chrome-for-testing-public/${chromeVersion}/${chromeBuild.platform}/${chromeDirectory}.zip`,
	sha256: chromeBuild.sha256,
	directory: chromeDirectory,
};
// Patchright 1.66.1 resolves FFmpeg through its Playwright browser registry.
const ffmpegRevision = "1013";
const ffmpeg = {
	version: "9.1",
	sha256: "",
	directory: `ffmpeg-${ffmpegRevision}`,
	executable: releasePlatform === "linux-x64" ? "ffmpeg-linux" : "ffmpeg-mac",
};
const executables = ["bin/boathook", "install.sh"];
const installerShell = "scripts/install-entry.sh";
// Only the extracted release needs the installation module. It shares the CLI's Bun runtime
// and dependencies, but is never copied into the installed release.
const installer = "install-state.mjs";
type PackagedPlugin = { id: string; version: string; file: string };

async function run(args: string[], cwd = repo): Promise<void> {
	const child = Bun.spawn(args, { cwd, stdout: "inherit", stderr: "inherit" });
	if ((await child.exited) !== 0)
		throw new Error(
			t("release.buildRelease.failedExecutePleaseCheckBuildOutput", {
				value: args[0],
			}),
		);
}

async function checksum(directory: string, file: string): Promise<string> {
	const digest = new Bun.CryptoHasher("sha256")
		.update(await Bun.file(join(directory, file)).arrayBuffer())
		.digest("hex");
	return `${digest}  ${file}`;
}

async function buildPlugin(
	source: string,
	packageName: string,
	scratch: string,
) {
	const metafile = join(scratch, "plugin-build.json");
	await run(
		[process.execPath, "run", "build", `--metafile=${metafile}`],
		source,
	);
	const entry = Bun.resolveSync(packageName, source);
	const { manifest } = await loadProductPlugin(entry);
	const licenses = join(dirname(entry), "licenses");
	await rm(licenses, { recursive: true, force: true });
	await writeBundleLicenses(licenses, { cwd: source, metafile });
	await copyFile(join(repo, "LICENSE"), join(licenses, "MIT.txt"));
	return manifest;
}

async function pack(source: string, file: string): Promise<void> {
	await run(
		[process.execPath, "pm", "pack", "--ignore-scripts", "--filename", file],
		source,
	);
}

async function packPlugin(
	source: string,
	file: string,
	plugin: PluginManifest,
): Promise<void> {
	await pack(source, file);
	const manifest = Bun.spawnSync([
		"tar",
		"-xOzf",
		file,
		`package/${pluginManifestFile}`,
	]);
	if (manifest.exitCode !== 0)
		throw new Error(
			t("release.buildRelease.mustContain", { file, pluginManifestFile }),
		);
	assertPluginManifest(JSON.parse(manifest.stdout.toString()), plugin, file);
}

async function packagePlugins(
	directory: string,
	scratch: string,
): Promise<PackagedPlugin[]> {
	const plugins: PackagedPlugin[] = [];
	const paths = await Array.fromAsync(
		new Bun.Glob("packages/*/package.json").scan(repo),
	);
	for (const manifest of paths.sort()) {
		const { name: packageName, keywords } = await Bun.file(
			join(repo, manifest),
		).json();
		if (!keywords?.includes("boathook-plugin")) continue;
		const source = join(repo, dirname(manifest));
		const plugin = await buildPlugin(source, packageName, scratch);
		const { id, version } = plugin;
		const file = `plugins/${id}-${encodeURIComponent(version)}.tgz`;
		await mkdir(join(directory, "plugins"), { recursive: true });
		await packPlugin(source, join(directory, file), plugin);
		plugins.push({ id, version, file });
	}
	return plugins;
}

async function packageNpmReleases(scratch: string): Promise<void> {
	const directory = join(output, "npm");
	await mkdir(directory, { recursive: true });
	for (const id of npmPackages) {
		const source = join(repo, "packages", id);
		const file = join(directory, npmArchiveName(id, version));
		if (id === "headers") {
			const plugin = await buildPlugin(source, "@boathook/headers", scratch);
			if (plugin.id !== id || plugin.version !== version)
				throw new Error(
					t("release.buildRelease.headersPluginMustReportVersion", { version }),
				);
			await packPlugin(source, file, plugin);
		} else {
			const staged = join(scratch, id);
			await stagePluginSdk(repo, staged);
			await pack(staged, file);
		}
	}
}

async function writeArchive(
	scratch: string,
	directory: string,
	coreFiles: string[],
	plugins: PackagedPlugin[],
): Promise<void> {
	const files = [
		...coreFiles,
		installer,
		"core-checksums.txt",
		...plugins.map(({ file }) => file),
	];
	await Bun.write(
		join(directory, "manifest.json"),
		JSON.stringify(
			{
				version,
				platform: releasePlatform,
				repository,
				bun: Bun.version,
				chrome,
				ffmpeg,
				files,
				plugins,
			},
			null,
			2,
		),
	);
	const checksums = await Promise.all(
		[...files, "manifest.json"].map((file) => checksum(directory, file)),
	);
	await Bun.write(
		join(directory, "checksums.txt"),
		[...checksums, ""].join("\n"),
	);
	const archive = join(output, releaseArchiveName(version, plugins.length > 0));
	await run(["tar", "-czf", archive, "-C", scratch, releaseDirectoryName]);
	console.log(archive);
}

const bunVersion = (await Bun.file(join(repo, ".bun-version")).text()).trim();
if (Bun.version !== bunVersion)
	throw new Error(
		t("release.buildRelease.pleaseUseBunBuildReleasePackage", { bunVersion }),
	);
const flags = process.argv.slice(2);
if (
	flags.some((flag) => flag !== "--with-plugins" && flag !== "--npm-packages")
)
	throw new Error(t("release.buildRelease.usageBunRunReleasePluginsNpm"));

await mkdir(output, { recursive: true });
const scratch = await mkdtemp(join(output, ".release-"));
try {
	const ffmpegBuild = join(scratch, "ffmpeg-build");
	await run(["bash", join(repo, "scripts/build-ffmpeg.sh"), ffmpegBuild]);
	const metafile = join(scratch, "cli-build.json");
	await run([process.execPath, "run", "build", `--metafile=${metafile}`]);
	const binary = join(output, "boathook");
	if (process.platform === "darwin")
		await run(["codesign", "-s", "-", "-f", binary]);
	const directory = join(scratch, releaseDirectoryName);
	const bundledInstaller = await Bun.build({
		entrypoints: [join(repo, "scripts/installer/index.ts")],
		target: "bun",
		minify: true,
	});
	if (
		!bundledInstaller.success ||
		bundledInstaller.outputs.length !== 1 ||
		!bundledInstaller.outputs[0]
	)
		throw new AggregateError(
			bundledInstaller.logs,
			t("cli.build.cliBuildFailed"),
		);
	await Bun.write(join(directory, installer), bundledInstaller.outputs[0]);
	const licenses = join(directory, "licenses");
	await mkdir(join(directory, "bin"), { recursive: true });
	await mkdir(join(directory, "scripts"));
	const ffmpegPath = join("browsers", ffmpeg.directory, ffmpeg.executable);
	await mkdir(dirname(join(directory, ffmpegPath)), { recursive: true });
	await copyFile(join(ffmpegBuild, "ffmpeg"), join(directory, ffmpegPath));
	await chmod(join(directory, ffmpegPath), 0o755);
	await symlink(join("..", ffmpegPath), join(directory, "bin/ffmpeg"));
	ffmpeg.sha256 = new Bun.CryptoHasher("sha256")
		.update(await Bun.file(join(directory, ffmpegPath)).arrayBuffer())
		.digest("hex");
	const ffmpegLicenses = ["COPYING.GPLv2", "COPYING.x264", "LICENSE.libvpx"];
	await mkdir(join(licenses, "ffmpeg"), { recursive: true });
	await Promise.all(
		ffmpegLicenses.map((file) =>
			copyFile(
				join(ffmpegBuild, "sources", file),
				join(licenses, "ffmpeg", file),
			),
		),
	);
	const sourceArchive = `ffmpeg-source-${version}.tar.gz`;
	await run([
		"tar",
		"-czf",
		join(output, sourceArchive),
		"-C",
		ffmpegBuild,
		"sources",
	]);
	const sourceRepo = repository ?? "Mobiwuhu/boathook";
	await Bun.write(
		join(licenses, "ffmpeg", "SOURCE.txt"),
		`https://github.com/${sourceRepo}/releases/download/v${version}/${sourceArchive}\n`,
	);
	const licenseFiles = await writeBundleLicenses(licenses, {
		cwd: join(repo, "apps/cli"),
		metafile,
	});
	await Promise.all([
		copyFile(binary, join(directory, "bin/boathook")),
		copyFile(join(repo, "install.sh"), join(directory, "install.sh")),
		copyFile(join(repo, installerShell), join(directory, installerShell)),
		copyFile(join(repo, "LICENSE"), join(licenses, "MIT.txt")),
	]);
	const license = await fetch(
		`https://raw.githubusercontent.com/oven-sh/bun/bun-v${Bun.version}/LICENSE.md`,
		{ signal: AbortSignal.timeout(10_000) },
	);
	if (!license.ok)
		throw new Error(
			t("release.buildRelease.failedDownloadLicenseThisVersionBun"),
		);
	await Bun.write(join(licenses, "Bun.txt"), license);
	for (const file of executables) await chmod(join(directory, file), 0o755);
	const coreFiles = [
		...executables,
		"bin/ffmpeg",
		ffmpegPath,
		installerShell,
		...[...ffmpegLicenses, "SOURCE.txt"].map((file) =>
			join("licenses", "ffmpeg", file),
		),
		...["MIT.txt", "Bun.txt", ...licenseFiles].map((path) =>
			join("licenses", path),
		),
	];
	const checksums = await Promise.all(
		coreFiles.map((file) => checksum(directory, file)),
	);
	await Bun.write(
		join(directory, "core-checksums.txt"),
		[...checksums, ""].join("\n"),
	);
	await writeArchive(scratch, directory, coreFiles, []);
	if (flags.includes("--npm-packages")) await packageNpmReleases(scratch);
	if (flags.includes("--with-plugins")) {
		await writeArchive(
			scratch,
			directory,
			coreFiles,
			await packagePlugins(directory, scratch),
		);
	}
} finally {
	await rm(scratch, { recursive: true, force: true });
}
