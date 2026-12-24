import type { CSSProperties, ReactNode } from 'react';
import { useApp } from '../runtime/store';
import { getTokenMeta, type TokenCatalogEntry } from '../runtime/token-meta';
import { Icon } from './Icons';
import { Identicon } from './Identicon';

/**
 * Every logo is drawn here and travels with the wallet. A picture from another address would tell its owner who looks at
 * which token, and it could change after the release was checked.
 */
type Drawing = Readonly<{ back: string; art: ReactNode; ring?: boolean }>;

const line = (d: string, width = 2.2, colour = '#fff'): ReactNode => (
  <path d={d} fill="none" stroke={colour} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
);

const ether = (colour: string): ReactNode => (
  <g fill={colour}>
    <path d="M16 4.8v8.3l7 3.1z" fillOpacity=".62" />
    <path d="M16 4.8 9 16.2l7-3.1z" />
    <path d="M16 13.1v7.3l7-4.2z" fillOpacity=".3" />
    <path d="M9 16.2l7 4.2v-7.3z" fillOpacity=".62" />
    <path d="M16 21.7v5.6l7-9.8z" fillOpacity=".62" />
    <path d="M16 27.3v-5.6l-7-4.2z" />
  </g>
);

const bitcoin = (turn: number): ReactNode => (
  <g transform={`rotate(${turn} 16 16)`}>
    {line('M13.2 9.6v12.8M11 9.6h6.1a3.15 3.15 0 0 1 0 6.3h-3.9M17.4 15.9a3.25 3.25 0 0 1 0 6.5H11M14 7.2v2.2M17.2 7.2v2.2M14 22.6v2.2M17.2 22.6v2.2', 2.1)}
  </g>
);

const tron = line('M8.2 8.6 20.4 11l3.8 4.1-9.4 10.6zM8.2 8.6l8.1 7.6-1.5 9.5M16.3 16.2 20.4 11M16.3 16.2l7.9-1.1', 1.5);

/** The outline of the XLN sign, the same as in the icon of the app. */
const xln = (
  <path
    transform="translate(7.2 6.6) scale(.176)"
    fill="#fff"
    fillRule="evenodd"
    d="M50 5 100 92H0ZM50 19 41 35H59ZM37 42 27 60H73L63 42ZM23 67 13 85H87L77 67Z"
  />
);

const around = (count: number, radius: number, size: number): ReactNode =>
  Array.from({ length: count }, (_, index) => {
    const angle = (index / count) * 2 * Math.PI;
    return <circle key={`${radius}-${index}`} cx={16 + radius * Math.sin(angle)} cy={16 - radius * Math.cos(angle)} r={size} fill="#fff" />;
  });

/** The coins that the networks and the exchange list. Any other token gets its first letters. */
const COINS: Readonly<Record<string, Drawing>> = {
  USDC: {
    back: '#2775ca',
    art: line('M20 12.9c0-1.9-1.8-3-4-3s-4 1.1-4 2.9c0 4.2 8 2.2 8 6.5 0 1.9-1.8 3-4 3s-4-1.2-4-3.1M16 7.9v2M16 22.3v2M12.6 6.7a9.9 9.9 0 0 0 0 18.6M19.4 6.7a9.9 9.9 0 0 1 0 18.6', 1.9),
  },
  USDT: {
    back: '#26a17b',
    art: <>{line('M10.2 10.4h11.6M16 10.4v13.4', 3)}<ellipse cx="16" cy="16.1" rx="7.6" ry="2.1" fill="none" stroke="#fff" strokeWidth="1.3" /></>,
  },
  ETH: { back: '#627eea', art: ether('#fff') },
  WETH: { back: '#33343b', art: ether('#f3b6cf'), ring: true },
  TRX: { back: '#e5172f', art: tron },
  BTC: { back: '#f7931a', art: bitcoin(13) },
  BCH: { back: '#0ac18e', art: bitcoin(-14) },
  XLNC: { back: '#101012', art: xln, ring: true },
  SOL: {
    back: '#131318',
    ring: true,
    art: (
      <>
        <path d="M11.2 9h13l-3 3.4h-13z" fill="#19e69b" />
        <path d="M8.2 14.3h13l3 3.4h-13z" fill="#5d9bf3" />
        <path d="M11.2 19.6h13l-3 3.4h-13z" fill="#a05cf5" />
      </>
    ),
  },
  XRP: { back: '#23292f', ring: true, art: line('M8.8 9.2l4.5 4.2a4 4 0 0 0 5.4 0l4.5-4.2M8.8 22.8l4.5-4.2a4 4 0 0 1 5.4 0l4.5 4.2') },
  ZEC: { back: '#e9a91f', art: line('M11.4 11h9.2l-9.2 10h9.2M16 8v3M16 21v3') },
  DOGE: { back: '#bfa030', art: line('M13 9.6h2.8a6.4 6.4 0 0 1 0 12.8H13zM10 16h6.6') },
  XMR: { back: '#f26822', art: line('M6.6 20.4h4.2v-8.6L16 17l5.2-5.2v8.6h4.2', 2.5) },
  ADA: { back: '#0a3fbf', art: <>{around(6, 4.2, 1.75)}{around(6, 8.6, 1.15)}</> },
  XLM: { back: '#16181d', ring: true, art: line('M7.4 20.2 24.6 11.4M7.4 23.4 24.6 14.6M9.6 16.6a6.5 6.5 0 0 1 9.8-6.2M22.4 15.6a6.5 6.5 0 0 1-9.8 6.2', 1.8) },
  NEAR: { back: '#f4f4f1', ring: true, art: line('M10.8 22.2V9.8l10.4 12.4V9.8', 2.3, '#111113') },
  LTC: { back: '#345d9d', art: line('M16.9 8.6 13.2 22.4h8.2M11 18.2l8.4-3.6', 2.4) },
};

const NETWORKS: ReadonlyArray<readonly [name: RegExp, drawing: Drawing]> = [
  [/tempo/i, { back: '#0b0b0d', ring: true, art: line('M9.4 11h13.2M17.6 11 14 22', 2.7) }],
  [/tron|trc/i, COINS['TRX']!],
  [/ethereum|sepolia/i, COINS['ETH']!],
  [/xlnc/i, COINS['XLNC']!],
  // Our own test network: the XLN sign on blueprint paper, so that nobody takes it for a network with real money.
  [/testnet|local|anvil/i, { back: '#3d5a80', art: xln }],
];

/** The same id has the same two colours on every screen and in every wallet. Ids that differ in one digit lie far apart. */
function huesOf(id: string): readonly [number, number] {
  let hash = 0x811c9dc5;
  for (const char of id.toLowerCase()) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  hash = Math.imul(hash ^ (hash >>> 15), 0x85ebca6b);
  hash = (hash ^ (hash >>> 13)) >>> 0;
  // From orange to green a darkened colour turns to mud, so that part of the circle is left out.
  const first = 130 + (hash % 240);
  return [first, first + 12 + (Math.floor(hash / 240) % 28)];
}

/** Two words give two letters. One word or an id gives its first two signs, so H1 and H2 differ. */
export function initials(name: string): string {
  const words = name.replace(/^0x([0-9a-f]+).*$/i, '$1').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const [first = name || '?', second] = words;
  return (second ? `${[...first][0]}${[...second][0]}` : [...first].slice(0, 2).join('')).toUpperCase();
}

function Mark({ size, back, seed, square, ring, corner, children }: {
  size: number;
  back?: string;
  seed?: string;
  square?: boolean;
  ring?: boolean | undefined;
  corner?: ReactNode;
  children: ReactNode;
}) {
  const [from, to] = huesOf(seed ?? '');
  const style: CSSProperties & Record<`--${string}`, string | number> = {
    '--mark': `${size}px`,
    ...(back ? { background: back } : { '--from': from, '--to': to }),
  };
  return (
    <span className={`mark${square ? ' square' : ''}${ring ? ' ring' : ''}${back ? '' : ' letters'}`} style={style} aria-hidden="true">
      {children}
      {corner ? <span className="mark-corner">{corner}</span> : null}
    </span>
  );
}

const Art = ({ children }: { children: ReactNode }) => <svg viewBox="0 0 32 32">{children}</svg>;

/** A coin by its symbol, also the one that pays for network fees and has no number in the contract. */
export function CoinMark({ symbol, seed = symbol, size = 34 }: { symbol: string; seed?: string; size?: number }) {
  const coin = COINS[symbol.toUpperCase()];
  return coin
    ? <Mark size={size} back={coin.back} ring={coin.ring}><Art>{coin.art}</Art></Mark>
    : <Mark size={size} seed={seed}>{initials(symbol)}</Mark>;
}

/**
 * A token of one network. Anybody can list a token there and call it USDC, so only the first one of a name carries the
 * known sign. A later one keeps its letters and its own colour.
 */
export function TokenMark({ tokenId, size = 34, catalog }: {
  tokenId: number;
  size?: number;
  catalog?: readonly TokenCatalogEntry[] | undefined;
}) {
  const active = useApp(s => s.tokenCatalog);
  const listed = catalog ?? active;
  const { symbol } = getTokenMeta(tokenId, listed);
  const first = listed.every(token => token.tokenId >= tokenId || token.symbol.toUpperCase() !== symbol.toUpperCase());
  const seed = `token:${symbol}:${tokenId}`;
  return first
    ? <CoinMark symbol={symbol} seed={seed} size={size} />
    : <Mark size={size} seed={seed}>{initials(symbol)}</Mark>;
}

/** A person, a company or a hub: the picture of the Entity id, with its network or the hub sign in the corner. */
export function EntityMark({ id, hub = false, network }: {
  id: string;
  hub?: boolean | undefined;
  /** Where one wallet has an Entity on several networks, the corner tells them apart. */
  network?: string | undefined;
}) {
  const corner = network ? <NetworkMark name={network} size={14} />
    : hub ? <Icon name="bank" size={10} strokeWidth={2.4} /> : null;
  return (
    <span className="entity-mark">
      <Identicon id={id} />
      {corner ? <span className="mark-corner">{corner}</span> : null}
    </span>
  );
}

/** Square, so that TRON the network is never taken for TRX the coin. */
export function NetworkMark({ name, size = 34 }: { name: string; size?: number }) {
  const drawing = NETWORKS.find(([pattern]) => pattern.test(name))?.[1];
  return drawing
    ? <Mark size={size} square back={drawing.back} ring={drawing.ring}><Art>{drawing.art}</Art></Mark>
    : <Mark size={size} square seed={`network:${name}`}>{initials(name)}</Mark>;
}
