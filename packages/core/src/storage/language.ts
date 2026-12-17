import { localConfigPath } from "./paths.ts";

export async function readLocalLanguage(): Promise<unknown> {
	try {
		const config = Bun.JSONC.parse(await Bun.file(localConfigPath()).text());
		return config && typeof config === "object" && "language" in config
			? config.language
			: undefined;
	} catch {
		// Help and error reporting must work even while the settings file is invalid.
		return undefined;
	}
}
