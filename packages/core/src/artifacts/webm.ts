import { BlobSource, Input, WEBM } from "mediabunny";

export type WebmMetadata = {
	width?: number;
	height?: number;
	durationSeconds?: number;
};

// A recording shared with a trace can differ from the requested dimensions.
// Read track metadata directly from the Blob without decoding frames.
export async function webmMetadata(file: Blob): Promise<WebmMetadata> {
	try {
		using input = new Input({ source: new BlobSource(file), formats: [WEBM] });
		const [track] = await input.getVideoTracks();
		if (!track) return {};
		const width = await track.getCodedWidth();
		const height = await track.getCodedHeight();
		let durationSeconds: number | undefined;
		try {
			const duration = await input.computeDuration();
			if (Number.isFinite(duration) && duration > 0) durationSeconds = duration;
		} catch {
			// Duration is optional when a partial stream omits cue points.
		}
		if (width > 0 && height > 0) return { width, height, durationSeconds };
		return { durationSeconds };
	} catch {
		// A partial recording is still worth saving without dimensions.
		return {};
	}
}

export async function webmDimensions(file: Blob) {
	const { width, height } = await webmMetadata(file);
	if (width && height) return { width, height };
}
