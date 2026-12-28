export const releasePlatforms = [
	"linux-x64",
	"darwin-arm64",
	"darwin-x64",
] as const;
export type ReleasePlatform = (typeof releasePlatforms)[number];
export const releasePlatform = `${process.platform}-${process.arch}`;
export function isReleasePlatform(
	platform: string,
): platform is ReleasePlatform {
	return releasePlatforms.some((target) => target === platform);
}

export const releaseDirectoryName = `boathook-${releasePlatform}`;
export const releaseVersion =
	/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
export const githubRepository = /^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i;

export function releaseArchiveName(
	version: string,
	withPlugins = false,
): string {
	const suffix = withPlugins ? "-with-plugins" : "";
	return `${releaseDirectoryName}-${version}${suffix}.tar.gz`;
}
