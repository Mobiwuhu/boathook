import { expect, test } from "bun:test";
import { t, withLanguage } from "@boathook/i18n";

test("translation preserves literal braces and parameter whitespace", () => {
	const sort = "  first line\n  second line\n";
	expect(t("release.releaseLicenses.thirdPartyNotices", { sort })).toBe(
		"# Third-party notices\n\n  first line\n  second line\n\n",
	);
	expect(
		withLanguage("zh-CN", () =>
			t("help.workflows.sessionNameFlowRunNameFile", {
				example: "{{key}}",
				FLOW_REPORTER_HELP: "text",
			}),
		),
	).toContain('使用 {"command":"plugin ID COMMAND"}');
});
