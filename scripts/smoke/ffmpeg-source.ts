import assert from "node:assert/strict";
import { join } from "node:path";

const [archive] = Bun.argv.slice(2);
assert(archive, "Usage: bun scripts/smoke/ffmpeg-source.ts SOURCE.tar.gz");
const script = await Bun.file(
	join(import.meta.dir, "../build-ffmpeg.sh"),
).text();
const sources = Array.from(
	script.matchAll(/^download (\S+) \S+ ([a-f0-9]{64})$/gm),
	(match) => ({ name: match[1] as string, digest: match[2] as string }),
);
assert.equal(sources.length, 3);
const licenses = ["COPYING.GPLv2", "COPYING.x264", "LICENSE.libvpx"];
const expected = [
	...sources.map((source) => source.name),
	"build-ffmpeg.sh",
	...licenses,
];
function tar(...args: string[]) {
	const result = Bun.spawnSync(["tar", ...args]);
	assert.equal(result.exitCode, 0, result.stderr.toString());
	return result.stdout;
}
const entries = tar("-tzf", archive)
	.toString()
	.trim()
	.split("\n")
	.filter((entry) => entry !== "sources/")
	.sort();
assert.deepEqual(entries, expected.map((file) => `sources/${file}`).sort());
assert.equal(
	tar("-xOzf", archive, "sources/build-ffmpeg.sh").toString(),
	script,
);
for (const { name, digest } of sources) {
	const contents = tar("-xOzf", archive, `sources/${name}`);
	assert.equal(
		new Bun.CryptoHasher("sha256").update(contents).digest("hex"),
		digest,
		name,
	);
}
for (const name of licenses)
	assert(tar("-xOzf", archive, `sources/${name}`).length > 0, name);
console.log(
	"PASS: FFmpeg source archive contains the pinned sources, build script and licenses",
);
