import { requireArray } from '../../../../protocol/boundary-validation';
import type { RuntimeRecoveryBundleV1 } from './types';

/** How far one Account or company got, and the next states that this owner signed and the others have not confirmed yet. */
type Position = { height: number; sent: readonly string[] };

type PortableReplica = {
  state: {
    core: {
      height: number;
      config: { validators: readonly unknown[] };
      jBatchState?: { entityNonce?: number; sentBatch?: { batchHash?: string } };
      entityRegistryActionState?: { confirmedNonce?: bigint | number; pending?: { actionNonce?: bigint | number } };
    };
    accounts: Iterable<readonly [string, { currentHeight: number; pendingFrame?: { stateHash: string } }]>;
  };
  bftVotedViews?: { height: number; prepare: ReadonlyMap<number, string>; commit: ReadonlyMap<number, string> };
};

const positionsIn = (bundle: RuntimeRecoveryBundleV1): Map<string, Position> => {
  const entries = requireArray(bundle.checkpoint?.['eReplicas'], 'RECOVERY_CHECKPOINT_ENTITY_REPLICAS_INVALID');
  const positions = new Map<string, Position>();
  for (const [key, { state, bftVotedViews: votes }] of entries as Array<[string, PortableReplica]>) {
    // A single owner's Entity grows by itself while the wallet idles, so its height proves nothing. Directors sign theirs.
    const shared = state.core.config.validators.length > 1;
    positions.set(key, {
      height: shared ? state.core.height : 0,
      sent: shared && votes ? [
        ...Array.from(votes.prepare, ([view, hash]) => `prepare:${view}:${hash}`),
        ...Array.from(votes.commit, ([view, hash]) => `commit:${view}:${hash}`),
      ] : [],
    });
    // Track single-owner on-chain J-batch and EntityRegistry action progress so
    // stale backups cannot silently overwrite pending or confirmed nonces (W1-33 F1).
    const jBatch = state.core.jBatchState;
    if (jBatch) {
      positions.set(`${key}/jbatch`, {
        height: Number(jBatch.entityNonce ?? 0),
        sent: jBatch.sentBatch?.batchHash ? [String(jBatch.sentBatch.batchHash)] : [],
      });
    }
    const registry = state.core.entityRegistryActionState;
    if (registry) {
      positions.set(`${key}/registry`, {
        height: Number(registry.confirmedNonce ?? 0),
        sent: registry.pending?.actionNonce !== undefined ? [String(registry.pending.actionNonce)] : [],
      });
    }
    for (const [counterpartyId, account] of state.accounts) {
      positions.set(`${key}/${counterpartyId}`, {
        height: account.currentHeight,
        sent: account.pendingFrame ? [account.pendingFrame.stateHash] : [],
      });
    }
  }
  return positions;
};

/**
 * A state never drops an Account, not even a closed one, so a side that lacks it never had it and is behind there.
 * At equal height the holder of a sent state is ahead: the other side may have accepted it already, and only its
 * holder can repeat it.
 */
const isAhead = (one: Map<string, Position>, other: Map<string, Position>): boolean =>
  [...one].some(([key, { height, sent }]) => {
    const there = other.get(key);
    if (!there || height !== there.height) return !there || height > there.height;
    return sent.some(hash => !there.sent.includes(hash));
  });

/** `covered`: the copy holds nothing that this state lacks. `newer`: only the copy went on. `split`: each one did. */
export type CopyStanding = 'covered' | 'newer' | 'split';

/** Runtime heights prove nothing between two devices, so only signed positions decide which state may replace the other. */
export const compareWithCopy = (copy: RuntimeRecoveryBundleV1, here: RuntimeRecoveryBundleV1): CopyStanding => {
  const [there, own] = [positionsIn(copy), positionsIn(here)];
  if (!isAhead(there, own)) return 'covered';
  return isAhead(own, there) ? 'split' : 'newer';
};
