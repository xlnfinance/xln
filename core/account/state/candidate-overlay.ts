/** One isolated Account transition draft over the current live replica. */

import type { AccountReplica } from '../../types/account';
import { toStateHash, type StateHash } from '../../protocol/hashes';
import { computeAccountStateRoot } from '../commitment/state-root';
import { createStructuredLogger } from '../../support/logger';
import {
  beginAccountStateDraft,
  discardAccountStateDraft,
  prepareAccountStateDraft,
  type AccountDraftReplica,
  type AccountStateDraftOwner,
} from './account-state-draft';

export type AccountTransitionCommit = Readonly<{
  account: AccountReplica;
  accountStateRoot: StateHash;
}>;

type OverlayStatus = 'active' | 'committed' | 'discarded';
export class AccountTransitionOverlay {
  readonly lifecycle: { status: OverlayStatus };
  readonly stateDraft: AccountStateDraftOwner;

  constructor(readonly base: AccountReplica) {
    this.lifecycle = { status: 'active' };
    this.stateDraft = beginAccountStateDraft(base);
  }
}

const requireActive = (overlay: AccountTransitionOverlay): void => {
  if (overlay.lifecycle.status !== 'active') {
    throw new Error(`ACCOUNT_TRANSITION_OVERLAY_NOT_ACTIVE:${overlay.lifecycle.status}`);
  }
};

const overlayLog = createStructuredLogger('account.overlay');

// The former content-derived transition key was never read by a cache. It
// hashed the complete Account root plus caller metadata for every draft and
// duplicated the only root that matters: the prepared post-transition root.
// Static Patricia paths already identify persisted Account nodes; overlays are
// ephemeral isolation boundaries and must not invent a second identity layer.
export const beginAccountTransition = (base: AccountReplica): AccountTransitionOverlay =>
  new AccountTransitionOverlay(base);

export const accountTransitionView = (overlay: AccountTransitionOverlay): AccountDraftReplica => {
  requireActive(overlay);
  return overlay.stateDraft.draft;
};

export const commitAccountTransition = (
  overlay: AccountTransitionOverlay,
  source = 'unspecified',
): AccountTransitionCommit => {
  requireActive(overlay);
  const account = prepareAccountStateDraft(overlay.stateDraft);
  // Compute the signed financial root exactly once at the transition boundary.
  // Callers propagate this value through validation/publish instead of walking
  // the same Patricia branches again after a field-for-field overlay fold.
  const accountStateRoot = toStateHash(computeAccountStateRoot(
    account.state,
    undefined,
    `transitionCommit.${source}`,
  ));
  overlay.lifecycle.status = 'committed';
  overlayLog.debug('overlay.prepared', {
    from: account.proofHeader.fromEntity.slice(-8),
    to: account.proofHeader.toEntity.slice(-8),
  });
  return { account, accountStateRoot };
};

/**
 * Bilateral money, proofs, and dispute lifecycle fold into `live`.
 * Frame coordination stays on the live replica until ACK/accept installs it.
 */
export const ACCOUNT_LIVE_ENVELOPE: ReadonlySet<keyof AccountReplica> = new Set<keyof AccountReplica>([
  'mempool',
  'currentFrame',
  'currentHeight',
  'pendingFrame',
  'pendingAccountInput',
  'lastOutboundAckFrame',
  'currentFrameHanko',
  'counterpartyFrameHanko',
  'rollbackCount',
  'lastRollbackFrameHash',
  'boardHankoRefreshMigration',
  'counterpartyBoardHankoRefresh',
  'publicPinned',
]);

/** Makes the own fields of `live` equal to those of `prepared`, except the kept ones. */
const syncReplicaFields = (
  live: AccountReplica,
  prepared: AccountReplica,
  failure: string,
  kept?: ReadonlySet<keyof AccountReplica>,
): void => {
  const remove = (key: keyof AccountReplica): void => {
    if (Object.hasOwn(live, key) && !Reflect.deleteProperty(live, key)) throw new Error(`${failure}:${key}`);
  };
  // The union of both key sets, without materializing it. Every published
  // Account allocated a Set of ~20 keys here, and under cutover this runs once
  // per touched Account per wave. `Object.keys` snapshots, so deleting from
  // `live` while walking its own keys is safe.
  for (const key of Object.keys(prepared) as (keyof AccountReplica)[]) {
    if (kept?.has(key)) continue;
    const value = prepared[key];
    if (value === undefined) remove(key);
    else if (!Reflect.set(live, key, value)) throw new Error(`${failure}:${key}`);
  }
  for (const key of Object.keys(live) as (keyof AccountReplica)[]) {
    if (!kept?.has(key) && !Object.hasOwn(prepared, key)) remove(key);
  }
};

export const publishAccountOverlay = (live: AccountReplica, prepared: AccountReplica): void => {
  syncReplicaFields(live, prepared, 'ACCOUNT_OVERLAY_PUBLISH_FAILED', ACCOUNT_LIVE_ENVELOPE);
  overlayLog.debug('overlay.folded', {
    from: live.proofHeader.fromEntity.slice(-8),
    to: live.proofHeader.toEntity.slice(-8),
    height: live.currentHeight,
    pending: Boolean(live.pendingFrame),
  });
};

/** Replace one authority-owned live replica, including its consensus envelope. */
export const replaceAccountReplica = (live: AccountReplica, prepared: AccountReplica): void =>
  syncReplicaFields(live, prepared, 'ACCOUNT_REPLICA_REPLACE_FAILED');

/** Consume the overlay and fold it into `live`. Proposal hashing must not call this. */
export const publishAccountTransition = (
  live: AccountReplica,
  overlay: AccountTransitionOverlay,
  source = 'unspecified',
): AccountTransitionCommit => {
  const { account, accountStateRoot } = commitAccountTransition(overlay, source);
  publishAccountOverlay(live, account);
  return { account: live, accountStateRoot };
};

export const discardAccountTransition = (overlay: AccountTransitionOverlay): void => {
  if (overlay.lifecycle.status === 'discarded') return;
  if (overlay.lifecycle.status === 'committed') throw new Error('ACCOUNT_TRANSITION_ALREADY_COMMITTED');
  discardAccountStateDraft(overlay.stateDraft);
  overlay.lifecycle.status = 'discarded';
};

/** For `finally`: a transition that did not commit leaves nothing behind. */
export const discardUncommittedTransition = (overlay: AccountTransitionOverlay): void => {
  if (overlay.lifecycle.status === 'active') discardAccountTransition(overlay);
};
