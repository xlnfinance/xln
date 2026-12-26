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
  vault: { kind: VaultKind; towers: number; backsUp: boolean; safeAt: string | undefined; hasFile: boolean } | null;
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

export type Tutorial = {
  id: 'basic' | 'advanced' | 'company-formation' | 'pro-power-user';
  title: string;
  note: string;
  steps: readonly [TourStep, ...TourStep[]];
};

export const PLACES = {
  '/': 'Home', '/manage': 'Accounts', '/activity': 'Activity', '/sovereignty': 'Security', '/batch': 'J-batch',
  '/assets': 'Assets', '/lend': 'Lending', '/ownership': 'Companies', '/settings': 'Settings',
  '/swap': 'Swap', '/desk': 'Trading desk', '/inspector': 'Inspector', '/manage/clauses': 'Clause lab', '/copilot': 'AI Copilot',
} as const;

/** The way to a screen that the navigation names: its entry, or More on a phone. Null when the person is there. */
export function wayTo(ctx: TourContext, path: keyof typeof PLACES): Pick<Guidance, 'target' | 'text'> | null {
  if (ctx.pathname === path) return null;
  const name = path.split('/').pop() || 'home';
  const label = PLACES[path];
  if (ctx.dom.has(`nav-${name}`)) return { target: `nav-${name}`, text: `Open ${label}.` };
  if (ctx.pathname === '/more' && ctx.dom.has(`manage-${name}`)) return { target: `manage-${name}`, text: `Open ${label}.` };
  if (ctx.dom.has('nav-more')) return { target: 'nav-more', text: `Open More. ${label} is there.` };
  return { target: 'back', text: `Go back, then open ${label}.` };
}

/** Home opens the flows. It has more than one layout, so the first of the controls that is on the screen counts. */
export function fromHome(ctx: TourContext, text: string, ...controls: [string, ...string[]]): Pick<Guidance, 'target' | 'text'> {
  return wayTo(ctx, '/') ?? { target: controls.find(ctx.dom.has) ?? controls[0], text };
}

/** Leads to one row of a list. Null when it is chosen already. */
export function pick(ctx: TourContext, picker: string, id: string | number, name: string): Pick<Guidance, 'target' | 'text'> | null {
  if (ctx.dom.value(picker) === String(id)) return null;
  const row = `${picker}-option@${id}`;
  return ctx.dom.has(row) ? { target: row, text: `Choose ${name}.` } : { target: picker, text: `Open this list and choose ${name}.` };
}

/** Every signature for the network costs a fee in its own coin. Null when the person has some. */
export function needGas(ctx: TourContext): Pick<Guidance, 'target' | 'text'> | null {
  if (ctx.gas !== 0n) return null;
  const way = wayTo(ctx, '/assets');
  return way ? { ...way, text: `Signing for the Jurisdiction costs a small fee. ${way.text} There you get test money for it.` }
    : { target: 'faucet-gas', text: 'Press this button yourself. Test money for Jurisdiction fees comes to your own address.' };
}

/** Operations in the J-batch, also while the network has not confirmed them yet. */
export const draftOperations = (wallet: WalletView): bigint => {
  const state = wallet.frame?.activeEntity?.core.jBatchState;
  return BigInt([state?.batch, state?.sentBatch?.batch].flatMap(batch => Object.values(batch ?? {})).filter(Array.isArray).reduce((total, rows) => total + rows.length, 0));
};

export function signOnBatch(ctx: TourContext, waiting: string): Guidance {
  if (ctx.wallet.frame?.activeEntity?.core.jBatchState?.sentBatch) return { target: '', text: 'It is sent. The network confirms it in a moment.', waiting };
  const way = wayTo(ctx, '/batch');
  if (way) return { ...way, text: `${way.text} Operations for the Jurisdiction wait there for your signature.`, waiting };
  return ctx.dom.has('batch-broadcast') && ctx.dom.ready('batch-broadcast')
    ? { target: 'batch-broadcast', text: 'Check the operation and the Jurisdiction fee. If both are right, sign yourself here.', waiting }
    : { target: '', text: 'The wallet prepares the operation. This takes a few seconds.', waiting };
}

/** The form keeps what was typed earlier, so a wrong sum is explained. Only the person changes it. Null when it is right. */
export function enter(ctx: TourContext, field: string, units: number, symbol: string, why: string): Pick<Guidance, 'target' | 'text'> | null {
  const typed = ctx.dom.value(field).trim();
  if (Number(typed) === units && typed) return null;
  return { target: field, text: `${typed ? `This field says ${typed}, which is not the sum of this lesson. ` : ''}Enter ${units} ${symbol}. ${why}` };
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
/** An amount in the token that a list of the form names. */
export const inToken = (ctx: TourContext, picker: string, units: string): string => {
  const token = Number(ctx.dom.value(picker));
  return token ? `${units} ${getTokenMeta(token).symbol}` : units;
};
export const sum = (amounts: Iterable<bigint>): bigint => [...amounts].reduce((total, amount) => total + amount, 0n);
export const happened = (ctx: TourContext, name: string, own: string): boolean =>
  ctx.events.some(event => event.name === name && String(event.data[own] ?? '').toLowerCase() === ctx.wallet.entityId);
