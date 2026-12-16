import { decodePng, encodePng } from "./visual-diff.ts";

type Box = { x: number; y: number; width: number; height: number };
export type Annotation = {
	box: Box;
	ref: string;
	role: string;
	name: string;
	number: number;
};

// Three columns by five rows. Digit rows are encoded as three-bit masks.
const digits = [
	[7, 5, 5, 5, 7],
	[2, 6, 2, 2, 7],
	[7, 1, 7, 4, 7],
	[7, 1, 7, 1, 7],
	[5, 5, 7, 1, 1],
	[7, 4, 7, 1, 7],
	[7, 4, 7, 5, 7],
	[7, 1, 1, 1, 1],
	[7, 5, 7, 5, 7],
	[7, 5, 7, 1, 7],
];
const outline = new Uint8Array([13, 105, 224, 255]);
const lettering = new Uint8Array([255, 255, 255, 255]);

export function annotateImage(
	bytes: Uint8Array,
	capture: Box,
	annotations: Annotation[],
) {
	const { width, height, data } = decodePng(bytes);
	const scaleX = width / capture.width;
	const scaleY = height / capture.height;
	const unit = Math.max(1, Math.round(Math.min(scaleX, scaleY) * 2));
	function fill(x: number, y: number, w: number, h: number, color: Uint8Array) {
		for (let row = Math.max(0, y); row < Math.min(height, y + h); row++) {
			for (let col = Math.max(0, x); col < Math.min(width, x + w); col++) {
				data.set(color, (row * width + col) * 4);
			}
		}
	}
	const visible: Annotation[] = [];
	for (const annotation of annotations) {
		const { box } = annotation;
		const x = Math.max(0, Math.floor((box.x - capture.x) * scaleX));
		const y = Math.max(0, Math.floor((box.y - capture.y) * scaleY));
		const right = Math.min(
			width,
			Math.ceil((box.x + box.width - capture.x) * scaleX),
		);
		const bottom = Math.min(
			height,
			Math.ceil((box.y + box.height - capture.y) * scaleY),
		);
		const w = right - x;
		const h = bottom - y;
		if (w <= 0 || h <= 0) continue;
		fill(x, y, w, Math.min(unit, h), outline);
		fill(x, Math.max(y, bottom - unit), w, Math.min(unit, h), outline);
		fill(x, y, Math.min(unit, w), h, outline);
		fill(Math.max(x, right - unit), y, Math.min(unit, w), h, outline);
		visible.push(annotation);
	}
	for (const { box, number } of visible) {
		const chars = String(number).split("");
		const labelWidth = (chars.length * 4 + 1) * unit;
		const labelHeight = 7 * unit;
		const x = Math.max(
			0,
			Math.min(width - labelWidth, Math.floor((box.x - capture.x) * scaleX)),
		);
		const y = Math.max(
			0,
			Math.min(
				height - labelHeight,
				Math.floor((box.y - capture.y) * scaleY) - labelHeight,
			),
		);
		fill(x, y, labelWidth, labelHeight, outline);
		for (const [index, char] of chars.entries()) {
			for (const [row, mask] of (digits[Number(char)] ?? []).entries()) {
				for (let column = 0; column < 3; column++) {
					if (mask & (1 << (2 - column))) {
						fill(
							x + (1 + index * 4 + column) * unit,
							y + (1 + row) * unit,
							unit,
							unit,
							lettering,
						);
					}
				}
			}
		}
	}
	return { bytes: encodePng(width, height, data), annotations: visible };
}
