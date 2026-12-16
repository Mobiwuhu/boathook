import manifest from "playwright-core/package.json" with { type: "file" };
import { run } from "./src/boathook.ts";

await run(process.argv.slice(2));
export { manifest };
