import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";

// Like npm itself, apply project, user and scoped registry configuration before
// passing options to Arborist and the packer. Keep the documented Bun registry
// variable as an explicit registry override for existing plugin install calls.
async function npmOptions(): Promise<Record<string, unknown>> {
	const [{ default: Config }, { default: definitions }] = await Promise.all([
		import("@npmcli/config"),
		import("@npmcli/config/lib/definitions/index.js"),
	]);
	const cwd = process.cwd();
	const registry = process.env.BUN_CONFIG_REGISTRY;
	const config = new Config({
		...definitions,
		npmPath: import.meta.dir,
		cwd,
		env: { ...process.env },
		argv: [
			process.execPath,
			process.execPath,
			...(registry ? ["--registry", registry] : []),
		],
		execPath: process.execPath,
		platform: process.platform,
		warn: false,
	});
	await config.load();
	const cache = ensurePrivateDirectory(join(stateRoot(), "cache"));
	return {
		...config.flat,
		cache: join(cache, "npm"),
		audit: false,
		fund: false,
		ignoreScripts: true,
		global: false,
		packageLock: false,
		savePrefix: "",
	};
}

export async function packLocalPackage(source: string, destination: string) {
	const [{ default: pack }, options] = await Promise.all([
		import("libnpmpack"),
		npmOptions(),
	]);
	await Bun.write(
		destination,
		await pack(source, { ...options, dryRun: true }),
	);
}

export async function installPackage(directory: string, source: string) {
	const [{ default: Arborist }, options] = await Promise.all([
		import("@npmcli/arborist"),
		npmOptions(),
	]);
	const tree = await new Arborist({
		...options,
		path: await realpath(directory),
	}).reify({ add: [source], save: true, saveType: "prod" });
	return tree.children;
}
