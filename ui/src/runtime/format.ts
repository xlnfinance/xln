import type { Movement } from './financial/movement-projection';
import { asTokenDecimals, type TokenDecimals } from '@xln/core/account/tx/units';
import { USD_CREDIT_MINOR_DECIMALS } from '@xln/core/account/credit-policy/types';
/** "12,480.2" grouped integer part, trailing zeros trimmed, never exponent. */
export function formatAmount(amount: bigint, decimals: TokenDecimals, maxFraction = 6): string {
	const negative = amount < 0n;
	const abs = negative ? -amount : amount;
	const base = 10n ** BigInt(decimals);
	const whole = abs / base;
	const fraction = abs % base;

	const wholeText = whole.toLocaleString('en-US');
	let fractionText = fraction.toString().padStart(decimals, '0').slice(0, Math.min(decimals, maxFraction));
	fractionText = fractionText.replace(/0+$/, '');

	const sign = negative ? '−' : '';
	return fractionText ? `${sign}${wholeText}.${fractionText}` : `${sign}${wholeText}`;
}

/** A network fee to put aside: rounded up, so it is never too little and never reads as zero. */
export function formatFee(amount: bigint, coin: { symbol: string; decimals: TokenDecimals }): string {
	const step = 10n ** BigInt(Math.max(0, coin.decimals - 6));
	return `${formatAmount((amount + step - 1n) / step * step, coin.decimals, 6)} ${coin.symbol}`;
}

/** Exact committed money: never rounds away sub-cent units, and keeps at least 2 decimals when decimals >= 2. */
export function formatExactMoney(amount: bigint, decimals: TokenDecimals): string {
	const text = formatAmount(amount, decimals, decimals);
	if (decimals < 2) return text;
	const dot = text.indexOf('.');
	if (dot < 0) return `${text}.00`;
	return text.length - dot - 1 < 2 ? `${text}0` : text;
}

/** Rounds a raw amount to `fraction` decimals, half away from zero; never truncates. */
function roundToFraction(abs: bigint, decimals: TokenDecimals, fraction: number): { whole: bigint; digits: string } {
	const keep = Math.min(decimals, fraction);
	const drop = decimals - keep;
	const unit = 10n ** BigInt(drop);
	const scaled = drop > 0 ? (abs + unit / 2n) / unit : abs;
	const base = 10n ** BigInt(keep);
	return { whole: scaled / base, digits: (scaled % base).toString().padStart(keep, '0').padEnd(fraction, '0') };
}

/** Places for an amount below one whole token: cents would print 0.005 WETH as 0.01. */
function subUnitPlaces(abs: bigint, decimals: TokenDecimals, fraction: number): number {
	return abs > 0n && abs < 10n ** BigInt(decimals) ? Math.max(fraction, Math.min(decimals, 6)) : fraction;
}

export function formatMoney(amount: bigint, decimals: TokenDecimals, fraction = 2): string {
	const negative = amount < 0n;
	const places = subUnitPlaces(negative ? -amount : amount, decimals, fraction);
	if (places > fraction) {
		const { whole, digits } = roundToFraction(negative ? -amount : amount, decimals, places);
		const trimmed = digits.replace(new RegExp(`0{1,${places - fraction}}$`), '');
		return `${negative ? '−' : ''}${whole.toLocaleString('en-US')}.${trimmed}`;
	}
	const { whole, digits } = roundToFraction(negative ? -amount : amount, decimals, fraction);
	const sign = negative ? '−' : '';
	return fraction > 0 && decimals > 0 ? `${sign}${whole.toLocaleString('en-US')}.${digits}` : `${sign}${whole.toLocaleString('en-US')}`;
}

/**
 * A limit never overstates what is available: it rounds toward zero. Below one whole
 * token it keeps six places, so 0.0159 WETH does not read as 0.01.
 */
export function formatLimit(amount: bigint, decimals: TokenDecimals, fraction = 2): string {
	const places = subUnitPlaces(amount, decimals, fraction);
	const unit = 10n ** BigInt(Math.max(0, decimals - places));
	return formatMoney(amount - (amount % unit), decimals, fraction);
}

/** Signed money: "+230.00" / "−120.00" / "0.00". */
export function formatSigned(amount: bigint, decimals: TokenDecimals, fraction = 2): string {
	const body = formatMoney(amount < 0n ? -amount : amount, decimals, fraction);
	return amount > 0n ? `+${body}` : amount < 0n ? `−${body}` : body;
}

/** Dollars in millionths, as credit limits store them: "$50,000". */
export const formatUsdMinor = (value: bigint): string =>
	'$' + formatAmount(value, asTokenDecimals(USD_CREDIT_MINOR_DECIMALS), USD_CREDIT_MINOR_DECIMALS);

export function formatUsd(value: number): string {
	const abs = Math.abs(value);
	const sign = value < 0 ? '−' : '';
	return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Dollars that a person can pay or receive: down to the cent, as `formatLimit` does for a token. */
export function formatUsdLimit(value: number): string {
	// Six places take back the binary tail: 0.29 dollars are 28.999999999999996 cents.
	return formatUsd(Math.floor(Number((value * 100).toFixed(6))) / 100);
}

export function parseAmount(input: string, decimals: TokenDecimals): bigint {
	// No comma stripping: "1,5" meant 1.5 to many users and parsed as 15.
	const text = input.trim();
	if (!/^\d*(\.\d*)?$/.test(text) || text === '' || text === '.') {
		throw new Error('Enter a valid amount');
	}
	const [wholeText = '0', fractionText = ''] = text.split('.');
	if (fractionText.length > decimals) {
		throw new Error(`Too many decimal places (max ${decimals})`);
	}
	const whole = BigInt(wholeText || '0');
	const fraction = BigInt((fractionText || '').padEnd(decimals, '0') || '0');
	return whole * 10n ** BigInt(decimals) + fraction;
}

/** A typed amount a person may sign, or null: unconfirmed decimals must refuse, since guessing 18 multiplies USDC by 10^12. */
export function signableAmount(text: string, meta: { decimals: TokenDecimals; verified?: boolean }): bigint | null {
	if (meta.verified !== true) return null;
	try {
		const value = parseAmount(text, meta.decimals);
		return value > 0n ? value : null;
	} catch {
		return null;
	}
}

/** Exact input text for a bigint amount: "730.5" (no grouping, no trailing zeros). */
export function amountInputText(value: bigint, decimals: TokenDecimals): string {
	const base = 10n ** BigInt(decimals);
	const whole = value / base;
	const fraction = (value % base).toString().padStart(decimals, '0').replace(/0+$/, '');
	return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function shortId(value: string, head = 6, tail = 4): string {
	const text = String(value || '');
	if (text.length <= head + tail + 1) return text;
	return `${text.slice(0, head)}…${text.slice(-tail)}`;
}

export function displayEntityName(names: ReadonlyMap<string, string>, id: string, showId = false): string {
	const name = names.get(id.trim().toLowerCase())?.trim();
	if (!name) return id ? shortId(id, 8) : '—';
	// Payment names are chosen by the other party. Keep the actual id visible alongside every label.
	return showId ? `${name} · ${shortId(id)}` : name;
}

type Party = Pick<Movement, 'kind' | 'address' | 'counterpartyId' | 'direction' | 'hopOnly'>;

export function movementParty(movement: Party, names: ReadonlyMap<string, string>): string {
	if (movement.address) return `To ${shortId(movement.address)}`;
	if (!movement.counterpartyId) return '';
	const payment = movement.kind === 'payment';
	const party = displayEntityName(names, movement.counterpartyId, payment);
	if (!payment) return party;
	if (movement.direction === 'in') return `From ${party}`;
	return `${movement.hopOnly ? 'Through' : 'To'} ${party}`;
}

export function timeAgo(timestamp: number): string {
	const delta = Math.max(0, Date.now() - timestamp);
	const minutes = Math.floor(delta / 60_000);
	if (minutes < 1) return 'just now';
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} hr ago`;
	const days = Math.floor(hours / 24);
	return `${days} d ago`;
}

export function formatClock(timestamp: number): string {
	return new Date(timestamp).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

/** "14:05" today, "Oct 1, 14:05" on another day. */
export function formatMoment(timestamp: number, now = Date.now()): string {
	const at = new Date(timestamp);
	const time = at.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
	if (at.toDateString() === new Date(now).toDateString()) return time;
	return `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
}

/** Orderbook prices have four fixed decimal places. */
export const PRICE_DECIMALS = asTokenDecimals(4);

/** Only a blank price may defer to a requested amount or to the order book. */
export function parseLimitPrice(text: string | null): { kind: 'empty' } | { kind: 'invalid' } | { kind: 'limit'; ticks: bigint } {
	if (!text?.trim()) return { kind: 'empty' };
	try {
		const ticks = parseAmount(text, PRICE_DECIMALS);
		return ticks > 0n ? { kind: 'limit', ticks } : { kind: 'invalid' };
	} catch {
		return { kind: 'invalid' };
	}
}
