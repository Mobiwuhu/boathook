import { resolve } from "node:path";

// CI supplies the fresh build. Local tests must never pick up a stale dist/boathook.
const binary = process.env.BOATHOOK_SMOKE_BINARY;
export const cli = binary
	? [resolve(binary)]
	: [
			process.execPath,
			resolve(import.meta.dir, "../../apps/cli/src/boathook.ts"),
		];
