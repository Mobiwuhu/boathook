import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	deflateSync as zlibDeflateSync,
	inflateSync as zlibInflateSync,
} from "node:zlib";
import { t } from "@boathook/i18n";

/**
 * Minimal PNG decoder that extracts raw RGBA pixel data.
 * Handles uncompressed (after zlib inflate) interlaced=0 PNGs with
 * color type 6 (RGBA) or color type 2 (RGB, treated as RGBA with alpha=255).
 */
export function decodePng(buffer: Uint8Array): {
	width: number;
	height: number;
	data: Uint8Array;
} {
	// Validate PNG signature
	const sig = [137, 80, 78, 71, 13, 10, 26, 10];
	for (let i = 0; i < 8; i++) {
		if (buffer[i] !== sig[i])
			throw new Error(t("artifacts.visualDiff.notValidPngFile"));
	}

	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	const compressedChunks: Uint8Array[] = [];
	const stream = new DataView(
		buffer.buffer,
		buffer.byteOffset,
		buffer.byteLength,
	);

	let offset = 8;
	while (offset < buffer.length) {
		// Need at least 12 bytes for length(4) + type(4) + CRC(4)
		if (offset + 8 > buffer.length) {
			throw new Error(t("artifacts.visualDiff.invalidPngTruncatedChunkHeader"));
		}
		// Read length as unsigned 32-bit
		const length = stream.getUint32(offset);
		const type = String.fromCharCode(
			stream.getUint8(offset + 4),
			stream.getUint8(offset + 5),
			stream.getUint8(offset + 6),
			stream.getUint8(offset + 7),
		);

		// Validate chunk data + CRC fits in buffer
		if (length > buffer.length - (offset + 12)) {
			throw new Error(
				t("artifacts.visualDiff.invalidPngChunkLengthExceedsAvailable", {
					type,
					length,
				}),
			);
		}

		if (type === "IHDR") {
			if (length !== 13) {
				throw new Error(
					t("artifacts.visualDiff.invalidPngIhdrChunkLengthExpected", {
						length,
					}),
				);
			}
			width = stream.getInt32(offset + 8);
			height = stream.getInt32(offset + 12);
			bitDepth = stream.getUint8(offset + 16);
			colorType = stream.getUint8(offset + 17);
			const compressionMethod = stream.getUint8(offset + 18);
			const filterMethod = stream.getUint8(offset + 19);
			const interlaceMethod = stream.getUint8(offset + 20);

			if (compressionMethod !== 0) {
				throw new Error(
					t(
						"artifacts.visualDiff.unsupportedPngCompressionMethodOnlySupported",
						{ compressionMethod },
					),
				);
			}
			if (filterMethod !== 0) {
				throw new Error(
					t("artifacts.visualDiff.unsupportedPngFilterMethodOnlySupported", {
						filterMethod,
					}),
				);
			}
			if (interlaceMethod !== 0) {
				throw new Error(
					t("artifacts.visualDiff.unsupportedPngInterlaceMethodOnlyNon", {
						interlaceMethod,
					}),
				);
			}
			if (bitDepth !== 8) {
				throw new Error(
					t("artifacts.visualDiff.unsupportedPngBitDepthOnlySupported", {
						bitDepth,
					}),
				);
			}
			if (colorType !== 6 && colorType !== 2) {
				throw new Error(
					t("artifacts.visualDiff.unsupportedPngColorTypeOnlyRgb", {
						colorType,
					}),
				);
			}
		} else if (type === "IDAT") {
			compressedChunks.push(buffer.slice(offset + 8, offset + 8 + length));
		} else if (type === "IEND") {
			break;
		}

		offset += 12 + length; // 4 length + 4 type + data + 4 crc
	}

	if (width === 0 || height === 0) {
		throw new Error(t("artifacts.visualDiff.invalidPngMissingIhdr"));
	}

	// Concatenate and decompress IDAT chunks
	const totalLen = compressedChunks.reduce((s, c) => s + c.length, 0);
	const compressed = new Uint8Array(totalLen);
	let pos = 0;
	for (const chunk of compressedChunks) {
		compressed.set(chunk, pos);
		pos += chunk.length;
	}

	const decompressed = new Uint8Array(zlibInflateSync(compressed));

	// Channels per pixel
	const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 4;
	const bytesPerPixel = channels * (bitDepth / 8);
	const stride = width * bytesPerPixel + 1; // +1 for filter byte

	const expectedSize = stride * height;
	if (decompressed.length < expectedSize) {
		throw new Error(
			t("artifacts.visualDiff.invalidPngDecompressedDataTooShort", {
				length: decompressed.length,
				expectedSize,
			}),
		);
	}

	// Unfilter
	const pixels = new Uint8Array(width * height * 4);

	function paethPredictor(a: number, b: number, c: number): number {
		const p = a + b - c;
		const pa = Math.abs(p - a);
		const pb = Math.abs(p - b);
		const pc = Math.abs(p - c);
		if (pa <= pb && pa <= pc) return a;
		if (pb <= pc) return b;
		return c;
	}

	const prevRow = new Uint8Array(width * bytesPerPixel);
	const curRow = new Uint8Array(width * bytesPerPixel);
	const input = new DataView(decompressed.buffer);
	const previous = new DataView(prevRow.buffer);
	const current = new DataView(curRow.buffer);

	for (let y = 0; y < height; y++) {
		const rowStart = y * stride;
		const filterType = input.getUint8(rowStart);
		if (filterType > 4) {
			throw new Error(
				t("artifacts.visualDiff.invalidPngUnsupportedFilterTypeAt", {
					filterType,
					y,
				}),
			);
		}
		// Apply filter
		for (let i = 0; i < curRow.length; i++) {
			const raw = input.getUint8(rowStart + 1 + i);
			const a = i >= bytesPerPixel ? current.getUint8(i - bytesPerPixel) : 0;
			const b = previous.getUint8(i);
			const c = i >= bytesPerPixel ? previous.getUint8(i - bytesPerPixel) : 0;

			switch (filterType) {
				case 0:
					curRow[i] = raw;
					break;
				case 1:
					curRow[i] = (raw + a) & 0xff;
					break;
				case 2:
					curRow[i] = (raw + b) & 0xff;
					break;
				case 3:
					curRow[i] = (raw + Math.floor((a + b) / 2)) & 0xff;
					break;
				case 4:
					curRow[i] = (raw + paethPredictor(a, b, c)) & 0xff;
					break;
			}
		}

		// Copy to output as RGBA
		if (channels === 4) {
			pixels.set(curRow, y * width * 4);
		} else {
			for (let x = 0; x < width; x++) {
				const pixelIdx = (y * width + x) * 4;
				pixels[pixelIdx] = current.getUint8(x * 3);
				pixels[pixelIdx + 1] = current.getUint8(x * 3 + 1);
				pixels[pixelIdx + 2] = current.getUint8(x * 3 + 2);
				pixels[pixelIdx + 3] = 255;
			}
		}

		prevRow.set(curRow);
	}

	return { width, height, data: pixels };
}

/**
 * Encode raw RGBA pixel data as an uncompressed (deflate store) PNG.
 */
export function encodePng(
	width: number,
	height: number,
	data: Uint8Array,
): Uint8Array {
	const crcTable = new DataView(new ArrayBuffer(256 * 4));
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		crcTable.setUint32(n * 4, c);
	}

	function crc32(buf: Uint8Array, start: number, len: number): number {
		const bytes = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
		let crc = 0xffffffff;
		for (let i = start; i < start + len; i++) {
			crc =
				crcTable.getUint32(((crc ^ bytes.getUint8(i)) & 0xff) * 4) ^
				(crc >>> 8);
		}
		return (crc ^ 0xffffffff) >>> 0;
	}

	// Build raw data with filter byte 0 (None) for each row
	const rawLen = height * (1 + width * 4);
	const raw = new Uint8Array(rawLen);
	for (let y = 0; y < height; y++) {
		raw[y * (1 + width * 4)] = 0; // filter: None
		raw.set(
			data.slice(y * width * 4, (y + 1) * width * 4),
			y * (1 + width * 4) + 1,
		);
	}

	const compressed = new Uint8Array(zlibDeflateSync(raw));

	// Build PNG file
	const chunks: Uint8Array[] = [];

	// Signature
	chunks.push(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));

	function writeChunk(type: string, data: Uint8Array): void {
		const chunk = new Uint8Array(12 + data.length);
		const dv = new DataView(chunk.buffer);
		dv.setUint32(0, data.length);
		chunk[4] = type.charCodeAt(0);
		chunk[5] = type.charCodeAt(1);
		chunk[6] = type.charCodeAt(2);
		chunk[7] = type.charCodeAt(3);
		chunk.set(data, 8);
		const crc = crc32(chunk, 4, 4 + data.length);
		dv.setUint32(8 + data.length, crc);
		chunks.push(chunk);
	}

	// IHDR
	const ihdr = new Uint8Array(13);
	const ihdrDv = new DataView(ihdr.buffer);
	ihdrDv.setUint32(0, width);
	ihdrDv.setUint32(4, height);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // color type: RGBA
	ihdr[10] = 0; // compression
	ihdr[11] = 0; // filter
	ihdr[12] = 0; // interlace
	writeChunk("IHDR", ihdr);

	// IDAT
	writeChunk("IDAT", compressed);

	// IEND
	writeChunk("IEND", new Uint8Array(0));

	// Concatenate
	const totalSize = chunks.reduce((s, c) => s + c.length, 0);
	const result = new Uint8Array(totalSize);
	let off = 0;
	for (const chunk of chunks) {
		result.set(chunk, off);
		off += chunk.length;
	}

	return result;
}

const outsideColor = new Uint8Array([0, 0, 255, 255]);
const changedColor = new Uint8Array([255, 0, 0, 255]);

type DecodedImage = ReturnType<typeof decodePng>;

export function comparePixels(
	current: DecodedImage,
	baseline: DecodedImage,
	options: {
		colorTolerance: number;
		render?: boolean;
		requireSameSize?: boolean;
	},
) {
	const currentPixels = new DataView(current.data.buffer);
	const baselinePixels = new DataView(baseline.data.buffer);

	// Handle dimension mismatch: compare the overlapping region
	const width = Math.max(current.width, baseline.width);
	const height = Math.max(current.height, baseline.height);
	const totalPixels = width * height;
	const dimensionMismatch =
		current.width !== baseline.width || current.height !== baseline.height;

	// Build diff image
	const diffData = options.render
		? new Uint8Array(width * height * 4)
		: undefined;
	let diffPixels = 0;

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const diffIdx = (y * width + x) * 4;

			// Check if pixel is in both images
			const inCurrent = x < current.width && y < current.height;
			const inBaseline = x < baseline.width && y < baseline.height;

			if (
				!inCurrent ||
				!inBaseline ||
				(dimensionMismatch && options.requireSameSize)
			) {
				// Pixel only exists in one image — mark as diff (blue)
				diffData?.set(outsideColor, diffIdx);
				diffPixels++;
				continue;
			}

			const curIdx = (y * current.width + x) * 4;
			const baseIdx = (y * baseline.width + x) * 4;

			const r = currentPixels.getUint8(curIdx);
			const g = currentPixels.getUint8(curIdx + 1);
			const b = currentPixels.getUint8(curIdx + 2);
			const dr = Math.abs(r - baselinePixels.getUint8(baseIdx));
			const dg = Math.abs(g - baselinePixels.getUint8(baseIdx + 1));
			const db = Math.abs(b - baselinePixels.getUint8(baseIdx + 2));
			const da = Math.abs(
				currentPixels.getUint8(curIdx + 3) -
					baselinePixels.getUint8(baseIdx + 3),
			);

			const maxDiff = Math.max(dr, dg, db, da);

			if (maxDiff > options.colorTolerance) {
				// Different pixel — highlight in red
				diffData?.set(changedColor, diffIdx);
				diffPixels++;
			} else if (diffData) {
				// Same pixel — render as dimmed grayscale
				const gray = Math.round(r * 0.299 + g * 0.587 + b * 0.114);
				const dimmed = Math.round(gray * 0.3);
				diffData[diffIdx] = dimmed;
				diffData[diffIdx + 1] = dimmed;
				diffData[diffIdx + 2] = dimmed;
				diffData[diffIdx + 3] = 255;
			}
		}
	}

	return {
		diffPixels,
		totalPixels,
		dimensionMismatch,
		image: diffData && encodePng(width, height, diffData),
	};
}

export type DiffResult = {
	similarity: number;
	diffPixels: number;
	totalPixels: number;
	diffImagePath?: string;
	dimensionMismatch?: boolean;
};

/**
 * Compare two PNG screenshots and produce a diff image.
 * Returns similarity score (0-100), diff pixel count, and path to diff image.
 */
export function compareScreenshots(
	currentPath: string,
	baselinePath: string,
	threshold = 10,
	outputPath?: string,
): DiffResult {
	if (!existsSync(baselinePath)) {
		throw new Error(
			t("artifacts.visualDiff.baselineNotFound", { baselinePath }),
		);
	}
	if (!existsSync(currentPath)) {
		throw new Error(
			t("artifacts.visualDiff.screenshotNotFound", { currentPath }),
		);
	}

	const currentBuf = readFileSync(currentPath);
	const baselineBuf = readFileSync(baselinePath);

	const result = comparePixels(decodePng(currentBuf), decodePng(baselineBuf), {
		colorTolerance: threshold,
		render: true,
	});
	const similarity =
		Math.round(
			((result.totalPixels - result.diffPixels) / result.totalPixels) * 10000,
		) / 100;

	const diffImagePath =
		outputPath ??
		(/\.png$/i.test(currentPath)
			? currentPath.replace(/\.png$/i, "-diff.png")
			: `${currentPath}-diff.png`);
	mkdirSync(dirname(diffImagePath), { recursive: true });
	if (result.image) writeFileSync(diffImagePath, result.image);

	return {
		similarity,
		diffPixels: result.diffPixels,
		totalPixels: result.totalPixels,
		diffImagePath,
		dimensionMismatch: result.dimensionMismatch,
	};
}
