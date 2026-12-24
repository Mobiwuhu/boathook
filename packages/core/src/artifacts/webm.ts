// EBML IDs retain the leading length bit. Element sizes drop it and can
// occupy up to eight bytes. Only the Segment may extend past our prefix.
const segment = 0x18538067;
const tracks = 0x1654ae6b;
const trackEntry = 0xae;
const video = 0xe0;
const pixelWidth = 0xb0;
const pixelHeight = 0xba;

function vintLength(first: number) {
	// One marker bit follows the leading zero bits of the first byte.
	return Math.clz32(first) - 24 + 1;
}

function* elements(bytes: Buffer) {
	let offset = 0;
	while (offset < bytes.length) {
		const idLength = vintLength(bytes.readUInt8(offset));
		if (idLength > 4 || offset + idLength >= bytes.length) return;
		const id = bytes.readUIntBE(offset, idLength);
		offset += idLength;
		const first = bytes.readUInt8(offset++);
		const length = vintLength(first);
		if (length > 8 || offset + length - 1 > bytes.length) return;
		let size = first & (0xff >> length);
		for (let i = 1; i < length; i++)
			size = size * 256 + bytes.readUInt8(offset++);
		const end = offset + size;
		if (
			id !== segment &&
			(end > bytes.length || size === 2 ** (7 * length) - 1)
		)
			return;
		yield { id, data: bytes.subarray(offset, end) };
		offset = end;
	}
}

function child(bytes: Buffer, wanted: number) {
	for (const { id, data } of elements(bytes)) if (id === wanted) return data;
}

function dimension(bytes: Buffer, id: number) {
	const value = child(bytes, id);
	if (value?.length && value.length <= 4)
		return value.readUIntBE(0, value.length);
}

// Read the actual video track, including when a trace owns the capture size.
export function webmDimensions(header: Buffer) {
	const container = child(header, segment);
	const entries = container && child(container, tracks);
	if (!entries) return;
	for (const { id, data } of elements(entries)) {
		if (id !== trackEntry) continue;
		const properties = child(data, video);
		if (!properties) continue;
		const width = dimension(properties, pixelWidth);
		const height = dimension(properties, pixelHeight);
		if (width && height) return { width, height };
	}
}
