import { BlobSource, Input, WEBM } from "mediabunny";

// A recording shared with a trace can differ from the requested dimensions.
// Read track metadata directly from the Blob without decoding frames.
export async function webmDimensions(file: Blob) {
	try {
		using input = new Input({ source: new BlobSource(file), formats: [WEBM] });
		const [track] = await input.getVideoTracks();
		if (!track) return;
		const width = await track.getCodedWidth();
		const height = await track.getCodedHeight();
		if (width > 0 && height > 0) return { width, height };
	} catch {
		// A partial recording is still worth saving without dimensions.
	}
}
