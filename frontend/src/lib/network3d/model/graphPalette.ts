/**
 * The network is drawn as a white scale model on a table. Only money has a colour: green is
 * secured money and nothing else, red is a dispute or a debt and nothing else.
 */
export const GRAPH_PALETTE = {
  paper: 0xe7e3db,
  model: 0xfffefb,
  rail: 0xb3aea3,
  credit: 0x7d7970,
  ink: 0x1f2124,
  quiet: 0x5f5c55,
  secured: 0x2fa26f,
  securedText: 0x1c6e49,
  debt: 0xbf3f28,
  debtText: 0xa5331f,
} as const;

export type GraphColor = (typeof GRAPH_PALETTE)[keyof typeof GRAPH_PALETTE];

export const cssColor = (color: number): string => `#${color.toString(16).padStart(6, '0')}`;

/** The palette for the words and controls around the model, as CSS custom properties. */
export const PAPER_STYLE = Object.entries(GRAPH_PALETTE).map(([name, color]) => `--${name}:${cssColor(color)}`).join(';');

/** The same parts drawn flat, for the legend and the account table. */
export const FLAT_MONEY = {
  collateral: 'background:var(--secured)',
  creditInUse: 'background:repeating-linear-gradient(135deg,var(--credit) 0 1.5px,var(--model) 1.5px 4.5px)',
  creditRoom: 'box-shadow:inset 0 0 0 1.5px var(--credit)',
  onHold: 'background:var(--model);box-shadow:inset 0 0 0 1.5px var(--credit),0 6px 0 -4px var(--rail)',
  netPosition: 'background:var(--ink)',
  dispute: 'box-shadow:inset 0 0 0 2px var(--debt)',
  onchainDebt: 'background:var(--debt)',
} as const;
