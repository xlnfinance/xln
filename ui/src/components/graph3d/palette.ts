export type Polarity = 'dark' | 'light';

export type Palette = {
	bg: string;
	planeFill: string;
	planeEdge: string;
	grid: string;
	gridAxis: string;
	rail: string;
	railMuted: string;
	credit: string;
	creditFill: string;
	creditMuted: string;
	secured: string;
	securedTop: string;
	securedSide: string;
	securedMuted: string;
	owedFill: string;
	owedStroke: string;
	owedMuted: string;
	holdFill: string;
	holdStroke: string;
	debt: string;
	debtTop: string;
	debtSide: string;
	debtMuted: string;
	strap: string;
	strapEdge: string;
	nodeFill: string;
	nodeFillHub: string;
	nodeStroke: string;
	nodeCore: string;
	ink: string;
	muted: string;
	ring: string;
	labelBg: string;
	tickEmpty: string;
};

const parseHex = (hex: string): readonly [number, number, number] => {
	const clean = hex.replace('#', '');
	return [
		parseInt(clean.slice(0, 2), 16),
		parseInt(clean.slice(2, 4), 16),
		parseInt(clean.slice(4, 6), 16),
	];
};

const toHex = (r: number, g: number, b: number): string =>
	`#${[r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;

/** Blend a solid color toward background — avoids translucent alpha smears on inactive edges. */
export const mixHex = (fg: string, bg: string, amount: number): string => {
	const [r1, g1, b1] = parseHex(fg);
	const [r2, g2, b2] = parseHex(bg);
	const t = Math.max(0, Math.min(1, amount));
	return toHex(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t);
};

const DARK_BG = '#0a0a0b';
const LIGHT_BG = '#f2f0eb';

export const PALETTES: Record<Polarity, Palette> = {
	dark: {
		bg: DARK_BG,
		planeFill: '#111113',
		planeEdge: '#2c2c30',
		grid: '#1d1d21',
		gridAxis: '#34343a',
		rail: '#4a4a4e',
		railMuted: '#252528',
		credit: '#a8a49c',
		creditFill: '#1a1a1d',
		creditMuted: mixHex('#a8a49c', DARK_BG, 0.58),
		secured: '#2fa26f',
		securedTop: '#4ec08d',
		securedSide: '#1f7a52',
		securedMuted: mixHex('#2fa26f', DARK_BG, 0.55),
		owedFill: '#1f1e1c',
		owedStroke: '#b9b4aa',
		owedMuted: mixHex('#b9b4aa', DARK_BG, 0.58),
		holdFill: '#2a2926',
		holdStroke: '#e6e2da',
		debt: '#bf3f28',
		debtTop: '#db5c44',
		debtSide: '#8c2b19',
		debtMuted: mixHex('#bf3f28', DARK_BG, 0.45),
		strap: '#f7f7f5',
		strapEdge: DARK_BG,
		nodeFill: '#141416',
		nodeFillHub: '#f5f5f3',
		nodeStroke: '#f5f5f3',
		nodeCore: DARK_BG,
		ink: '#f5f5f3',
		muted: '#9b9b96',
		ring: '#d6d6d0',
		labelBg: 'rgba(10,10,11,0.82)',
		tickEmpty: '#505056',
	},
	light: {
		bg: LIGHT_BG,
		planeFill: '#e9e6e0',
		planeEdge: '#c8c4bc',
		grid: '#dcd9d2',
		gridAxis: '#bab6ae',
		rail: '#9a968e',
		railMuted: '#c8c4bc',
		credit: '#6d6a62',
		creditFill: '#fbfaf7',
		creditMuted: mixHex('#6d6a62', LIGHT_BG, 0.58),
		secured: '#2fa26f',
		securedTop: '#52c491',
		securedSide: '#217852',
		securedMuted: mixHex('#2fa26f', LIGHT_BG, 0.52),
		owedFill: '#f7f5f0',
		owedStroke: '#59554d',
		owedMuted: mixHex('#59554d', LIGHT_BG, 0.58),
		holdFill: '#e3e0d8',
		holdStroke: '#1a1b1d',
		debt: '#bf3f28',
		debtTop: '#dc5d45',
		debtSide: '#8a2b1a',
		debtMuted: mixHex('#bf3f28', LIGHT_BG, 0.45),
		strap: '#141517',
		strapEdge: '#fffefb',
		nodeFill: '#fffefb',
		nodeFillHub: '#161719',
		nodeStroke: '#161719',
		nodeCore: '#fffefb',
		ink: '#161719',
		muted: '#66635c',
		ring: '#2a2b2e',
		labelBg: 'rgba(242,240,235,0.86)',
		tickEmpty: '#b5b1a8',
	},
};
