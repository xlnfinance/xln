/** One observer per sovereign Runtime, scoped to one explicitly armed HLT shard. */
import { getEntityReplicaById } from '../../../../entity/replica/replica-lookup';
import {
  requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys, requireString,
} from '../../../../protocol/boundary-validation';
import { isValidEntityId, isValidRuntimeId } from '../../../../protocol/identity';
import { safeStringify } from '../../../../protocol/serialization';
import { registerRuntimeFrameCommitCallback } from '../../../../runtime/loop/loop-environment';
import type { RuntimeInput, RuntimeReplica } from '../../../../runtime/types';
import { BoundedSameWindow, createBoundedSameProfile } from './bounded-same-window';

function readBoundedAccount(env: RuntimeReplica, trader: string, hub: string) {
  if (env.infrastructure?.stateMutationInFlight) throw new Error('HLT_BOUNDED_SAME_UNPUBLISHED');
  const account = getEntityReplicaById(env, trader)?.state.accounts.get(hub);
  if (!account || account.proofHeader.fromEntity !== trader || account.proofHeader.toEntity !== hub ||
      account.currentHeight !== account.currentFrame.height || account.currentHeight < 1) {
    throw new Error(`HLT_BOUNDED_SAME_ACCOUNT:${trader}`);
  }
  return account;
}

export function createBoundedSameHost(raw: unknown, runtimes: ReadonlyMap<string, RuntimeReplica>) {
  const body = requireBoundaryRecord(raw, 'HLT_BOUNDED_SAME_REQUEST');
  requireExactBoundaryKeys(body, ['hubEntityId', 'rounds', 'entries'], [], 'HLT_BOUNDED_SAME_REQUEST_FIELDS');
  const hub = requireString(body['hubEntityId'], 'HLT_BOUNDED_SAME_HUB');
  const rounds = requireBoundaryInteger(body['rounds'], 'HLT_BOUNDED_SAME_ROUNDS', 1);
  const entries = body['entries'];
  if (!isValidEntityId(hub) || !Array.isArray(entries) || !entries.length || entries.length !== runtimes.size ||
      rounds % 20 !== 0 || 20_000 % rounds !== 0) throw new Error('HLT_BOUNDED_SAME_CONFIGURATION');

  const profile = createBoundedSameProfile(process.env['XLN_HLT_BOUNDED_SAME_PROFILE'], runtimes.size, rounds);
  function reportProfile(status: 'complete' | 'interrupted') {
    const report = profile?.finish(status);
    if (report) console.log(`HLT_BOUNDED_SAME_PROFILE ${safeStringify(report)}`);
  }

  const windows = new Map<RuntimeReplica, BoundedSameWindow>();
  const traders = new Set<string>();
  const targets = new Map<RuntimeReplica, { trader: string; offerIds: string[] }>();
  let failure: Error | undefined;
  let armed = false;
  for (const rawEntry of entries) {
    const entry = requireBoundaryRecord(rawEntry, 'HLT_BOUNDED_SAME_ENTRY');
    requireExactBoundaryKeys(entry, ['runtimeId', 'entityId', 'offerIds'], [], 'HLT_BOUNDED_SAME_ENTRY_FIELDS');
    const runtimeId = requireString(entry['runtimeId'], 'HLT_BOUNDED_SAME_RUNTIME');
    const trader = requireString(entry['entityId'], 'HLT_BOUNDED_SAME_TRADER');
    const ids = entry['offerIds'];
    const env = runtimes.get(runtimeId);
    if (!env || !isValidRuntimeId(runtimeId) || runtimeId !== env.runtimeId || targets.has(env) ||
        !isValidEntityId(trader) || trader === hub || traders.has(trader) ||
        !Array.isArray(ids) || ids.length !== rounds) throw new Error('HLT_BOUNDED_SAME_IDENTITY');
    traders.add(trader);
    targets.set(env, { trader, offerIds: ids.map(id => requireString(id, 'HLT_BOUNDED_SAME_OFFER_ID')) });
  }

  // The first published snapshot and observer registration share one synchronous
  // turn, even if unrelated setup work is finishing on another Runtime.
  function attach(env: RuntimeReplica, trader: string, offerIds: readonly string[]): boolean {
    if (failure || windows.has(env)) return true;
    if (env.infrastructure?.stateMutationInFlight) return false;
    try {
      const initial = readBoundedAccount(env, trader, hub);
      if (initial.state.swapOffers.size || initial.mempool.some(tx => tx.type === 'swap_offer') ||
          initial.pendingFrame?.accountTxs.some(tx => tx.type === 'swap_offer')) {
        throw new Error('HLT_BOUNDED_SAME_DIRTY_START');
      }
      const window = new BoundedSameWindow(
        trader, hub, offerIds, initial.currentFrame, initial.pendingFrame, profile?.account(),
      );
      windows.set(env, window);
      registerRuntimeFrameCommitCallback(env, () => {
        if (failure) return;
        try {
          const account = readBoundedAccount(env, trader, hub);
          window.committed(
            account.currentFrame, account.pendingFrame, account.lastOutboundAckFrame, account.state.swapOffers.keys(),
          );
        } catch (cause) {
          // Runtime notifications isolate observers. Latch failures for both
          // the next host admission and the mandatory bilateral readback.
          failure = cause instanceof Error ? cause : new Error(String(cause));
          reportProfile('interrupted');
        }
      });
    } catch (cause) {
      failure = cause instanceof Error ? cause : new Error(String(cause));
    }
    return true;
  }

  async function arm(wait: (env: RuntimeReplica, ready: () => boolean, timeoutMs: number) => Promise<boolean>) {
    const ready = await Promise.all([...targets].map(([env, { trader, offerIds }]) =>
      wait(env, () => attach(env, trader, offerIds), 1_000)));
    if (failure) throw failure;
    if (ready.includes(false) || windows.size !== runtimes.size) throw new Error('HLT_BOUNDED_SAME_BASELINE_TIMEOUT');
    armed = true;
  }

  function reserve(batch: Readonly<{
    waitForCommit: boolean; entries: readonly Readonly<{ env: RuntimeReplica; input: RuntimeInput }>[];
  }>) {
    if (failure) throw failure;
    try {
      if (!armed || batch.waitForCommit) throw new Error('HLT_BOUNDED_SAME_UNEXPECTED_SETUP');
      // The authenticated batch decoder already rejected duplicate Runtime IDs.
      const staged = batch.entries.map(({ env, input }) => {
        const window = windows.get(env);
        if (!window) throw new Error('HLT_BOUNDED_SAME_RUNTIME_MISSING');
        return window.stage(input);
      });
      for (const admit of staged) admit();
    } catch (cause) {
      failure = cause instanceof Error ? cause : new Error(String(cause));
      reportProfile('interrupted');
      throw failure;
    }
  }

  function assertHealthy(hubEntityId: string) {
    if (failure) throw failure;
    if (!armed || hub !== hubEntityId) throw new Error('HLT_BOUNDED_SAME_HUB_MISMATCH');
  }

  function assertComplete(hubEntityId: string) {
    assertHealthy(hubEntityId);
    for (const window of windows.values()) window.assertComplete();
    reportProfile('complete');
  }

  return { rounds, arm, reserve, assertHealthy, assertComplete, reportProfile };
}
