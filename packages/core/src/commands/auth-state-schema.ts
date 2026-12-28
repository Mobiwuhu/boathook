import { z } from "zod";
import { httpOrigin } from "./web-origin.ts";

const item = z.object({ name: z.string(), value: z.string() });
export const authState = z.object({
	cookies: z.array(
		item.extend({
			domain: z.string().min(1),
			path: z.string().startsWith("/"),
			// Patchright accepts a session cookie (-1) or a Unix timestamp through 9999.
			expires: z
				.union([z.literal(-1), z.number().min(0).max(253402300799)])
				.optional(),
			httpOnly: z.boolean().optional(),
			secure: z.boolean().optional(),
			sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
			partitionKey: z.string().optional(),
			_crHasCrossSiteAncestor: z.boolean().optional(),
		}),
	),
	origins: z.array(
		z.object({
			origin: z.string().refine((v) => httpOrigin(v)?.origin === v),
			localStorage: z.array(item),
		}),
	),
});
