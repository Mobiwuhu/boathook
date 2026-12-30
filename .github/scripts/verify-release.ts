// Public readback is a separate job so retrying a delayed registry never republishes.
import assert from "node:assert/strict";
import { $ } from "bun";

async function download(url: string) {
	for (let attempt = 0; ; attempt++) {
		const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
		if (response.status === 200) return response;
		await response.body?.cancel();
		if (response.status !== 404 || attempt >= 6)
			throw new Error(`HTTP ${response.status} for ${url}`);
		// Newly published npm metadata can take a minute to reach the public registry.
		await Bun.sleep(10_000);
	}
}

async function digest(
	url: string,
	algorithm: "sha256" | "sha512",
	size?: number,
) {
	const response = await download(url);
	const hash = new Bun.CryptoHasher(algorithm);
	let bytes = 0;
	assert(response.body, url);
	for await (const chunk of response.body) {
		bytes += chunk.byteLength;
		hash.update(chunk);
	}
	assert(bytes > 0 && (size === undefined || size === bytes), url);
	return algorithm === "sha256" ? hash.digest("hex") : hash.digest("base64");
}

const [version, target] = Bun.argv.slice(2);
const repo = process.env.GITHUB_REPOSITORY;
assert(
	repo &&
		version &&
		/^\d+\.\d+\.\d+$/.test(version) &&
		target &&
		/^[a-f0-9]{40}$/.test(target),
);
const tag = `v${version}`;
const get = (path: string) =>
	$`gh api ${`repos/${repo}/${path}`}`.quiet().json();
const release = await get(`releases/tags/${tag}`);
assert.equal((await get(`commits/${tag}`)).sha, target);
assert(
	release.tag_name === tag &&
		release.published_at &&
		!release.draft &&
		!release.prerelease,
);
console.log(release.html_url, target);
type Asset = {
	name: string;
	size: number;
	state: string;
	digest: string;
	browser_download_url: string;
};
function asset(name: string) {
	const item: Asset | undefined = release.assets.find(
		(a: Asset) => a.name === name,
	);
	assert(item?.state === "uploaded" && item.size > 0, name);
	return item;
}
async function verifyArchive(platform: string) {
	const prefix = `boathook-${platform}`;
	const archive = asset(`${prefix}-${version}.tar.gz`);
	const checksum = asset(`${prefix}.sha256`);
	const text = await (await download(checksum.browser_download_url)).text();
	assert.equal(
		`sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`,
		checksum.digest,
	);
	const actual = await digest(
		archive.browser_download_url,
		"sha256",
		archive.size,
	);
	assert.equal(`sha256:${actual}`, archive.digest);
	assert.equal(text.trimEnd(), `${actual}  ${archive.name}`);
	console.log(archive.name, actual);
}
async function verifyPackage(name: string) {
	const registry = "https://registry.npmjs.org/";
	const pkg = await (
		await download(`${registry + encodeURIComponent(name)}/${version}`)
	).json();
	assert.equal(pkg.name, name);
	assert.equal(pkg.version, version);
	assert.equal(new URL(pkg.dist.tarball).origin, new URL(registry).origin);
	const actual = await digest(pkg.dist.tarball, "sha512");
	assert.equal(`sha512-${actual}`, pkg.dist.integrity);
	console.log(`${name}@${version}`, pkg.dist.integrity);
}
async function verifyFfmpegSource() {
	const source = asset(`ffmpeg-source-${version}.tar.gz`);
	const actual = await digest(
		source.browser_download_url,
		"sha256",
		source.size,
	);
	assert.equal(`sha256:${actual}`, source.digest);
	console.log(source.name, actual);
}
await Promise.all([
	...["darwin-arm64", "darwin-x64", "linux-x64"].map(verifyArchive),
	verifyFfmpegSource(),
	...["@boathook/headers", "@boathook/plugin-sdk"].map(verifyPackage),
]);
