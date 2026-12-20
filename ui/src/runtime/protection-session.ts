import { withTowerDeadline } from '@xln/core/node/storage/recovery/discovery/tower-http';
import { create } from 'zustand';
import { getEmbeddedEnv } from './adapter';
import { appointProtection, ProtectionFrameChanged, REAPPOINT, type ProtectionResult } from './protection';
import { activeTowers } from './recovery';
import { useApp } from './store';
import { peekXLN } from './xln-loader';

// Ephemeral. Neither a seed nor a Runtime reference belongs in the consent record.
type Session = ProtectionResult & { scope: string; busy: boolean; height: number; checkedAt: number };
const empty: Session = { scope: '', busy: false, height: 0, checkedAt: 0, receipts: [], errors: [] };
export const useProtection = create<Session>(() => empty);

export function stopProtection(): void {
  if (useProtection.getState().scope) useProtection.setState({ ...empty, errors: [REAPPOINT] }, true);
}

function currentScope(): string {
  const { activeVaultId, activeEntityId, sessionSeeds } = useApp.getState();
  const env = getEmbeddedEnv();
  return activeVaultId && sessionSeeds[activeVaultId] && env?.runtimeId
    ? JSON.stringify([activeVaultId, activeEntityId, env.runtimeId, activeTowers(activeVaultId)])
    : '';
}

export function checkProtectionScope(): void {
  const { scope } = useProtection.getState();
  if (scope && scope !== currentScope()) stopProtection();
}

/** Only the button passes a tower list. A timer can refresh verified pairs, never create a grant. */
export async function syncProtection(requested?: { towers: string[]; accounts: string[] }): Promise<void> {
  const previous = useProtection.getState();
  if (previous.busy || (!requested && !previous.receipts.length)) return;
  const { activeVaultId, sessionSeeds } = useApp.getState();
  const seed = activeVaultId && sessionSeeds[activeVaultId];
  const scope = currentScope();
  const env = getEmbeddedEnv();
  const xln = peekXLN();
  if (!scope || !seed || !env || !xln || (requested
    ? !requested.towers.length || JSON.stringify(requested.towers) !== JSON.stringify(activeTowers(activeVaultId))
    : scope !== previous.scope)) {
    useProtection.setState({ ...empty, errors: [REAPPOINT] }, true);
    return;
  }
  const height = env.state.height;
  if (!requested && previous.height === height && Date.now() - previous.checkedAt < 30_000) return;
  const prior = requested ? undefined : previous.receipts;
  const towers = requested?.towers ?? [...new Set(previous.receipts.map(row => row.url))];
  const consent = requested ? { accounts: requested.accounts } : { prior: previous.receipts };
  const job: Session = { ...(requested ? empty : previous), scope, busy: true };
  useProtection.setState(job, true);
  const current = () => useProtection.getState() === job && scope === currentScope() && getEmbeddedEnv() === env;
  const cancel = new AbortController();
  const unsubscribe = useProtection.subscribe(next => { if (next !== job) cancel.abort(); });
  try {
    const result = await withTowerDeadline(cancel.signal, signal =>
      appointProtection(xln, env, seed, towers, current, consent, signal), 60_000);
    if (!current()) throw new Error(REAPPOINT);
    if (prior && result.errors.length) throw new Error(result.errors.join(' · '));
    const receipts = prior ? prior.map(row => result.receipts.find(next =>
      next.url === row.url && next.authority === row.authority,
    ) ?? row) : result.receipts;
    useProtection.setState({
      scope: receipts.length ? scope : '', busy: false, height, checkedAt: Date.now(),
      receipts, errors: prior ? previous.errors : result.errors,
    }, true);
  } catch (error) {
    if (useProtection.getState() !== job) return;
    const message = error instanceof Error ? error.message : String(error);
    if (prior && current() && error instanceof ProtectionFrameChanged) {
      useProtection.setState(previous, true);
      return;
    }
    useProtection.setState({ ...empty, errors: [...new Set([message, REAPPOINT])] }, true);
    if (prior) useApp.getState().toast(REAPPOINT, 'danger', 'dispute-protection');
  } finally {
    unsubscribe();
  }
}
