/**
 * Design presets. Four independent axes, each a `data-*` attribute on <html>
 * that the token sheet reacts to, so a preset costs one attribute and zero
 * re-renders. Persisted per device; the inline script in index.html restores
 * them before first paint so nothing flashes.
 */
import { isRecord } from '@xln/core/support/boundary-guards';
import { applyGlass } from '@xln/frontend/lib/styles/glass';

export type Material = 'obsidian' | 'bank' | 'terminal';
export type Accent = 'sage' | 'indigo' | 'mono' | 'brass' | 'custom';
export type NumberFont = 'ledger' | 'sans' | 'serif' | 'tight';
export type RiskColor = 'violet' | 'red' | 'navy';

export type DesignPrefs = {
	material: Material;
	accent: Accent;
	/** Hex like #0c5c3e, used when accent = custom. */
	accentHex: string;
	numbers: NumberFont;
	risk: RiskColor;
};

export const DESIGN_KEY = 'xln-ui-design';

export const DEFAULT_DESIGN: DesignPrefs = { material: 'obsidian', accent: 'mono', accentHex: '#0c5c3e', numbers: 'ledger', risk: 'violet' };

export const MATERIALS: Array<{ id: Material; title: string; hint: string }> = [
	{ id: 'obsidian', title: 'Institutional', hint: 'Black and white on neutral glass.' },
	{ id: 'bank', title: 'Private bank', hint: 'Warm linen paper and charcoal ledger contrast.' },
	{ id: 'terminal', title: 'Terminal', hint: 'Graphite, phosphor green, numbers in mono everywhere.' },
];

export const ACCENTS: Array<{ id: Accent; title: string; hint: string; swatch: string }> = [
	{ id: 'mono', title: 'Monochrome', hint: 'Black and white, including wallet actions.', swatch: '#0f1720' },
	{ id: 'sage', title: 'Forest Emerald', hint: 'Deep green buttons and links.', swatch: '#0c5c3e' },
	{ id: 'indigo', title: 'Indigo', hint: 'Buttons, links and the active tab in one calm indigo.', swatch: '#635bff' },
	{ id: 'brass', title: 'Brass', hint: 'Muted reserve gold. Restrained metal accent.', swatch: '#c9a962' },
	{ id: 'custom', title: 'Custom', hint: 'Any hex you like.', swatch: '' },
];

export const NUMBER_FONTS: Array<{ id: NumberFont; title: string; hint: string; family: string; google: string | null }> = [
	{ id: 'ledger', title: 'Ledger', hint: 'Classic figures for balances.', family: 'var(--ledger-serif)', google: null },
	{ id: 'sans', title: 'Sans', hint: 'Inter. Clean, tabular, safe.', family: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif", google: null },
	{ id: 'serif', title: 'Serif', hint: 'Fraunces for sums. A fortune, not a balance.', family: "'Fraunces', 'Iowan Old Style', Georgia, serif", google: 'Fraunces:opsz,wght@9..144,500;9..144,600' },
	{ id: 'tight', title: 'Tight', hint: 'Inter Tight. Dense, fast, tabular.', family: "'Inter Tight', 'Inter', -apple-system, sans-serif", google: 'Inter+Tight:wght@500;600;700' },
];

export const RISK_COLORS: Array<{ id: RiskColor; title: string; hint: string; swatch: string }> = [
	{ id: 'violet', title: 'Violet', hint: 'Risk is counterparty trust, not alarm. Crimson stays for disputes.', swatch: '#5b4bb7' },
	{ id: 'red', title: 'Red', hint: 'Immediate salience. Same family as a dispute.', swatch: '#f26d6d' },
	{ id: 'navy', title: 'Navy', hint: 'Institutional navy: cool ledger coding for unsecured exposure.', swatch: '#1c3557' },
];

const isHex = (value: string): boolean => /^#[0-9a-f]{6}$/i.test(value);

const findOptionId = <T extends string>(
	options: ReadonlyArray<{ id: T }>,
	value: unknown,
	defaultId: T,
): T => options.find(entry => entry.id === value)?.id ?? defaultId;

export function readDesign(): DesignPrefs {
	if (typeof localStorage === 'undefined') return DEFAULT_DESIGN;
	try {
		const raw = localStorage.getItem(DESIGN_KEY);
		if (!raw) return DEFAULT_DESIGN;
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) return DEFAULT_DESIGN;
		const accentHex = parsed['accentHex'];
		return {
			material: findOptionId(MATERIALS, parsed['material'], DEFAULT_DESIGN.material),
			accent: findOptionId(ACCENTS, parsed['accent'], DEFAULT_DESIGN.accent),
			accentHex: typeof accentHex === 'string' && isHex(accentHex) ? accentHex.toLowerCase() : DEFAULT_DESIGN.accentHex,
			numbers: findOptionId(NUMBER_FONTS, parsed['numbers'], DEFAULT_DESIGN.numbers),
			risk: findOptionId(RISK_COLORS, parsed['risk'], DEFAULT_DESIGN.risk),
		};
	} catch {
		return DEFAULT_DESIGN;
	}
}

/** Mix a hex with black or white; enough for the two derived accent tones. */
function mix(hex: string, target: 0 | 255, weight: number): string {
	const channel = (index: number): string => {
		const value = parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16);
		return Math.round(value + (target - value) * weight)
			.toString(16)
			.padStart(2, '0');
	};
	return `#${channel(0)}${channel(1)}${channel(2)}`;
}

function rgba(hex: string, alpha: number): string {
	const r = parseInt(hex.slice(1, 3), 16);
	const g = parseInt(hex.slice(3, 5), 16);
	const b = parseInt(hex.slice(5, 7), 16);
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const loadedFonts = new Set<string>();

/** Fonts beyond the default pair load only when a preset asks for them. */
function ensureFont(google: string | null): void {
	if (!google || loadedFonts.has(google)) return;
	loadedFonts.add(google);
	const link = document.createElement('link');
	link.rel = 'stylesheet';
	link.href = `https://fonts.googleapis.com/css2?family=${google}&display=swap`;
	document.head.appendChild(link);
}

export function applyDesign(prefs: DesignPrefs): void {
	if (typeof document === 'undefined') return;
	const root = document.documentElement;
	applyGlass();
	root.dataset['material'] = prefs.material;
	root.dataset['accent'] = prefs.accent;
	root.dataset['numbers'] = prefs.numbers;
	root.dataset['risk'] = prefs.risk;
	const font = NUMBER_FONTS.find(entry => entry.id === prefs.numbers) ?? NUMBER_FONTS[0];
	if (!font) throw new Error('NUMBER_FONTS_EMPTY');
	ensureFont(font.google);
	root.style.setProperty('--font-num', font.family);
	if (prefs.accent === 'custom' && isHex(prefs.accentHex)) {
		const hex = prefs.accentHex.toLowerCase();
		root.style.setProperty('--accent', hex);
		root.style.setProperty('--accent-fill', hex);
		root.style.setProperty('--accent-2', mix(hex, 255, 0.25));
		root.style.setProperty('--accent-dim', rgba(hex, 0.16));
		root.style.setProperty('--credit', hex);
		// Dark accents want white button ink, light ones black.
		const luma = 0.299 * parseInt(hex.slice(1, 3), 16) + 0.587 * parseInt(hex.slice(3, 5), 16) + 0.114 * parseInt(hex.slice(5, 7), 16);
		root.style.setProperty('--btn-ink', luma > 160 ? '#0b0d12' : '#ffffff');
	} else {
		for (const name of ['--accent', '--accent-fill', '--accent-2', '--accent-dim', '--credit', '--btn-ink']) root.style.removeProperty(name);
	}
}

export function saveDesign(prefs: DesignPrefs): void {
	if (typeof localStorage !== 'undefined') localStorage.setItem(DESIGN_KEY, JSON.stringify(prefs));
	applyDesign(prefs);
}
