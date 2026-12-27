self.onmessage = ({
	data: { pattern, rows },
}: MessageEvent<{ pattern: RegExp; rows: string[][] }>) => {
	self.postMessage(rows.map((row) => row.some((field) => pattern.test(field))));
};
