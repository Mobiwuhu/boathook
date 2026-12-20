import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";

export const ciOptions = z.object({
	force: z
		.boolean()
		.optional()
		.describe(t("cli.ciInit.overwriteGeneratedCiFile")),
});

const qaSteps = [
	/* i18n-technical: Generated workflow syntax */ "set -euo pipefail",
	/* i18n-technical: Generated workflow syntax */ `: "\${BOATHOOK_RELEASE_URL:?Set BOATHOOK_RELEASE_URL to a boathook Linux release archive}"`,
	/* i18n-technical: Generated workflow syntax */ 'BOATHOOK_STATE_DIR="$(mktemp -d)"',
	/* i18n-technical: Generated workflow syntax */ 'export BOATHOOK_STATE_DIR BOATHOOK_BIN_DIR="$BOATHOOK_STATE_DIR/bin"',
	"cleanup() {",
	/* i18n-technical: Generated workflow syntax */ '  if [[ -x "$BOATHOOK_BIN_DIR/boathook" ]]; then "$BOATHOOK_BIN_DIR/boathook" session stop qa || true; fi',
	/* i18n-technical: Generated workflow syntax */ '  rm -rf -- "$BOATHOOK_STATE_DIR"',
	"}",
	/* i18n-technical: Generated workflow syntax */ "trap cleanup EXIT",
	/* i18n-technical: Generated workflow syntax */ 'curl -fLsS "$BOATHOOK_RELEASE_URL" -o "$BOATHOOK_STATE_DIR/release.tar.gz"',
	/* i18n-technical: Generated workflow syntax */ 'tar -xzf "$BOATHOOK_STATE_DIR/release.tar.gz" -C "$BOATHOOK_STATE_DIR"',
	'bash "$BOATHOOK_STATE_DIR/boathook-linux-x64/install.sh"',
	/* i18n-technical: Generated workflow syntax */ 'export PATH="$BOATHOOK_BIN_DIR:$PATH"',
	/* i18n-technical: Generated workflow syntax */ `boathook session start qa --url "\${BOATHOOK_QA_URL:-about:blank}"`,
	/* i18n-technical: Generated workflow syntax */ "boathook --session qa snapshot -i",
];

const workflowPath = ".github/workflows/boathook-qa.yml";
const workflow = [
	/* i18n-technical: Generated workflow syntax */ "name: boathook QA",
	"on: [push, pull_request]",
	"jobs:",
	"  qa:",
	/* i18n-technical: Generated workflow syntax */ "    runs-on: ubuntu-latest",
	"    env:",
	`      BOATHOOK_RELEASE_URL: \${{ vars.BOATHOOK_RELEASE_URL }}`,
	`      BOATHOOK_QA_URL: \${{ vars.BOATHOOK_QA_URL }}`,
	"    steps:",
	/* i18n-technical: Generated workflow syntax */ "      - uses: actions/checkout@v4",
	/* i18n-technical: Generated workflow syntax */ "      - name: Run browser QA",
	/* i18n-technical: Generated workflow syntax */ "        shell: bash",
	"        run: |",
	...qaSteps.map((step) => `          ${step}`),
	"",
].join("\n");

export async function initCI(
	{ force }: z.infer<typeof ciOptions>,
	projectDir = process.cwd(),
): Promise<{ path: string; text: string }> {
	const output = join(projectDir, workflowPath);
	await mkdir(dirname(output), { recursive: true });
	try {
		await writeFile(output, workflow, {
			flag: force ? "w" : "wx",
		});
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST")
			throw new CommandError(
				"CI_FILE_EXISTS",
				t("cli.ciInit.alreadyExistsUseForceOverride", { workflowPath }),
			);
		throw error;
	}
	return {
		path: output,
		text: t("cli.ciInit.generatedPleaseSetReleaseUrlIn", { workflowPath }),
	};
}
