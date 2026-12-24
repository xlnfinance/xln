import { isRecord } from '@xln/core/support/boundary-guards';
import type { VaultMeta } from '../runtime/store';
import type { WalletView } from '../runtime/views';

/** What the restored wallet is compared with. It holds no key and no secret, and it is dropped after the comparison. */
export type WalletNote = {
  kind: VaultMeta['kind'];
  level?: VaultMeta['brainvault'];
  /** The watchtower that had confirmed the newest state. */
  tower: string;
  usd: number;
  accounts: Record<string, { height: number; root: string }>;
  reserves: Record<string, string>;
};

export const isWalletNote = (value: unknown): value is WalletNote =>
  isRecord(value) && typeof value['kind'] === 'string' && typeof value['tower'] === 'string' && typeof value['usd'] === 'number' &&
  isRecord(value['accounts']) && Object.values(value['accounts']).every(account => isRecord(account) && Number.isSafeInteger(account['height']) && typeof account['root'] === 'string') &&
  isRecord(value['reserves']) && Object.values(value['reserves']).every(amount => typeof amount === 'string' && /^\d+$/.test(amount));

/** Dollars in Accounts and Reserve. The money at the person's own address needs no backup. */
export const keptUsd = ({ usd }: WalletView): number => usd.net - usd.onchain;
const accountsOf = (wallet: WalletView): WalletNote['accounts'] => Object.fromEntries(wallet.accounts.map(({ counterpartyId, doc }) =>
  [counterpartyId, { height: doc.currentHeight, root: String(doc.currentFrame.accountStateRoot) }]));
const reservesOf = (wallet: WalletView): WalletNote['reserves'] =>
  Object.fromEntries(wallet.reserves.filter(row => row.amount > 0n).map(row => [String(row.tokenId), String(row.amount)]));

export const noteOf = (wallet: WalletView, vault: VaultMeta, tower: string): WalletNote => ({
  kind: vault.kind, ...(vault.brainvault ? { level: vault.brainvault } : {}), tower, usd: keptUsd(wallet), accounts: accountsOf(wallet), reserves: reservesOf(wallet),
});

/** Every Account has the state that both sides had signed, or one that grew out of it since, and the Reserve is the same. */
export function cameBack(note: WalletNote, wallet: WalletView): boolean {
  const accounts = accountsOf(wallet);
  const reserves = reservesOf(wallet);
  return Object.entries(note.accounts).every(([id, before]) => {
    const now = accounts[id];
    return now !== undefined && (now.height > before.height || (now.height === before.height && now.root === before.root));
  }) && [...new Set([...Object.keys(note.reserves), ...Object.keys(reserves)])].every(token => note.reserves[token] === reserves[token]);
}
