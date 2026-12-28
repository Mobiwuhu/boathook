import { t } from "@boathook/i18n";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { z } from "zod";

export const snapshotViewOptions = z.object({
	interactive: z.boolean().optional(),
	selector: z.string().trim().min(1).optional(),
	depth: z
		.string()
		.regex(/^\d+$/)
		.refine((value) => Number.isSafeInteger(Number(value)))
		.optional(),
	compact: z.boolean().optional(),
	urls: z.boolean().optional(),
});

export const snapshotViewAliases = {
	interactive: "i",
	selector: "s",
	depth: "d",
	compact: "c",
	urls: "u",
};

export function snapshotViewInput(
	options: z.infer<typeof snapshotViewOptions>,
) {
	return {
		...options,
		depth: options.depth === undefined ? undefined : Number(options.depth),
	};
}

export const snapshotOptions = snapshotViewOptions.extend({
	text: z.string().min(1).optional(),
	regex: z.string().min(1).optional(),
	maxResults: z
		.string()
		.regex(/^[1-9]\d*$/)
		.refine((value) => Number.isSafeInteger(Number(value)))
		.optional(),
	since: z.string().trim().min(1).optional(),
	delta: z.boolean().optional(),
});

export function snapshotInput({
	text,
	regex,
	maxResults,
	since,
	delta,
	...view
}: z.infer<typeof snapshotOptions>) {
	if (delta && (since || text || regex))
		throw new Error(t("commands.snapshot.deltaConflict"));
	if (text && regex) throw new Error(t("commands.snapshot.chooseSearch"));
	if (maxResults && !text && !regex)
		throw new Error(t("commands.snapshot.limitNeedsSearch"));
	const query = regex ? compileSafePattern(regex) : text?.toLowerCase();
	return {
		...snapshotViewInput(view),
		since,
		delta,
		search: query
			? { query, limit: maxResults ? Number(maxResults) : undefined }
			: undefined,
	};
}
