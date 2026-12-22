declare module "@npmcli/arborist" {
	type InstalledNode = {
		name: string;
		version: string;
		resolved: string | null;
		integrity: string | null;
	};
	export default class Arborist {
		constructor(options: Record<string, unknown>);
		reify(options: {
			add: string[];
			save: boolean;
			saveType: "prod";
		}): Promise<{
			children: Map<string, InstalledNode>;
		}>;
	}
}

declare module "@npmcli/config" {
	export default class Config {
		constructor(options: Record<string, unknown>);
		load(): Promise<void>;
		get(key: string, where: string): string | undefined;
		set(key: string, value: string, where: string): void;
		delete(key: string, where: string): void;
		setCredentialsByURI(
			uri: string,
			credentials: {
				token?: string;
				username?: string;
				password?: string;
			},
		): void;
		get flat(): Record<string, unknown>;
	}
}

declare module "@npmcli/config/lib/definitions/index.js" {
	const npmDefinitions: Record<string, unknown>;
	export default npmDefinitions;
}

declare module "libnpmpack" {
	export default function pack(
		source: string,
		options: Record<string, unknown>,
	): Promise<Buffer>;
}
