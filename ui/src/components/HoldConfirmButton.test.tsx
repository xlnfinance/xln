import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
	HOLD_RING_CIRCUMFERENCE,
	HoldConfirmButton,
	computeHoldRingOffset,
	resolveHoldClickAction,
} from './HoldConfirmButton';

const textContentOf = (html: string): string => html.replace(/<[^>]*>/g, '');

test('computeHoldRingOffset maps progress cleanly and clamps out-of-range values', () => {
	expect(computeHoldRingOffset(0)).toBeCloseTo(HOLD_RING_CIRCUMFERENCE, 6);
	expect(computeHoldRingOffset(0.5)).toBeCloseTo(HOLD_RING_CIRCUMFERENCE / 2, 6);
	expect(computeHoldRingOffset(1)).toBeCloseTo(0, 6);
	expect(computeHoldRingOffset(-0.4)).toBeCloseTo(HOLD_RING_CIRCUMFERENCE, 6);
	expect(computeHoldRingOffset(1.8)).toBeCloseTo(0, 6);
	expect(computeHoldRingOffset(Number.NaN)).toBeCloseTo(HOLD_RING_CIRCUMFERENCE, 6);
});

test('resolveHoldClickAction suppresses trailing click after completed hold and allows quick clicks', () => {
	expect(resolveHoldClickAction(true, false)).toBe('suppress');
	expect(resolveHoldClickAction(false, false)).toBe('quick');
	expect(resolveHoldClickAction(false, true)).toBe('ignore');
	expect(resolveHoldClickAction(true, true)).toBe('ignore');
});

test('HoldConfirmButton renders circular 16x16 SVG ring and preserves exact visible label text', () => {
	const html = renderToStaticMarkup(
		<HoldConfirmButton
			holdMs={900}
			className="btn danger"
			testId="dispute-prepare"
			title="Hold or click"
			onHoldComplete={() => {}}
			onQuickClick={() => {}}
		>
			Dispute this account…
		</HoldConfirmButton>,
	);
	expect(html).toContain('data-testid="dispute-prepare"');
	expect(html).toContain('class="hold-confirm-btn btn danger"');
	expect(html).toContain('class="hold-ring"');
	expect(html).toContain('width="16"');
	expect(html).toContain('height="16"');
	expect(html).toContain('--hold-progress:0.0000');
	expect(html).toContain('data-holding="no"');
	expect(textContentOf(html)).toBe('Dispute this account…');

	const disabledHtml = renderToStaticMarkup(
		<HoldConfirmButton disabled testId="pay-submit" className="btn primary" onHoldComplete={() => {}}>
			Hold 1s · Pay 1,200.00 USDC
		</HoldConfirmButton>,
	);
	expect(disabledHtml).toContain('disabled=""');
	expect(textContentOf(disabledHtml)).toBe('Hold 1s · Pay 1,200.00 USDC');
});
