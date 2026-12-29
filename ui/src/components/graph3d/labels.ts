import type { Label } from './state';
import type { Insets } from './camera';
import { must } from '../network-view/must';

export type LabelRequest = {
	id: string;
	x: number;
	y: number;
	anchorRadius: number;
	label: Label;
};

export type PlacedLabel = {
	id: string;
	x: number;
	y: number;
	w: number;
	h: number;
	align: CanvasTextAlign;
	label: Label;
};

export type Rect = { x1: number; y1: number; x2: number; y2: number };

const overlaps = (a: Rect, b: Rect, pad = 4): boolean =>
	a.x1 - pad < b.x2 && a.x2 + pad > b.x1 && a.y1 - pad < b.y2 && a.y2 + pad > b.y1;

const inside = (r: Rect, bounds: Rect): boolean =>
	r.x1 >= bounds.x1 && r.x2 <= bounds.x2 && r.y1 >= bounds.y1 && r.y2 <= bounds.y2;

/**
 * Greedy 5-slot label placer (above, below, right, left, on-anchor).
 * Lower `rank` places first; `always` labels fall back to their preferred slot
 * even if tight, while lower-priority colliding labels are suppressed.
 */
export const placeLabels = (
	ctx: CanvasRenderingContext2D,
	requests: readonly LabelRequest[],
	width: number,
	height: number,
	insets: Insets,
	obstacles: readonly Rect[] = [],
): PlacedLabel[] => {
	const lineH = 14;
	const padX = 5;
	const padY = 3;
	const bounds: Rect = {
		x1: insets.left + 4,
		y1: insets.top + 4,
		x2: width - insets.right - 4,
		y2: height - insets.bottom - 4,
	};
	const sorted = [...requests].sort((a, b) => Number(b.label.always) - Number(a.label.always) || a.label.rank - b.label.rank);
	const placed: PlacedLabel[] = [];
	const occupied: Rect[] = [...obstacles];

	for (const req of sorted) {
		if (req.label.lines.length === 0) continue;
		ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
		let maxW = 0;
		for (const line of req.label.lines) {
			ctx.font = line.strong
				? '700 11px ui-monospace, SFMono-Regular, Menlo, monospace'
				: '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
			maxW = Math.max(maxW, ctx.measureText(line.text).width);
		}
		const w = Math.ceil(maxW) + padX * 2;
		const h = req.label.lines.length * lineH + padY * 2;
		const gap = req.anchorRadius + 7;

		const slots: Array<{ cx: number; cy: number; align: CanvasTextAlign }> = [
			{ cx: req.x, cy: req.y - gap - h * 0.5, align: 'center' },
			{ cx: req.x, cy: req.y + gap + h * 0.5, align: 'center' },
			{ cx: req.x + gap + w * 0.5, cy: req.y, align: 'left' },
			{ cx: req.x - gap - w * 0.5, cy: req.y, align: 'right' },
			{ cx: req.x, cy: req.y, align: 'center' },
		];

		let chosen: { rect: Rect; slot: (typeof slots)[number] } | null = null;
		for (const slot of slots) {
			const rect: Rect = {
				x1: slot.cx - w * 0.5,
				y1: slot.cy - h * 0.5,
				x2: slot.cx + w * 0.5,
				y2: slot.cy + h * 0.5,
			};
			if (!inside(rect, bounds)) continue;
			if (occupied.some(other => overlaps(rect, other))) continue;
			chosen = { rect, slot };
			break;
		}
		if (!chosen && req.label.always) {
			const first = must(slots[0], 'label slot');
			const cx = Math.max(bounds.x1 + w * 0.5, Math.min(bounds.x2 - w * 0.5, first.cx));
			const cy = Math.max(bounds.y1 + h * 0.5, Math.min(bounds.y2 - h * 0.5, first.cy));
			chosen = {
				slot: { ...first, cx, cy },
				rect: { x1: cx - w * 0.5, y1: cy - h * 0.5, x2: cx + w * 0.5, y2: cy + h * 0.5 },
			};
		}
		if (!chosen) continue;
		occupied.push(chosen.rect);
		placed.push({
			id: req.id,
			x: chosen.rect.x1,
			y: chosen.rect.y1,
			w,
			h,
			align: chosen.slot.align,
			label: req.label,
		});
	}
	return placed;
};
