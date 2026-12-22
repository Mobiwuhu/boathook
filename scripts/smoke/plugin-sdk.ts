import assert from "node:assert/strict";
import { basename, dirname } from "node:path";

// AOT fixtures load the SDK from disk, just like independently built plugins.
export async function buildFixtureSdk(destination: string, repository: string) {
	const sdk = Bun.resolveSync("@boathook/plugin-sdk", repository);
	const incur = Bun.resolveSync("incur", repository);
	const source = `${destination}.ts`;
	await Bun.write(
		source,
		`export * from ${JSON.stringify(sdk)}; export { z } from ${JSON.stringify(incur)};`,
	);
	const build = await Bun.build({
		entrypoints: [source],
		outdir: dirname(destination),
		naming: basename(destination),
		target: "bun",
	});
	assert(build.success, build.logs.join("\n"));
}
