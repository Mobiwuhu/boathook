import { z } from "incur";
import type { Media } from "../../browser/display.ts";
import { jsonResponse } from "../../ipc/result.ts";
import { parsedPageCommand, sessionCommandGroup } from "./definition.ts";

const coordinate = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i;
const inRange = (value: string, maximum: number) =>
	coordinate.test(value) && Math.abs(Number(value)) <= maximum;
const geoArgs = z
	.object({ latitude: z.string().optional(), longitude: z.string().optional() })
	.refine(
		({ latitude, longitude }) =>
			latitude === undefined || latitude === "reset"
				? longitude === undefined
				: longitude !== undefined &&
					inRange(latitude, 90) &&
					inRange(longitude, 180),
		"Use set geo LAT LNG with latitude from -90 to 90 and longitude from -180 to 180, or set geo reset.",
	);

const motion = z.enum(["reduced-motion", "no-reduced-motion"]);
const mediaArgs = z
	.object({
		preference: z
			.enum([
				"dark",
				"light",
				"no-preference",
				"reduced-motion",
				"no-reduced-motion",
				"reset",
			])
			.optional(),
		motion: motion.optional(),
	})
	.refine(
		({ preference, motion }) =>
			!motion ||
			preference === "dark" ||
			preference === "light" ||
			preference === "no-preference",
		"Add a motion preference after a color scheme.",
	);

function mediaUpdate({
	preference,
	motion,
}: z.infer<typeof mediaArgs>): Media | "reset" | undefined {
	if (!preference) return undefined;
	if (preference === "reset") return "reset";
	if (preference === "reduced-motion" || preference === "no-reduced-motion")
		return {
			reducedMotion:
				preference === "reduced-motion" ? "reduce" : "no-preference",
		};
	return {
		colorScheme: preference,
		reducedMotion: motion === "reduced-motion" ? "reduce" : undefined,
	};
}

export const settingsCommands = {
	set: sessionCommandGroup(
		{
			description: "Read or change browser emulation settings",
			usage:
				"boathook --session NAME set geo [LAT LNG | reset]\nboathook --session NAME set media [dark|light|no-preference] [reduced-motion|no-reduced-motion]\nboathook --session NAME set media reset",
		},
		{
			geo: parsedPageCommand({
				description:
					"Read, set or reset coordinates for the current tab and its secure origin",
				usage: "boathook --session NAME set geo [LAT LNG | reset]",
				args: geoArgs,
				syntax: "delimited",
				plan: ({ args }) => ({ exclusive: args.latitude !== undefined }),
				keepsSnapshot: true,
				run: async ({ environment, request, input: { args } }) => {
					if (args.latitude !== undefined)
						await environment.setGeolocation(
							args.latitude === "reset"
								? undefined
								: {
										latitude: Number(args.latitude),
										longitude: Number(args.longitude),
										accuracy: 0,
									},
						);
					const value = environment.inspectGeolocation();
					return request.json
						? jsonResponse({ geolocation: value })
						: {
								ok: true,
								data: value
									? value.origin +
										" " +
										value.location.latitude +
										", " +
										value.location.longitude
									: "No geolocation override on this tab.",
							};
				},
			}),
			media: parsedPageCommand({
				description: "Read or emulate color scheme and motion preferences",
				usage:
					"boathook --session NAME set media [dark|light|no-preference] [reduced-motion|no-reduced-motion]\nboathook --session NAME set media reset",
				args: mediaArgs,
				plan: ({ args }) => ({ exclusive: args.preference !== undefined }),
				keepsSnapshot: true,
				run: async ({ environment, request, input: { args } }) => {
					const update = mediaUpdate(args);
					if (update) await environment.setMedia(update);
					const value = await environment.inspectMedia();
					return request.json
						? jsonResponse(value)
						: {
								ok: true,
								data:
									value.actual.colorScheme +
									", reduced motion: " +
									value.actual.reducedMotion,
							};
				},
			}),
		},
	),
};
