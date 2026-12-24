import { isRecord } from '@xln/core/support/boundary-guards';
import { create } from 'zustand';
import { getEmbeddedEnv } from './adapter';
import { appointProtection, defendedReceipts, mergeProtection, REAPPOINT, type ProtectionReceipt } from './protection';
import { activeTowers } from './recovery';
import { useApp } from './store';
import { peekXLN } from './xln-loader';

/**
 * The appointments of each wallet outlive a reload, so the unlocked wallet goes on renewing what the person
 * switched on. They hold public receipts only: neither a seed nor a Runtime reference belongs here.
 */
const KEY = 'xln-ui-protection:';

function isReceipt(value: unknown): value is ProtectionReceipt {
  if (!isRecord(value)) return false;
  const receipt = value['receipt'];
  return isRecord(receipt) &&
    [value['url'], value['entityId'], value['counterparty'], value['proofHash'], value['authority'],
      receipt['lookupKey'], receipt['bundleHash']].every(item => typeof item === 'string') &&
    [value['proofNonce'], value['windowSeconds'], receipt['height'], receipt['expiresAt']]
      .every(item => Number.isSafeInteger(item)) &&
    [value['automaticResponseEnabled'], value['proposerIsLeft'], value['ended']].every(item => typeof item === 'boolean');
}

function readReceipts(vaultId: string): ProtectionReceipt[] {
  const saved: unknown = JSON.parse(localStorage.getItem(KEY + vaultId) ?? '[]');
  if (!Array.isArray(saved) || !saved.every(isReceipt)) throw new Error('PROTECTION_RECORD_INVALID');
  return saved;
}
const saveReceipts = (vaultId: string, receipts: readonly ProtectionReceipt[]): void =>
  localStorage.setItem(KEY + vaultId, JSON.stringify(receipts));
export const forgetProtection = (vaultId: string): void => localStorage.removeItem(KEY + vaultId);

type Session = {
  scope: string;
  busy: boolean;
  height: number;
  checkedAt: number;
  receipts: ProtectionReceipt[];
  /** What the last appointment by the person could not do. */
  errors: string[];
  /** Towers and nodes that the last renewal did not reach. The timer tries them again. */
  retrying: string[];
};
const empty: Session = { scope: '', busy: false, height: 0, checkedAt: 0, receipts: [], errors: [], retrying: [] };
export const useProtection = create<Session>(() => empty);

export const stopProtection = (): void => useProtection.setState(empty, true);

function currentScope(): string {
  const { activeVaultId, sessionSeeds } = useApp.getState();
  const env = getEmbeddedEnv();
  return activeVaultId && sessionSeeds[activeVaultId] && env?.runtimeId
    ? JSON.stringify([activeVaultId, env.runtimeId, activeTowers(activeVaultId)])
    : '';
}

/** Continue with the saved appointments. Removing a tower withdraws the consent given for it. */
function load(scope: string): Session {
  const vaultId = useApp.getState().activeVaultId;
  if (!scope || !vaultId) return empty;
  try {
    const towers = activeTowers(vaultId);
    const saved = readReceipts(vaultId);
    const receipts = saved.filter(row => towers.includes(row.url));
    if (receipts.length < saved.length) saveReceipts(vaultId, receipts);
    return { ...empty, scope, receipts };
  } catch (error) {
    // A new appointment replaces the unreadable record.
    return { ...empty, scope, errors: [REAPPOINT, error instanceof Error ? error.message : String(error)] };
  }
}

export function checkProtectionScope(): void {
  const scope = currentScope();
  if (useProtection.getState().scope !== scope) useProtection.setState(load(scope), true);
}

/** Only the button passes a tower list. A timer can refresh verified pairs, never create a grant. */
export async function syncProtection(requested?: { towers: string[]; accounts: string[] }): Promise<void> {
  checkProtectionScope();
  const previous = useProtection.getState();
  const { activeVaultId, sessionSeeds } = useApp.getState();
  const seed = activeVaultId && sessionSeeds[activeVaultId];
  const env = getEmbeddedEnv();
  const xln = peekXLN();
  if (previous.busy || !activeVaultId || !seed || !env || !xln) return;
  if (requested && JSON.stringify(requested.towers) !== JSON.stringify(activeTowers(activeVaultId))) {
    useProtection.setState({ ...previous, errors: [REAPPOINT] }, true);
    return;
  }
  const height = env.state.height;
  if (!requested && previous.height === height && Date.now() - previous.checkedAt < 30_000) return;
  const defended = defendedReceipts(env, previous.receipts);
  const prior = defended.filter(row => !row.ended);
  if (!requested && !prior.length && defended.length === previous.receipts.length) return;
  const towers = requested?.towers ?? [...new Set(prior.map(row => row.url))];
  const consent = requested ? { accounts: requested.accounts } : { prior };
  const job: Session = { ...previous, busy: true };
  useProtection.setState(job, true);
  const { scope } = job;
  const current = () => useProtection.getState() === job && scope === currentScope() && getEmbeddedEnv() === env;
  const cancel = new AbortController();
  const unsubscribe = useProtection.subscribe(next => { if (next !== job) cancel.abort(); });
  const checked = (receipts: ProtectionReceipt[], errors: string[]): Session => ({
    ...previous, height, checkedAt: Date.now(), receipts,
    ...(requested ? { errors, retrying: [] } : { retrying: errors }),
  });
  try {
    const result = await appointProtection(xln, env, seed, towers, current, consent, cancel.signal);
    if (!current()) return;
    const next = checked(mergeProtection(defended, result, requested?.accounts), result.errors);
    saveReceipts(activeVaultId, next.receipts);
    useProtection.setState(next, true);
  } catch (error) {
    if (current()) useProtection.setState(checked(defended, [error instanceof Error ? error.message : String(error)]), true);
  } finally {
    unsubscribe();
    // The Runtime or the towers changed during the run. The next one starts from the saved appointments.
    if (useProtection.getState() === job) useProtection.setState(load(currentScope()), true);
  }
}
