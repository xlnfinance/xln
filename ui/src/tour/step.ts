import { walletMoney } from '../runtime/money-asset';
import { getTokenMeta } from '../runtime/token-meta';
import type { VaultKind } from '../runtime/store';
import type { AccountView, WalletView } from '../runtime/views';
import type { WalletNote } from './wallet-note';

/** One committed record of this wallet, from the same journal as its receipts. */
export type TourEvent = { height: number; name: string; data: Record<string, unknown> };

export type TourContext = {
  wallet: WalletView;
  pathname: string;
  /** The hub chosen with the wallet is still being connected. */
  openingHub: boolean;
  /** Committed since the step was opened, also before a reload. */
  events: readonly TourEvent[];
  /** What `measure` said when the step was opened. */
  before: bigint;
  /** The coin for network fees in the person's own address; null while it is unknown. */
  gas: bigint | null;
  /** The key of this wallet on this device; null after the person has forgotten it. `safeAt` names a watchtower with the newest state. */
  vault: { kind: VaultKind; towers: number; backsUp: boolean; safeAt: string | undefined } | null;
  note: WalletNote | undefined;
  passed(step: string): boolean;
  dom: { has(id: string): boolean; value(id: string): string; text(id: string): string; expanded(id: string): boolean; pressed(id: string): boolean; ready(id: string): boolean };
};

export type Guidance = {
  /** The control to press next; empty while there is nothing to press. */
  target: string;
  text: string;
  /** What the step waits for. A step without it is only read, and the person goes on with Next. */
  waiting?: string;
  /** The light only shows where to look: the person has nothing to press and waits. */
  look?: true;
  /** The words of Next where going on is a statement of the person. */
  confirm?: string;
};

export type TourStep = {
  id: string;
  chapter: string;
  title: string;
  /** Target and words are one decision, so neither can lag behind the other. */
  guide(ctx: TourContext): Guidance;
  /** Under More: what goes where. */
  more(ctx: TourContext): string;
  /** True only when the wallet has recorded the result. */
  done?(ctx: TourContext): boolean;
  /** A figure kept from the opening of the step, for `done` to compare with. */
  measure?(wallet: WalletView): bigint;
  /** Said once the step is done, above the words of the next one. */
  result?(ctx: TourContext): string;
  /** Why the step cannot be done now. */
  hurdle?(ctx: TourContext): string;
  /** Skipping one step of a group skips the rest of it: they make no sense alone. */
  group?: string;
  /** The state of the wallet is noted while this step is open, for a later comparison. */
  keepsNote?: true;
};

export type Tutorial = { id: 'basic' | 'advanced'; title: string; note: string; steps: readonly [TourStep, ...TourStep[]] };

export const PLACES = {
  '/': 'Home', '/manage': 'Accounts', '/activity': 'Activity', '/sovereignty': 'Security', '/batch': 'J-batch',
  '/assets': 'Assets', '/lend': 'Lending', '/ownership': 'Companies', '/settings': 'Settings',
} as const;

/** The way to a screen that the navigation names: its entry, or More on a phone. Null when the person is there. */
export function wayTo(ctx: TourContext, path: keyof typeof PLACES): Pick<Guidance, 'target' | 'text'> | null {
  if (ctx.pathname === path) return null;
  const name = path.slice(1) || 'home';
  const label = PLACES[path];
  if (ctx.dom.has(`nav-${name}`)) return { target: `nav-${name}`, text: `Open ${label}.` };
  if (ctx.pathname === '/more' && ctx.dom.has(`manage-${name}`)) return { target: `manage-${name}`, text: `Open ${label}.` };
  if (ctx.dom.has('nav-more')) return { target: 'nav-more', text: `Press More. ${label} is there.` };
  return { target: 'back', text: `Go back, then open ${label}.` };
}

/** Home opens the flows. It has more than one layout, so the first of the controls that is on the screen counts. */
export function fromHome(ctx: TourContext, text: string, ...controls: [string, ...string[]]): Pick<Guidance, 'target' | 'text'> {
  return wayTo(ctx, '/') ?? { target: controls.find(ctx.dom.has) ?? controls[0], text };
}

export const empty = (ctx: TourContext, field: string): boolean => !ctx.dom.value(field).trim();
export const hubAccount = (wallet: WalletView): AccountView | undefined =>
  wallet.accounts.find(account => account.isHub && account.dispute === 'none' && account.frameHeight > 0);
export const hubName = (ctx: TourContext): string => hubAccount(ctx.wallet)?.label ?? 'your hub';
/** An amount in the money of this network. */
export const money = (ctx: TourContext, amount: number): string => {
  const token = walletMoney(ctx.wallet);
  return token ? `${amount} ${getTokenMeta(token.tokenId).symbol}` : String(amount);
};
export const sum = (amounts: Iterable<bigint>): bigint => [...amounts].reduce((total, amount) => total + amount, 0n);
export const happened = (ctx: TourContext, name: string, own: string): boolean =>
  ctx.events.some(event => event.name === name && String(event.data[own] ?? '').toLowerCase() === ctx.wallet.entityId);
