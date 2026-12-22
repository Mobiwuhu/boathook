import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type Config from "@npmcli/config";
import parsePackageArg from "npm-package-arg";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";

type Registry =
	| string
	| { url: string; token?: string; username?: string; password?: string };

function credential(value?: string) {
	return value?.startsWith("$") ? process.env[value.slice(1)] : value;
}

function setRegistry(config: Config, key: string, registry: Registry) {
	const entry = typeof registry === "string" ? { url: registry } : registry;
	if (!entry.url) return;
	config.set(key, entry.url, "user");
	const token = credential(entry.token);
	const username = credential(entry.username);
	const password = credential(entry.password);
	if (token || (username && password)) {
		config.setCredentialsByURI(registryDirectory(entry.url), {
			token,
			username,
			password,
		});
	}
}

// npm derives the credential scope from the containing directory of a URL.
function registryDirectory(url: string) {
	return url.endsWith("/") ? url : `${url}/`;
}

async function configureRegistries(config: Config, source: string) {
	const file = Bun.file(
		join(process.env.XDG_CONFIG_HOME || homedir(), ".bunfig.toml"),
	);
	if (await file.exists()) {
		const { install } = Bun.TOML.parse(await file.text()) as {
			install?: { registry?: Registry; scopes?: Record<string, Registry> };
		};
		if (install?.registry) setRegistry(config, "registry", install.registry);
		for (const [scope, entry] of Object.entries(install?.scopes ?? {})) {
			setRegistry(config, `@${scope.replace(/^@/, "")}:registry`, entry);
		}
	}
	const { BUN_CONFIG_REGISTRY: registry, BUN_CONFIG_TOKEN: token } =
		process.env;
	if (registry) {
		// Keep user scopes, but do not let the caller's project redirect the requested package.
		config.set("registry", registry, "cli");
		const { scope } = parsePackageArg(source);
		if (scope) config.delete(`${scope}:registry`, "project");
	}
	if (token) {
		// Never attach an environment token to a registry selected by a project.
		const url =
			registry ||
			config.get("registry", "env") ||
			config.get("registry", "user");
		if (url) config.setCredentialsByURI(registryDirectory(url), { token });
	}
}

async function npmOptions(source?: string): Promise<Record<string, unknown>> {
	const [{ default: Config }, { default: definitions }] = await Promise.all([
		import("@npmcli/config"),
		import("@npmcli/config/lib/definitions/index.js"),
	]);
	const config = new Config({
		...definitions,
		npmPath: import.meta.dir,
		cwd: process.cwd(),
		env: { ...process.env },
		argv: [process.execPath, process.execPath],
		execPath: process.execPath,
		platform: process.platform,
		warn: false,
	});
	await config.load();
	if (source) await configureRegistries(config, source);
	const cache = ensurePrivateDirectory(join(stateRoot(), "cache"));
	return {
		...config.flat,
		cache: join(cache, "npm"),
		audit: false,
		fund: false,
		ignoreScripts: true,
		global: false,
		packageLock: false,
		packageLockOnly: false,
		dryRun: false,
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
		npmOptions(source),
	]);
	const tree = await new Arborist({
		...options,
		path: await realpath(directory),
	}).reify({ add: [source], save: true, saveType: "prod" });
	return tree.children;
}
