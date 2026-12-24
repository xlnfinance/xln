import { expect, test } from 'bun:test';
import QRCode from 'qrcode';
import { readQrPicture } from './ScanSheet';

type Gray = { side: number; at: (x: number, y: number) => number };

/** What a canvas does when it draws a picture at another size: mix the four nearest pixels. */
const drawn = ({ side, at }: Gray, scale: number) => {
	const size = Math.round(side * scale);
	const data = new Uint8ClampedArray(size * size * 4).fill(255);
	const near = (value: number) => Math.min(side - 1, Math.max(0, value));
	for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
		const sx = (x + 0.5) / scale - 0.5, sy = (y + 0.5) / scale - 0.5;
		const x0 = Math.floor(sx), y0 = Math.floor(sy), dx = sx - x0, dy = sy - y0;
		const row = (line: number) => at(near(x0), near(line)) * (1 - dx) + at(near(x0 + 1), near(line)) * dx;
		data.fill(row(y0) * (1 - dy) + row(y0 + 1) * dy, (y * size + x) * 4, (y * size + x) * 4 + 3);
	}
	return { data, width: size, height: size };
};

const SCREEN_MARGIN = 30;

/** The code of the device invitation as a screen of normal density shows it: a 480 px picture, 340 px wide. */
const screenshot = (text: string): Gray => {
	const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' });
	const module = 480 / (modules.size + 2);
	const file: Gray = {
		side: 480,
		at: (x, y) => {
			const column = Math.floor(x / module) - 1, line = Math.floor(y / module) - 1;
			const inside = column >= 0 && line >= 0 && column < modules.size && line < modules.size;
			return inside && modules.data[line * modules.size + column] ? 23 : 246;
		},
	};
	const shown = drawn(file, 340 / 480);
	return {
		side: shown.width + SCREEN_MARGIN * 2,
		at: (x, y) => {
			const column = x - SCREEN_MARGIN, line = y - SCREEN_MARGIN;
			const inside = column >= 0 && line >= 0 && column < shown.width && line < shown.height;
			return inside ? shown.data[(line * shown.width + column) * 4]! : 255;
		},
	};
};

test('the invitation of a device is read from a screenshot of an ordinary screen', () => {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
	let seed = 7;
	const letter = () => alphabet[(seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 25]!;
	for (let round = 0; round < 12; round++) {
		const invitation = Array.from({ length: 930 }, letter).join('');
		const picture = screenshot(invitation);
		expect(readQrPicture(picture.side, scale => drawn(picture, scale)) === invitation).toBe(true);
	}
});
