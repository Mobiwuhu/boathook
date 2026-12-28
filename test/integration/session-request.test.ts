import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import {
	parseConfigJson,
	resolveConfig,
} from "../../packages/core/src/config/session.ts";
import {
	prepareSessionDirectories,
	sessionPaths,
} from "../../packages/core/src/session/paths.ts";
import { sessionRequest } from "../../packages/core/src/session/request.ts";
import { seedEndpoint, seedSession } from "../support/records.ts";
import { socketTestDirectory } from "../support/socket-command.ts";

test("a lost daemon reply reports a disconnect without replaying the command", async () => {
	const directory = socketTestDirectory();
	const previousState = process.env.BOATHOOK_STATE_DIR;
	process.env.BOATHOOK_STATE_DIR = directory;
	try {
		const paths = sessionPaths("qa");
		prepareSessionDirectories(paths);
		const config = await resolveConfig(parseConfigJson("{}"));
		seedSession(paths.dir, {
			name: "qa",
			config,
		});
		await seedEndpoint(paths);
		let calls = 0;
		const server = Bun.listen({
			unix: paths.socketPath,
			socket: {
				data(socket) {
					calls++;
					socket.end();
				},
			},
		});
		try {
			await expect(
				sessionRequest("qa", { command: "title" }),
			).rejects.toMatchObject({
				code: "SESSION_DISCONNECTED",
			});
			expect(calls).toBe(1);
		} finally {
			server.stop(true);
		}
	} finally {
		if (previousState === undefined) delete process.env.BOATHOOK_STATE_DIR;
		else process.env.BOATHOOK_STATE_DIR = previousState;
		await rm(directory, { recursive: true, force: true });
	}
});
