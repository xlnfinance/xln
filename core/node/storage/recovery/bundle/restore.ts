import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { CheckpointRestoreOptions, DecodedCheckpointSnapshot } from '../checkpoint';
import type { Profile } from '../../../../entity/profile';
import type { PersistedFrameJournal } from '../../types';
import { holdRestoredSeats } from '../../../../entity/consensus/authority/member-sync';
import { assertRuntimeRecoveryBundleAuthenticity } from './index';
import type { RuntimeRecoveryBundleV1 } from './types';
import { verifyPersistedFrameState } from '../verify';
import { requireRecoveryCheckpointFrame } from './checkpoint-frame';

export interface RuntimeBundleRestoreOptions extends CheckpointRestoreOptions {
  targetHeight?: number;
}

export interface RuntimeBundleRestoreDeps {
  /** In-memory decode only: no database, adapter or announcement. */
  restoreCheckpoint(snapshot: Record<string, unknown>, options: CheckpointRestoreOptions): Promise<DecodedCheckpointSnapshot>;
  activateRestoredRuntime(env: RuntimeReplica, gossipProfiles: readonly Profile[]): Promise<void>;
  replayJournals(env: RuntimeReplica, frames: PersistedFrameJournal[]): Promise<void>;
  failAfterCleanup(env: RuntimeReplica, error: unknown): Promise<never>;
}

interface RecoveryCandidate {
  snapshot: RuntimeRecoveryBundleV1;
  tail?: RuntimeRecoveryBundleV1;
  height: number;
}

const restoreRecoveryCheckpointOutbox = (
  env: RuntimeReplica,
  bundle: RuntimeRecoveryBundleV1,
): void => {
  const frame = requireRecoveryCheckpointFrame(bundle);
  if (!frame) return;
  // The owner's signature binds snapshot and tip together. Recompute the tip's
  // post-state commitment before admitting its ordered output bytes: a signed
  // snapshot from another same-height state must not authorize their delivery.
  if (!verifyPersistedFrameState(env, frame).ok) {
    throw new Error('RECOVERY_BUNDLE_CHECKPOINT_FRAME_STATE_MISMATCH');
  }
  env.pendingNetworkOutputs = structuredClone(frame.runtimeOutputs ?? []);
};

export const selectRecoveryCandidate = (bundles: RuntimeRecoveryBundleV1[], targetHeight?: number): RecoveryCandidate => {
  const snapshots = bundles.filter(bundle => (bundle.kind ?? 'snapshot') === 'snapshot');
  if (snapshots.length === 0) throw new Error('RECOVERY_BUNDLE_SNAPSHOT_REQUIRED');
  if (targetHeight !== undefined && (!Number.isSafeInteger(targetHeight) || targetHeight < 0)) {
    throw new Error(`RECOVERY_BUNDLE_TARGET_HEIGHT_INVALID:${String(targetHeight)}`);
  }

  const candidates = snapshots
    .flatMap(snapshot => {
      if (targetHeight !== undefined && snapshot.runtimeHeight > targetHeight) return [];
      const snapshotHash = String(snapshot.checkpointHash || '').toLowerCase();
      const tails = bundles
        .filter(
          bundle =>
            bundle.kind === 'journal_tail' &&
            bundle.baseRuntimeHeight === snapshot.runtimeHeight &&
            String(bundle.baseCheckpointHash || '').toLowerCase() === snapshotHash &&
            bundle.runtimeHeight > snapshot.runtimeHeight,
        )
        .filter(bundle => targetHeight === undefined || bundle.runtimeHeight >= targetHeight)
        .sort((left, right) => right.runtimeHeight - left.runtimeHeight);
      if (tails.length > 0) {
        // Keep every matching tail (not only [0]) so two divergent same-height
        // tails sharing one base snapshot still trigger conflict detection.
        return tails.map(tail => ({
          snapshot,
          tail,
          height: targetHeight ?? tail.runtimeHeight,
        }));
      }
      if (targetHeight !== undefined && snapshot.runtimeHeight < targetHeight) return [];
      return [{ snapshot, height: targetHeight ?? snapshot.runtimeHeight }];
    })
    .sort((left, right) =>
      right.height !== left.height
        ? right.height - left.height
        : right.snapshot.runtimeHeight - left.snapshot.runtimeHeight,
    );
  const candidate = candidates[0];
  if (!candidate) {
    throw new Error(`RECOVERY_BUNDLE_TARGET_HEIGHT_UNAVAILABLE:${String(targetHeight)}`);
  }
  const requiredHeight = targetHeight ?? Math.max(...bundles.map(bundle => bundle.runtimeHeight));
  if (candidate.height !== requiredHeight) {
    throw rejectFailure('RECOVERY_BUNDLE_TARGET_HEIGHT_UNAVAILABLE', `RECOVERY_BUNDLE_TARGET_HEIGHT_UNAVAILABLE:${requiredHeight}`);
  }
  const framePostStateHashAt = (entry: RecoveryCandidate, height: number): string => {
    if (height === 0) return String(entry.snapshot.checkpointHash || '').toLowerCase();
    const tailFrame = entry.tail?.frames?.find(frame => frame.height === height);
    if (tailFrame?.postStateHash) return String(tailFrame.postStateHash).toLowerCase();
    const snapFrame = entry.snapshot.frames?.find(frame => frame.height === height);
    return snapFrame?.postStateHash ? String(snapFrame.postStateHash).toLowerCase() : '';
  };
  const conflict = (height: number, detail: string) => rejectFailure(
    'RECOVERY_CONFLICTING_SNAPSHOTS_AT_HEIGHT',
    `RECOVERY_CONFLICTING_SNAPSHOTS_AT_HEIGHT:height=${height}:${detail}`,
  );
  const chosenTipHash = framePostStateHashAt(candidate, candidate.height);
  if (candidate.height > 0 && chosenTipHash.length === 0) {
    throw conflict(candidate.height, 'missing-tip-hash');
  }
  // Check both same-height equivocation and cross-height forks sharing the
  // chosen snapshot window: every competing branch tip >= snapshot.runtimeHeight
  // must match the chosen chain's postStateHash at that height.
  for (const other of candidates) {
    if (other === candidate) continue;
    const otherHash = framePostStateHashAt(other, other.height);
    if (other.height > 0 && otherHash.length === 0) {
      throw conflict(other.height, 'missing-other-tip-hash');
    }
    if (other.height === candidate.height) {
      if (otherHash !== chosenTipHash) {
        throw conflict(candidate.height, `left=${chosenTipHash}:right=${otherHash}`);
      }
      continue;
    }
    if (other.height < candidate.height && other.height >= candidate.snapshot.runtimeHeight) {
      const chosenAtOther = framePostStateHashAt(candidate, other.height);
      if (chosenAtOther.length === 0 || chosenAtOther !== otherHash) {
        throw conflict(other.height, `left=${chosenAtOther}:right=${otherHash}`);
      }
    }
  }
  return candidate;
};

const replayCandidateTail = async (
  deps: RuntimeBundleRestoreDeps,
  env: RuntimeReplica,
  candidate: RecoveryCandidate,
): Promise<void> => {
  if (!candidate.tail || candidate.height <= candidate.snapshot.runtimeHeight) return;
  await deps.replayJournals(
    env,
    (candidate.tail.frames || []).filter(frame => frame.height <= candidate.height),
  );
};

// Bundle signatures establish provenance; the checkpoint hash and journal chain then
// establish one deterministic state at the requested height. Never "best effort"
// partial replay: a mismatch closes the opened databases and aborts the import.
// A live restore starts infra (infra DB, J adapters, profiles) only after the
// tip outbox and the tail are verified, so a rejected bundle leaves nothing live.
export const restoreRuntimeFromBundles = async (
  deps: RuntimeBundleRestoreDeps,
  bundles: RuntimeRecoveryBundleV1[],
  options: RuntimeBundleRestoreOptions = {},
): Promise<RuntimeReplica> => {
  const runtimeSeed = options.runtimeSeed;
  if (!runtimeSeed) throw new Error('RECOVERY_BUNDLE_TRUSTED_SEED_REQUIRED');
  const validated = bundles.map(bundle =>
    assertRuntimeRecoveryBundleAuthenticity(bundle, runtimeSeed, options.runtimeId),
  );
  const candidate = selectRecoveryCandidate(validated, options.targetHeight);
  if (!candidate.snapshot.checkpoint) throw new Error('RECOVERY_BUNDLE_CHECKPOINT_MISSING');
  const { env, gossipProfiles } = await deps.restoreCheckpoint(candidate.snapshot.checkpoint, options);
  try {
    restoreRecoveryCheckpointOutbox(env, candidate.snapshot);
    await replayCandidateTail(deps, env, candidate);
    if (env.state.height !== candidate.height) {
      throw new Error(
        `RECOVERY_BUNDLE_TARGET_HEIGHT_MISMATCH:expected=${candidate.height}:actual=${env.state.height}`,
      );
    }
    if (!options.readOnly) {
      holdRestoredSeats(env);
      await deps.activateRestoredRuntime(env, gossipProfiles);
    }
  } catch (error) {
    if (options.readOnly) throw error;
    await deps.failAfterCleanup(env, error);
  }
  // Both restore modes retain the verified tip outbox. A live Runtime retires
  // those exact units only after its normal transport accepts them.
  return env;
};
