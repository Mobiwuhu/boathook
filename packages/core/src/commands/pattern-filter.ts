import { t } from "@boathook/i18n";
import { compiledExecutable } from "../runtime/executables.ts";

// An expensive user pattern must never block the daemon or outlive its command.
export async function filterPattern<T>(
	candidates: T[],
	pattern: RegExp,
	fields: (candidate: T) => string[],
	signal?: AbortSignal,
): Promise<T[]> {
	signal?.throwIfAborted();
	const worker = new Worker(
		compiledExecutable
			? "/$bunfs/root/pattern-filter-worker.js"
			: new URL("./pattern-filter-worker.ts", import.meta.url),
		{ smol: true },
	);
	const { promise, resolve, reject } = Promise.withResolvers<boolean[]>();
	const cancel = () => reject(signal?.reason);
	const fail = () => reject(new Error(t("commands.patternFilter.failed")));
	try {
		worker.onmessage = ({ data }: MessageEvent<boolean[]>) => resolve(data);
		worker.onerror = (event) => {
			event.preventDefault();
			fail();
		};
		worker.onmessageerror = fail;
		worker.addEventListener("close", fail, { once: true });
		signal?.addEventListener("abort", cancel, { once: true });
		worker.postMessage({ pattern, rows: candidates.map(fields) });
		const matches = await promise;
		signal?.throwIfAborted();
		return candidates.filter((_, index) => matches[index]);
	} finally {
		signal?.removeEventListener("abort", cancel);
		worker.terminate();
	}
}
