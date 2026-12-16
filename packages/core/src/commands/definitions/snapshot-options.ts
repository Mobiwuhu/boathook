import { z } from "incur";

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
