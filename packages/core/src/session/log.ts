import { dlopen } from "bun:ffi";
import {
	closeSync,
	constants,
	createWriteStream,
	fchmodSync,
	fstatSync,
	lstatSync,
	openSync,
	type Stats,
} from "node:fs";
import { finished } from "node:stream/promises";
import { createStream } from "rotating-file-stream";

export const logLimit = 10 * 1024 * 1024;
export const logHistory = 3;
const { symbols } = dlopen(
	process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
	{
		dup2: { args: ["i32", "i32"], returns: "i32" },
	},
);

export function privateFile(file: Stats) {
	return file.isFile() && file.nlink === 1 && file.uid === process.getuid?.();
}

function openPrivate(path: string) {
	const fd = openSync(
		path,
		constants.O_APPEND |
			constants.O_CREAT |
			constants.O_WRONLY |
			constants.O_NOFOLLOW |
			constants.O_NONBLOCK,
		0o600,
	);
	try {
		const file = fstatSync(fd);
		if (!privateFile(file)) {
			closeSync(fd);
			return;
		}
		fchmodSync(fd, 0o600);
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

// Keep launching even if the log directory is unavailable.
export function openProcessLog(path: string) {
	try {
		const fd = openPrivate(path);
		if (fd !== undefined) return fd;
	} catch {}
	return openSync("/dev/null", "w");
}

// Bun's default process streams cache a duplicate descriptor on first write.
// Use standard file streams over the inherited descriptors before loading any
// plugins in these dedicated child processes, so dup2 switches JS writes too.
export function useProcessLogStreams(outputs: (1 | 2)[]) {
	for (const fd of outputs) {
		const stream = createWriteStream("", { fd, autoClose: false });
		stream.on("error", () => {});
		Object.defineProperty(process, fd === 1 ? "stdout" : "stderr", {
			value: stream,
			configurable: true,
		});
	}
}

// Run only while holding the session socket or the retention sweep lock.
// A new child may have inherited the previous owner's descriptor before it
// finished rotating. Rebind both streams on takeover and after each rename.
export async function rotateProcessLog(
	path: string,
	outputs: [number, ...number[]],
) {
	function bind() {
		const fd = openPrivate(path);
		if (fd === undefined) return false;
		try {
			return outputs.every((output) => symbols.dup2(fd, output) === output);
		} finally {
			closeSync(fd);
		}
	}
	let bound = false;
	async function check() {
		try {
			if (!bound) bound = bind();
			if (!bound) return;
			const file = fstatSync(outputs[0]);
			if (file.size < logLimit) return;
			const current = lstatSync(path);
			if (file.dev !== current.dev || file.ino !== current.ino) {
				bound = false;
				return;
			}
			for (let i = 1; i <= logHistory; i++) {
				const entry = lstatSync(`${path}.${i}`, { throwIfNoEntry: false });
				if (entry && !privateFile(entry)) return;
			}
			// Native writes bypass a Writable's byte counter. On open the library
			// checks the actual file size and rotates the numbered archives.
			bound = false;
			const stream = createStream(path, {
				rotate: logHistory,
				size: `${logLimit}B`,
				mode: 0o600,
			});
			await finished(stream.end());
			bound = bind();
		} catch {
			// Never truncate an open log. Keep writing through the inherited
			// descriptors if a rename or reopen fails and retry on the next tick.
		}
	}
	await check();
	let pending: Promise<void> | undefined;
	const timer = setInterval(() => {
		pending ??= check().finally(() => {
			pending = undefined;
		});
	}, 1000).unref();
	return async () => {
		clearInterval(timer);
		await pending;
		await check();
	};
}
