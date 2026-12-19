import { getEntityConfigBoardHash } from '../../../hanko/signing';
import { getCertifiedBoardNodeStore, resolveObserverCertifiedBoardRecord } from '../../../jurisdiction/machine/board-registry';
import { selectEntityTxsWithinJRangeBudget } from '../../../jurisdiction/machine/range-budget';
import type { EntityTx } from '../../../types/entity-tx';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityReplica, EntityState, EntityFrame } from '../../types';
import { selectCrossJCommitPhaseTxs } from '../../transition/cross-j-proposer-materialization';
import {
  selectEntityFrameTxByteBudgetWithMeter,
  type EntityFrameWirePrefixMeter,
} from '../frame';
import {
  verifyEntityLeaderCertificate,
  verifyEntityRelayCertificate,
} from '../leader/certificates';
import {
  getBoardHandoverFrameConfig,
  getPendingBoardHandoverConfig,
  withBoardAuthority,
} from '../authority/board-handover';

const FOUNDATION_ENTITY_ID = `0x${'0'.repeat(63)}1`;

const getSelfAuthorityTargetFromJRange = (
  tx: Extract<EntityTx, { type: 'j_event' }>,
  entityId: string,
): string | null => {
  const normalizedEntityId = entityId.toLowerCase();
  let target: string | null = null;
  for (const block of tx.data.blocks) {
    for (const event of block.events) {
      if (event.type === 'FoundationBootstrapped' && normalizedEntityId === FOUNDATION_ENTITY_ID) {
        target = event.data.boardHash.toLowerCase();
      } else if (
        (event.type === 'EntityRegistered' || event.type === 'BoardActivated') &&
        event.data.entityId.toLowerCase() === normalizedEntityId
      ) {
        target = (event.type === 'EntityRegistered' ? event.data.boardHash : event.data.newBoardHash).toLowerCase();
      }
    }
  }
  return target;
};

/** Nested Entity transactions a frame applies through the same reducers. */
const nestedEntityTxs = (tx: EntityTx): readonly EntityTx[] =>
  tx.type === 'runtimeOutput' ? tx.data.entityTxs
  : tx.type === 'entityCommand' ? tx.data.txs
  : [];

/**
 * Counterparty boards this transaction list activates.
 *
 * `BoardActivated` retires a board the counterparty may still be signing under,
 * and `resolveObserverCertifiedBoardRecord` is the only Entity-state read an
 * inbound Account row makes (`core/entity/tx/handlers/account/input-phases.ts`).
 * Activating the entity's OWN board is a different rule, isolated by the
 * self-authority branch of `selectProposableEntityTxs` below.
 */
const collectCounterpartyBoardActivations = (
  txs: readonly EntityTx[],
  entityId: string,
  activated: Set<string>,
): void => {
  for (const tx of txs) {
    if (tx.type !== 'j_event') {
      collectCounterpartyBoardActivations(nestedEntityTxs(tx), entityId, activated);
      continue;
    }
    for (const block of tx.data.blocks) {
      for (const event of block.events) {
        if (event.type !== 'BoardActivated') continue;
        const target = event.data.entityId.toLowerCase();
        if (target !== entityId) activated.add(target);
      }
    }
  }
};

const findConflictingAccountInput = (
  tx: EntityTx,
  activated: ReadonlySet<string>,
): string | null => {
  if (tx.type === 'accountInput') {
    const from = tx.data.fromEntityId.toLowerCase();
    return activated.has(from) ? from : null;
  }
  for (const nested of nestedEntityTxs(tx)) {
    const conflict = findConflictingAccountInput(nested, activated);
    if (conflict) return conflict;
  }
  return null;
};

/**
 * Forbidden frame shape: one Entity frame both activating a counterparty's
 * certified board and carrying an `accountInput` from that same counterparty.
 *
 * TypeScript applies frame transactions strictly in order with the certified J
 * range first, so the row is verified against the NEW board. Rust resolves every
 * inbound row from start-of-frame state and applies the frame's J events after
 * the whole Account ingress wave, so the same row is verified against the
 * RETIRED board. Both engines merely reject the row, on different branches, so
 * the split is silent: Account state and Entity roots fork with no error.
 * Recorded by `05a90c88e`; the shape is refused instead of reconciled.
 *
 * Signer/authority: the counterparty signs its Account frame Hanko under one
 * certified board; nonce/lineage is the Account frame height carried in the row.
 * Old state = the registered board, new state = the activated board. Adversarial
 * counterexample: a proposer that wants a peer's refresh judged against the
 * retired board packs the activation into the same frame; a validator on the
 * other engine commits the opposite verdict and neither halts.
 *
 * @returns the counterparty id that both activates a board and sends a row.
 */
export const findCounterpartyBoardActivationConflict = (
  entityId: string,
  txs: readonly EntityTx[],
): string | null => {
  const activated = new Set<string>();
  collectCounterpartyBoardActivations(txs, entityId.toLowerCase(), activated);
  if (activated.size === 0) return null;
  for (const tx of txs) {
    const conflict = findConflictingAccountInput(tx, activated);
    if (conflict) return conflict;
  }
  return null;
};

/**
 * Proposal side of the same rule: the certified J range keeps priority and the
 * counterparty's rows wait for the next frame, exactly as the self-authority
 * branch below makes a self board rotation wait out every other transaction.
 * Deferred work stays in the replica mempool unchanged.
 */
export const withoutCounterpartyBoardActivationConflicts = (
  entityId: string,
  txs: EntityTx[],
): EntityTx[] => {
  const activated = new Set<string>();
  collectCounterpartyBoardActivations(txs, entityId.toLowerCase(), activated);
  if (activated.size === 0) return txs;
  return txs.filter(tx => !findConflictingAccountInput(tx, activated));
};

export type ProposableEntityTxSelection = {
  txs: EntityTx[];
  currentAuthorityReady: boolean;
  reason?: string;
  wirePrefixMeter?: EntityFrameWirePrefixMeter;
};

const applyJRangeBudgetToSelection = (selection: ProposableEntityTxSelection): ProposableEntityTxSelection => {
  const budgeted = selectEntityTxsWithinJRangeBudget(selection.txs);
  // Bound the candidate before materializing HTLC/profile context. The later
  // combined wire meter enforces the same cap without another full encode,
  // but feeding an unbounded backlog into context fitting is substantially
  // slower than this exact early prefix selection.
  const frameBudget = selectEntityFrameTxByteBudgetWithMeter(budgeted.txs);
  const frameBudgetedTxs = frameBudget.txs;
  const deferredByFrameBytes = frameBudgetedTxs.length !== budgeted.txs.length;
  if (budgeted.deferredJRangeCount === 0 && !deferredByFrameBytes) {
    return { ...selection, txs: frameBudgetedTxs, wirePrefixMeter: frameBudget.meter };
  }
  return {
    ...selection,
    txs: frameBudgetedTxs,
    wirePrefixMeter: frameBudget.meter,
    ...(selection.reason
      ? {}
      : { reason: deferredByFrameBytes ? 'ENTITY_FRAME_BYTE_BUDGET_DEFERRED' : 'J_RANGE_FRAME_BUDGET_DEFERRED' }),
  };
};

/**
 * An anchor start replaces the genesis fold, so it applies before any queued
 * work in its frame can create the local state it refuses.
 */
const withJAnchorFirst = (txs: EntityTx[]): EntityTx[] => {
  if (!txs.some(tx => tx.type === 'j_anchor')) return txs;
  return [...txs.filter(tx => tx.type === 'j_anchor'), ...txs.filter(tx => tx.type !== 'j_anchor')];
};

/**
 * Select only transactions whose authority prerequisites are already
 * committed. Deferred work remains in the replica mempool unchanged.
 */
export const selectProposableEntityTxs = async (
  env: EntityRuntimeContext,
  state: EntityState,
  mempool: EntityTx[],
): Promise<ProposableEntityTxSelection> => {
  const configBoardHash = await getEntityConfigBoardHash(env, state.config);
  const normalizedEntityId = state.entityId.toLowerCase();
  const selfRecord = resolveObserverCertifiedBoardRecord(state, getCertifiedBoardNodeStore(env), normalizedEntityId);
  const currentAuthorityReady = configBoardHash === normalizedEntityId || selfRecord?.boardHash === configBoardHash;
  const jRanges = mempool.filter((tx): tx is Extract<EntityTx, { type: 'j_event' }> => tx.type === 'j_event');
  const selfAuthorityRanges = jRanges
    .map(tx => ({ tx, target: getSelfAuthorityTargetFromJRange(tx, normalizedEntityId) }))
    .filter((entry): entry is { tx: Extract<EntityTx, { type: 'j_event' }>; target: string } => Boolean(entry.target));
  const handovers = mempool.filter(
    (tx): tx is Extract<EntityTx, { type: 'boardHandover' }> => tx.type === 'boardHandover',
  );

  if (selfAuthorityRanges.length > 0) {
    const latestRange = selfAuthorityRanges.at(-1);
    if (!latestRange) throw new Error('SELF_BOARD_AUTHORITY_RANGE_MISSING');
    const latestTarget = latestRange.target;
    if (latestTarget !== configBoardHash) {
      if (handovers.length === 1) {
        const handover = handovers[0];
        if (!handover) throw new Error('SELF_BOARD_HANDOVER_MISSING');
        const transitionTxs: EntityTx[] = [latestRange.tx, handover];
        getBoardHandoverFrameConfig(env, state, transitionTxs);
        return {
          txs: transitionTxs,
          currentAuthorityReady: true,
          reason: 'SELF_BOARD_HANDOVER_PRIORITY',
        };
      }
      return { txs: [], currentAuthorityReady, reason: 'SELF_BOARD_CONFIG_HANDOVER_REQUIRED' };
    }
    return applyJRangeBudgetToSelection({
      txs: selfAuthorityRanges.map(entry => entry.tx),
      currentAuthorityReady,
      reason: currentAuthorityReady ? 'SELF_BOARD_ROTATION_PRIORITY' : 'SELF_BOARD_BOOTSTRAP_PRIORITY',
    });
  }
  if (handovers.length > 0) {
    return {
      txs: [],
      currentAuthorityReady,
      reason: 'SELF_BOARD_ACTIVATION_REQUIRED',
    };
  }
  if (!currentAuthorityReady) {
    return { txs: [], currentAuthorityReady: false, reason: 'SELF_BOARD_CERTIFICATION_REQUIRED' };
  }

  const proposable = withJAnchorFirst(withoutCounterpartyBoardActivationConflicts(normalizedEntityId, mempool));
  const deferredForCounterpartyBoard = proposable.length !== mempool.length;
  const phaseSelection = selectCrossJCommitPhaseTxs(proposable);
  return applyJRangeBudgetToSelection({
    txs: phaseSelection.txs,
    currentAuthorityReady: true,
    ...(deferredForCounterpartyBoard
      ? { reason: 'COUNTERPARTY_BOARD_ACTIVATION_PRIORITY' }
      : phaseSelection.deferredCrossJSetup
        ? { reason: 'CROSS_J_ACCOUNT_COMMIT_PRIORITY' }
        : {}),
  });
};

export const isSelfBoardAuthorityTransitionFrame = async (
  env: EntityRuntimeContext,
  state: EntityState,
  entityTxs: EntityTx[],
): Promise<boolean> => {
  if (getBoardHandoverFrameConfig(env, state, entityTxs)) return true;
  if (entityTxs.length === 0 || entityTxs.some(tx => tx.type !== 'j_event')) return false;
  const configBoardHash = await getEntityConfigBoardHash(env, state.config);
  if (configBoardHash === state.entityId.toLowerCase()) return false;
  const current = resolveObserverCertifiedBoardRecord(state, getCertifiedBoardNodeStore(env), state.entityId);
  if (current?.boardHash === configBoardHash) return false;
  const finalTarget = entityTxs
    .map(tx => getSelfAuthorityTargetFromJRange(tx as Extract<EntityTx, { type: 'j_event' }>, state.entityId))
    .filter((target): target is string => Boolean(target))
    .at(-1);
  return finalTarget === configBoardHash;
};

export const isHandoverLeaderCertificateValid = (
  env: EntityRuntimeContext,
  authorityState: EntityState,
  certificate: NonNullable<EntityFrame['leader']['certificate']>,
): boolean =>
  verifyEntityLeaderCertificate(env, authorityState, {
    hash: certificate.preparedFrameHash ?? '',
    leader: {
      proposerSignerId: certificate.nextLeaderId,
      view: certificate.toView,
      certificate,
    },
  } as EntityFrame);

export const resolvePendingBoardHandoverAuthorityReplica = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  extraTxs: readonly EntityTx[] = [],
): { authorityReplica: EntityReplica; handoverConfig: EntityState['config'] | null } => {
  const pendingConfig = getPendingBoardHandoverConfig(
    replica.state,
    extraTxs.length > 0 ? [...replica.mempool, ...extraTxs] : replica.mempool,
  );
  if (!pendingConfig) return { authorityReplica: replica, handoverConfig: null };
  const authorityState = withBoardAuthority(replica.state, pendingConfig);
  const cert = replica.pendingLeaderCertificate;
  if (cert && !isHandoverLeaderCertificateValid(env, authorityState, cert)) {
    const { pendingLeaderCertificate: _retired, ...withoutCert } = replica;
    return {
      authorityReplica: { ...withoutCert, state: authorityState },
      handoverConfig: pendingConfig,
    };
  }
  return { authorityReplica: { ...replica, state: authorityState }, handoverConfig: pendingConfig };
};

export const validateProposedFrameLeader = (
  env: EntityRuntimeContext,
  state: EntityState,
  frame: EntityFrame,
): boolean => {
  if (!frame.leader || typeof frame.leader.proposerSignerId !== 'string') return false;
  const handoverConfig = getBoardHandoverFrameConfig(env, state, frame.txs);
  if (handoverConfig) {
    // Handover-only envelope rules; non-handover frames proceed straight to
    // verifyEntityLeaderCertificate and verifyEntityRelayCertificate below.
    if (!Number.isSafeInteger(frame.leader.view) || frame.leader.view < 0) return false;
    const handoverLeader = handoverConfig.validators[0];
    if (frame.leader.view === 0) {
      if (
        !handoverLeader ||
        frame.leader.certificate ||
        frame.leader.proposerSignerId.toLowerCase() !== handoverLeader.toLowerCase()
      ) return false;
    } else if (!frame.leader.certificate && !frame.leader.relayCertificate) {
      return false;
    }
  }
  const authorityState = handoverConfig
    ? withBoardAuthority(state, handoverConfig, frame.height)
    : state;
  return Boolean(
    frame.leader &&
    verifyEntityLeaderCertificate(env, authorityState, frame) &&
    verifyEntityRelayCertificate(env, authorityState, frame)
  );
};
