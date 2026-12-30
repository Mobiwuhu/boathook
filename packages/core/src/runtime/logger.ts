import { AsyncLocalStorage } from "node:async_hooks";
import {
	configureSync,
	getLogger,
	type LogRecord,
	type Sink,
	withConfigSync,
	withFilter,
} from "@logtape/logtape";

function diagnosticLevel() {
	const level = process.env.BOATHOOK_LOG_LEVEL?.toLowerCase();
	switch (level) {
		case "off":
			return null;
		case "warn":
			return "warning";
		case "error":
		case "debug":
			return level;
		default:
			return "info";
	}
}

function stderrSink() {
	const json = process.env.BOATHOOK_LOG_FORMAT?.toLowerCase() === "json";
	return withFilter(
		({ level, timestamp, rawMessage, properties }: LogRecord) => {
			const severity = level === "warning" ? "warn" : level;
			if (json) {
				const payload = {
					ts: new Date(timestamp).toISOString(),
					level: severity,
					message: rawMessage,
					...properties,
				};
				process.stderr.write(`${JSON.stringify(payload)}\n`);
				return;
			}
			const context = Object.keys(properties).length
				? ` ${JSON.stringify(properties)}`
				: "";
			process.stderr.write(
				`[${severity.toUpperCase()}] ${rawMessage}${context}\n`,
			);
		},
		diagnosticLevel(),
	);
}

const category = ["boathook", "event"];
function configureLogging() {
	const diagnostic = stderrSink();
	configureSync({
		contextLocalStorage: new AsyncLocalStorage(),
		sinks: { diagnostic },
		loggers: [
			{ category: "boathook", lowestLevel: "debug", sinks: ["diagnostic"] },
			// Sink errors can include the original record and exception.
			{ category: ["logtape", "meta"], lowestLevel: null },
		],
	});
	const logger = getLogger("boathook");
	const events = getLogger(category);
	return {
		debug: logger.debug.bind(logger),
		info: logger.info.bind(logger),
		warn: logger.warn.bind(logger),
		error: logger.error.bind(logger),
		event(
			name: string,
			properties: Record<string, unknown>,
			receivers: readonly (() => void)[],
		) {
			const emit = () => events.debug(name, properties);
			if (!receivers.length) return emit();
			// Give each receiver its own LogTape sink and scope it to this emission.
			const sinks: Record<string, Sink> = { diagnostic };
			for (const [index, receive] of receivers.entries())
				sinks[`receiver${index}`] = receive;
			withConfigSync(
				{
					sinks,
					loggers: [
						{ category, lowestLevel: "debug", sinks: Object.keys(sinks) },
					],
				},
				emit,
			);
		},
	};
}

let logging: ReturnType<typeof configureLogging> | undefined;
export function createLogger() {
	logging ??= configureLogging();
	return logging;
}
