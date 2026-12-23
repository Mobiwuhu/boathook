import { withLanguage } from "@boathook/i18n";
import { pluginError } from "@boathook/plugin-sdk";
import { scriptClient } from "../browser/script-channel.ts";
import { handleRunCode } from "./run-code.ts";
import type { FromScript, ToScript } from "./script.ts";

self.onmessage = ({ data: port }: MessageEvent<MessagePort>) => {
	self.onmessage = null;
	const send = (data: FromScript) => port.postMessage(data);
	const cancellation = new AbortController();
	const client = scriptClient((message) => {
		cancellation.signal.throwIfAborted();
		send({ message });
	});
	port.onmessage = ({ data }: MessageEvent<ToScript>) => {
		if ("message" in data) {
			try {
				client.receive(data.message);
			} catch (error) {
				send({ result: pluginError(error) });
			}
			return;
		}
		if ("abort" in data) return cancellation.abort();
		const { guid, language, script } = data;
		void withLanguage(language, async () =>
			handleRunCode(client.page(guid), script, cancellation.signal),
		)
			.catch(pluginError)
			.then((result) => send({ result }));
	};
};
