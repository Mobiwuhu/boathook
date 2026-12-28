import "@boathook/core/storage";
import { withLocalConfig } from "@boathook/core/config";
import { t } from "@boathook/i18n";

let args: unknown;
try {
	args = JSON.parse(process.env.BOATHOOK_QA_ARGS ?? "");
} catch {
	// JSON 语法错误和参数类型错误共用同一条提示。
}
if (
	!Array.isArray(args) ||
	!args.length ||
	args.some((arg) => typeof arg !== "string")
) {
	await withLocalConfig(() => console.error(t("action.invalidArgs")));
	process.exit(1);
}

const result = Bun.spawnSync(
	[...Bun.argv.slice(2), "--session", "qa", ...args],
	{
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	},
);
process.exit(result.exitCode ?? 1);
