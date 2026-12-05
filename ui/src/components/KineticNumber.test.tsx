import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { KineticNumber, compareKineticValues, diffKineticChars } from './KineticNumber';

const textContentOf = (html: string): string => html.replace(/<[^>]*>/g, '');

test('compareKineticValues detects direction across formatted currencies, signs, and sub-cent precision', () => {
	expect(compareKineticValues('100.00', '125.00')).toBe('up');
	expect(compareKineticValues('125.00', '100.00')).toBe('down');
	expect(compareKineticValues('1,200.50', '1,200.50')).toBeNull();
	expect(compareKineticValues('$99.99', '$1,000.00')).toBe('up');
	expect(compareKineticValues('\u221250.00', '+10.00')).toBe('up');
	expect(compareKineticValues('\u221210.00', '\u221250.00')).toBe('down');
	expect(compareKineticValues('0.000100', '0.000200')).toBe('up');
	expect(compareKineticValues('0.00', '\u22120.00')).toBeNull();
});

test('diffKineticChars aligns from the right and bumps keys only for changed digits', () => {
	const initial = diffKineticChars('100.00', '100.00', new Map());
	expect(initial.rollDirection).toBeNull();
	expect(initial.chars.every(c => !c.changed)).toBe(true);

	const step1 = diffKineticChars('100.00', '1,250.00', initial.nextBumps);
	expect(step1.rollDirection).toBe('up');
	// Right-aligned offsets: 0='0', 1='0', 2='.', 3='0' (unchanged), 4='5' (changed), 5='2' (changed), 6=',', 7='1' (new)
	expect(step1.chars.find(c => c.rightIdx === 0)?.changed).toBe(false);
	expect(step1.chars.find(c => c.rightIdx === 3)?.changed).toBe(false);
	expect(step1.chars.find(c => c.rightIdx === 4)?.changed).toBe(true);
	expect(step1.chars.find(c => c.rightIdx === 4)?.key).toBe('r4-1');
	expect(step1.chars.find(c => c.rightIdx === 5)?.changed).toBe(true);
	expect(step1.chars.find(c => c.rightIdx === 6)?.changed).toBe(false); // comma never animates
	expect(step1.chars.find(c => c.rightIdx === 7)?.changed).toBe(true);

	const step2 = diffKineticChars('1,250.00', '1,240.00', step1.nextBumps);
	expect(step2.rollDirection).toBe('down');
	expect(step2.chars.find(c => c.rightIdx === 4)?.changed).toBe(true);
	expect(step2.chars.find(c => c.rightIdx === 4)?.key).toBe('r4-2');
	expect(step2.chars.find(c => c.rightIdx === 5)?.changed).toBe(false);
	expect(step2.chars.find(c => c.rightIdx === 5)?.key).toBe('r5-1');

	const forced = diffKineticChars('10.00', '20.00', new Map(), 'down');
	expect(forced.rollDirection).toBe('down');
});

test('KineticNumber preserves exact textContent and dims digits after cents when requested', () => {
	const samples = ['0.00', '1,234.567890', '$12,345.6789', '\u221242.50', '+500.00'];
	for (const sample of samples) {
		const html = renderToStaticMarkup(
			<KineticNumber value={sample} className="display num" dimAfterCents testId="home-total" />,
		);
		expect(textContentOf(html)).toBe(sample);
		expect(html).toContain('data-testid="home-total"');
		expect(html).toContain('kn-root display num');
	}

	const withDec = renderToStaticMarkup(<KineticNumber value="1,234.567890" dimAfterCents />);
	expect(withDec).toContain('<span class="dec">');
	const decStart = withDec.indexOf('<span class="dec">');
	const decHtml = withDec.slice(decStart);
	expect(textContentOf(decHtml)).toBe('7890');

	const withoutDec = renderToStaticMarkup(<KineticNumber value="1,234.567890" dimAfterCents={false} />);
	expect(withoutDec).not.toContain('class="dec"');
});
