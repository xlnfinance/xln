import { Fragment, useEffect, useRef } from 'react';

export interface KineticNumberProps {
	value: string;
	className?: string | undefined;
	dimAfterCents?: boolean | undefined;
	testId?: string | undefined;
	direction?: 'auto' | 'up' | 'down' | undefined;
}

export interface KineticCharItem {
	char: string;
	rightIdx: number;
	key: string;
	changed: boolean;
}

const isDigit = (char: string): boolean => char >= '0' && char <= '9';

interface ParsedKineticParts {
	sign: -1 | 1;
	intDigits: string;
	fracDigits: string;
}

function parseKineticParts(text: string): ParsedKineticParts | null {
	const trimmed = text.trim();
	if (!trimmed) return null;
	const sign: -1 | 1 = trimmed.startsWith('-') || trimmed.startsWith('\u2212') ? -1 : 1;
	const dotIdx = trimmed.indexOf('.');
	const rawInt = dotIdx >= 0 ? trimmed.slice(0, dotIdx) : trimmed;
	const rawFrac = dotIdx >= 0 ? trimmed.slice(dotIdx + 1) : '';
	const intRawDigits = rawInt.replace(/\D/g, '');
	const fracRawDigits = rawFrac.replace(/\D/g, '');
	if (!intRawDigits && !fracRawDigits) return null;
	const intDigits = (intRawDigits || '0').replace(/^0+(?=\d)/, '');
	const fracDigits = fracRawDigits.replace(/0+$/, '');
	return { sign, intDigits, fracDigits };
}

/** Compares two formatted numbers without floating-point precision loss. */
export function compareKineticValues(prev: string, next: string): 'up' | 'down' | null {
	if (prev === next) return null;
	const a = parseKineticParts(prev);
	const b = parseKineticParts(next);
	if (!a || !b) return null;
	const aZero = a.intDigits === '0' && a.fracDigits === '';
	const bZero = b.intDigits === '0' && b.fracDigits === '';
	if (aZero && bZero) return null;
	if (a.sign !== b.sign) return b.sign > a.sign ? 'up' : 'down';

	let magCmp = 0;
	if (a.intDigits.length !== b.intDigits.length) {
		magCmp = b.intDigits.length > a.intDigits.length ? 1 : -1;
	} else if (a.intDigits !== b.intDigits) {
		magCmp = b.intDigits > a.intDigits ? 1 : -1;
	} else {
		const maxFrac = Math.max(a.fracDigits.length, b.fracDigits.length);
		const aFrac = a.fracDigits.padEnd(maxFrac, '0');
		const bFrac = b.fracDigits.padEnd(maxFrac, '0');
		if (aFrac !== bFrac) magCmp = bFrac > aFrac ? 1 : -1;
	}
	if (magCmp === 0) return null;
	const signedCmp = a.sign === 1 ? magCmp : -magCmp;
	return signedCmp > 0 ? 'up' : 'down';
}

/** Diffs characters right-aligned so unchanged trailing/leading digits keep stable React keys. */
export function diffKineticChars(
	prevValue: string,
	nextValue: string,
	prevBumps: ReadonlyMap<number, number>,
	directionOverride: 'auto' | 'up' | 'down' = 'auto',
): {
	chars: KineticCharItem[];
	nextBumps: Map<number, number>;
	rollDirection: 'up' | 'down' | null;
} {
	const hasValueChanged = prevValue !== nextValue;
	const nextBumps = new Map<number, number>(prevBumps);
	const rollDirection = !hasValueChanged
		? null
		: directionOverride === 'auto'
			? compareKineticValues(prevValue, nextValue)
			: directionOverride;

	const chars: KineticCharItem[] = [];
	const len = nextValue.length;
	for (let i = 0; i < len; i += 1) {
		const char = nextValue[i] ?? '';
		const rightIdx = len - 1 - i;
		const prevIdx = prevValue.length - 1 - rightIdx;
		const prevChar = prevIdx >= 0 ? prevValue[prevIdx] : undefined;
		const prevBump = prevBumps.get(rightIdx) ?? 0;
		const changed = hasValueChanged && isDigit(char) && prevChar !== char;
		const bump = changed ? prevBump + 1 : prevBump;
		if (bump > 0) nextBumps.set(rightIdx, bump);
		chars.push({
			char,
			rightIdx,
			key: `r${rightIdx}-${bump}`,
			changed,
		});
	}

	return { chars, nextBumps, rollDirection };
}

/**
 * Tabular kinetic figure that animates only changed digits with a subtle vertical roll.
 * Renders the exact character sequence of `value` with zero duplicate DOM text.
 */
export function KineticNumber({
	value,
	className,
	dimAfterCents = false,
	testId,
	direction = 'auto',
}: KineticNumberProps) {
	const committedRef = useRef<{ value: string; bumps: Map<number, number> }>({
		value,
		bumps: new Map(),
	});

	const { chars, nextBumps, rollDirection } = diffKineticChars(
		committedRef.current.value,
		value,
		committedRef.current.bumps,
		direction,
	);

	useEffect(() => {
		committedRef.current = { value, bumps: nextBumps };
	});

	const dot = value.indexOf('.');
	const cut = dimAfterCents && dot >= 0 ? Math.min(value.length, dot + 3) : value.length;
	const rollClass = rollDirection === 'up' ? 'kn-roll-up' : rollDirection === 'down' ? 'kn-roll-down' : '';

	const renderItem = (item: KineticCharItem) => {
		if (!isDigit(item.char)) return <Fragment key={item.key}>{item.char}</Fragment>;
		const cls = item.changed && rollClass ? `kn-digit ${rollClass}` : 'kn-digit';
		return (
			<span key={item.key} className={cls}>
				{item.char}
			</span>
		);
	};

	const rootClass = className ? `kn-root ${className}` : 'kn-root';

	return (
		<span className={rootClass} data-testid={testId}>
			{chars.slice(0, cut).map(renderItem)}
			{cut < chars.length ? <span className="dec">{chars.slice(cut).map(renderItem)}</span> : null}
		</span>
	);
}
