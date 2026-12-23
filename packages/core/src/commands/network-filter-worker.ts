// Keep URL matching off the daemon thread so command cancellation can stop it.
self.onmessage = ({
	data: { pattern, urls },
}: MessageEvent<{ pattern: RegExp; urls: string[] }>) => {
	self.postMessage(urls.map((url) => pattern.test(url)));
};
