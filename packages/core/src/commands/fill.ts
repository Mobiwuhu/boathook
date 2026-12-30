import { t } from "@boathook/i18n";
import type { Locator } from "playwright";
import { driverOptions } from "../browser/driver.ts";
import type { Response } from "../ipc/result.ts";
import type { FieldReply } from "./locator-actions.ts";

export async function handleFill(
	locator: Locator,
	value: string,
	reply: FieldReply = (_, text) => ({ ok: true, data: text() }),
): Promise<Response> {
	// Pin the field through the readback. A re-render may replace the selector.
	const field = await locator.elementHandle(driverOptions());
	if (!field) return { ok: false, error: t("commands.fill.fieldNotFound") };
	try {
		try {
			await field.fill(value, driverOptions());
		} catch {
			// Driver errors include the entire fill argument, even for passwords.
			return {
				ok: false,
				error: t("commands.fill.fillFailedCheckThatFieldVisible"),
			};
		}
		const result = await field
			.evaluate((node, expected) => {
				const el = node instanceof HTMLLabelElement ? node.control : node;
				if (!el?.isConnected) return null;
				const input =
					el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
				const actual = input ? el.value : (el.textContent ?? "");
				const limit = input ? el.maxLength : -1;
				const truncated =
					limit >= 0 &&
					expected.length > limit &&
					actual.length <= limit &&
					expected.startsWith(actual) &&
					(actual.length === limit ||
						(actual.length === limit - 1 &&
							(expected.codePointAt(actual.length) ?? 0) > 0xffff));
				const warning =
					actual === expected
						? undefined
						: truncated
							? "value_truncated"
							: "value_changed";
				return { actualLength: actual.length, warning };
			}, value)
			.catch(() => null);
		const warning = result ? result.warning : "value_unverified";
		const lengths = {
			requestedLength: value.length,
			actualLength: result?.actualLength ?? null,
		};
		return reply({ ...lengths, ...(warning && { warning }) }, () =>
			warning
				? t("commands.fill.warning", {
						warning,
						requested: lengths.requestedLength,
						actual: lengths.actualLength ?? t("commands.fill.unknownLength"),
					})
				: t("commands.fill.filled"),
		);
	} finally {
		await field.dispose().catch(() => {});
	}
}
