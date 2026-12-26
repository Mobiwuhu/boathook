import { chmodSync, existsSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { t } from "@boathook/i18n";
import type { z } from "zod";

export async function readJson<T>(
	path: string,
	schema: z.ZodType<T>,
	options?: Pick<z.core.ParseContext, "jitless">,
): Promise<T | null> {
	return Bun.file(path)
		.text()
		.then((content) => schema.parse(JSON.parse(content), options))
		.catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		});
}

export function writeRecord(path: string, data: object) {
	const writeFileAtomic =
		require("write-file-atomic") as typeof import("write-file-atomic");
	return writeFileAtomic(path, `${JSON.stringify(data, null, 2)}\n`, {
		mode: 0o600,
	});
}

export function ensurePrivateDirectory(dir: string): string {
	if (existsSync(dir)) {
		const lst = lstatSync(dir);
		if (lst.isSymbolicLink() || !lst.isDirectory()) {
			throw new Error(t("storage.files.unsafeDirectory", { dir }));
		}
		const st = statSync(dir);
		if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
			throw new Error(t("storage.files.directoryNotOwnedByThisUser", { dir }));
		}
	} else {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	chmodSync(dir, 0o700);
	return dir;
}
