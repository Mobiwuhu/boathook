import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { t, withLanguage } from "@boathook/i18n";
import {
	type CommandFailure,
	parseRequest,
	serialiseResponse,
} from "../ipc/protocol.ts";
import { readLocalLanguage } from "../storage/language.ts";

export function notStarted(): CommandFailure {
	return {
		ok: false,
		code: "COMMAND_NOT_STARTED",
		error: t("daemon.commandNotStarted"),
		exitCode: 3,
	};
}

export const MAX_SOCKET_REQUEST_BYTES = 1024 * 1024;

export function readSocketRequest(line: string, token: string | undefined) {
	const request = parseRequest(line);
	if (
		token &&
		(!request.token ||
			!timingSafeEqual(
				createHash("sha256").update(request.token).digest(),
				createHash("sha256").update(token).digest(),
			))
	)
		throw new Error(
			t("daemon.server.authenticationFailedInvalidOrMissingToken"),
		);
	return request;
}

type Connection = {
	closed: AbortSignal;
	isOpen: () => boolean;
	send: (response: string) => Promise<void>;
	end: (response: string) => void;
};

type Receive = (line: string, connection: Connection) => Promise<void>;

function receiveLines(socket: Socket, receive: Receive): void {
	let buffer = "";
	let bufferBytes = 0;
	let queue = Promise.resolve();
	let closing = false;
	const closed = new AbortController();
	const connection: Connection = {
		closed: closed.signal,
		isOpen: () => !closing && !socket.destroyed,
		send(response) {
			if (socket.destroyed) return Promise.resolve();
			return new Promise((resolve) => socket.write(response, () => resolve()));
		},
		end(response) {
			closing = true;
			if (!socket.destroyed) socket.end(response);
		},
	};

	socket.once("close", () => closed.abort());
	socket.on("error", () => {});
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		bufferBytes += Buffer.byteLength(chunk);
		if (bufferBytes > MAX_SOCKET_REQUEST_BYTES) {
			socket.destroy();
			return;
		}
		buffer += chunk;
		let newline = buffer.indexOf("\n");
		while (newline >= 0) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (line) {
				queue = queue
					.then(async () => {
						if (connection.isOpen()) await receive(line, connection);
					})
					.catch(() => {
						socket.destroy();
					});
			}
			newline = buffer.indexOf("\n");
		}
		bufferBytes = Buffer.byteLength(buffer);
	});
}

/** The listening socket owns the profile from before Chrome starts until cleanup finishes. */
export async function openSessionSocket(path: string) {
	let receive: Receive = (_, connection) =>
		connection.send(serialiseResponse(notStarted()));
	const server = createServer((socket) =>
		receiveLines(socket, async (line, connection) =>
			withLanguage(await readLocalLanguage(), () => receive(line, connection)),
		),
	);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, () => {
			server.off("error", reject);
			try {
				chmodSync(path, 0o600);
				resolve();
			} catch (error) {
				server.close();
				reject(error);
			}
		});
	});
	return {
		serve(handler: Receive) {
			receive = handler;
		},
		close() {
			server.close();
		},
	};
}

export type SessionSocket = Awaited<ReturnType<typeof openSessionSocket>>;
