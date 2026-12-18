import { copyFile, cp, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import { releaseVersion } from "../apps/cli/src/cli/release.ts";

export const npmPackages = ["plugin-sdk", "headers"] as const;
export type NpmReleasePackage = (typeof npmPackages)[number];

export const releaseManifests = [
	"apps/cli/package.json",
	...npmPackages.map((id) => `packages/${id}/package.json`),
];

export async function stagePluginSdk(repo: string, destination: string) {
	const sdk = join(repo, "packages/plugin-sdk");
	const i18n = join(repo, "packages/i18n");
	const [{ workspaces }, manifest, localization] = await Promise.all([
		Bun.file(join(repo, "package.json")).json(),
		Bun.file(join(sdk, "package.json")).json(),
		Bun.file(join(i18n, "package.json")).json(),
	]);
	const { "@boathook/i18n": _, ...sdkDependencies } = manifest.dependencies;
	manifest.dependencies = Object.fromEntries(
		Object.entries({ ...sdkDependencies, ...localization.dependencies }).map(
			([name, version]) => [
				name,
				version === "catalog:" ? workspaces.catalog[name] : version,
			],
		),
	);
	manifest.imports["#i18n"] = "./src/i18n/index.ts";
	await mkdir(destination, { recursive: true });
	await cp(join(sdk, "src"), join(destination, "src"), { recursive: true });
	await Promise.all([
		cp(join(i18n, "src"), join(destination, "src/i18n"), { recursive: true }),
		...["LICENSE", "README.md", "README.zh-CN.md"].map((file) =>
			copyFile(join(sdk, file), join(destination, file)),
		),
		Bun.write(
			join(destination, "package.json"),
			JSON.stringify(manifest, null, 2),
		),
	]);
}

export function npmArchiveName(id: NpmReleasePackage, version: string): string {
	return `boathook-${id}-${version}.tgz`;
}

export function checkNpmArchive(
	file: string,
	id: NpmReleasePackage,
	version: string,
): void {
	const result = Bun.spawnSync(["tar", "-xOzf", file, "package/package.json"]);
	if (result.exitCode !== 0)
		throw new Error(
			t("release.releasePackages.cannotReadPackageJsonIn", { file }),
		);
	const pkg = JSON.parse(result.stdout.toString());
	if (pkg.name !== `@boathook/${id}` || pkg.version !== version || pkg.private)
		throw new Error(
			t("release.releasePackages.mustContainPublicPackage", {
				file,
				id,
				version,
			}),
		);
}

export async function readReleaseVersion(repo: string): Promise<string> {
	const [cli, ...packages] = await Promise.all(
		releaseManifests.map((path) => Bun.file(join(repo, path)).json()),
	);
	if (typeof cli.version !== "string" || !releaseVersion.test(cli.version))
		throw new Error(t("release.releasePackages.cliVersionMustUseMajorMinor"));
	for (const pkg of packages) {
		if (pkg.version !== cli.version)
			throw new Error(
				t("release.releasePackages.versionMustMatchCli", {
					name: pkg.name,
					version: cli.version,
				}),
			);
	}
	return cli.version;
}
