import type {
  AccountBoardHankoRefreshMigration,
  AccountDisputeHanko,
  AccountInput,
  AccountReplica,
} from '../../../types/account';
import type { EntityOutput, EntityState, HashToSign } from '../../types';
import type { EntityTx } from '../../../types/entity-tx';
import type { CertifiedBoardNodeStore } from '../../../types/entity-board-registry';
import { resolveObserverCertifiedBoardRecord } from '../../../jurisdiction/machine/board-registry';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import { resolveObserverCertifiedAccountCounterpartyProposer } from '../../account/account-counterparty-route';
import { HankoValidationError } from '../../../hanko/codec';
import { buildAccountEntityOutput } from '../j-events-htlc/cross-j-outputs';
import { createStructuredLogger } from '../../../support/logger';
import { EntityAccountCandidateMap, getEntityAccountForWrite } from '../../state/persistent-account-map';
import {
  cloneIsolatedAccountInput,
  copyAccountDisputeConfig,
  copyAccountStateDomain,
} from '../../../protocol/state/account-input-clone';
import { openAccountProposal } from '../../../account/consensus/dispute/policy';
import { applyEntityAccountEnvelopeUpdate } from '../../account-envelope-update';
import type { EntityRuntimeContext } from '../../runtime-context';

type BoardActivatedEvent = Extract<JurisdictionEvent, { type: 'BoardActivated' }>;

export type BoardHankoRefreshActivation = {
  entityId: string;
  /** EntityRegistry.boardEpochs value of the certified activated board. */
  boardEpoch: number;
};

export type BoardRotationHankoRefreshDrafts = {
  outputs: EntityOutput[];
  hashesToSign: HashToSign[];
  accountMigrations: BoardRotationAccountMigration[];
  hasMore: boolean;
  retryRequired: boolean;
  nextAfterCounterpartyId: string;
};

export type BoardRotationAccountMigration = {
  counterpartyId: string;
  marker: AccountBoardHankoRefreshMigration | null;
};

type AccountHankoRefreshDraft = {
  outputs: EntityOutput[];
  hashesToSign: HashToSign[];
  marker: AccountBoardHankoRefreshMigration | null;
};

const MAX_BOARD_HANKO_REFRESHES_PER_FRAME = 32;
export const BOARD_HANKO_REFRESH_HOOK_ID = 'board-hanko-refresh';
export const BOARD_HANKO_REFRESH_RETRY_MS = 60_000;
const boardHankoRefreshLog = createStructuredLogger('entity.board-hanko-refresh');

const bytes32 = (value: string): boolean => /^0x[0-9a-f]{64}$/.test(value.toLowerCase());

const disputeHankoEvidence = (account: AccountReplica) => [
  account.currentDisputeProofHanko,
  account.counterpartyDisputeProofHanko,
  account.currentDisputeHash,
  account.counterpartyDisputeHash,
  account.currentDisputeProofBodyHash,
  account.counterpartyDisputeProofBodyHash,
  account.currentDisputeProofNonce,
  account.counterpartyDisputeProofNonce,
  account.currentDisputeProofProposerIsLeft,
  account.counterpartyDisputeProofProposerIsLeft,
];

type DisputeHankoDraft = {
  hanko?: AccountDisputeHanko;
  issue?: AccountBoardHankoRefreshMigration['reason'];
};

// Post-refusal ACKs (Audit 6.3) commit identical localBody === remoteBody with
// localNonce !== remoteNonce; peer apply_board_hanko_refresh validates our tuple
// (localHash, localBody, localNonce, localProposerIsLeft) against its counterparty_dispute.
const exactBilateralDisputeHanko = (account: AccountReplica): DisputeHankoDraft => {
  if (disputeHankoEvidence(account).every(value => value === undefined || value === '')) return {};
  const localHash = account.currentDisputeHash?.toLowerCase();
  const remoteHash = account.counterpartyDisputeHash?.toLowerCase();
  const localBody = account.currentDisputeProofBodyHash?.toLowerCase();
  const remoteBody = account.counterpartyDisputeProofBodyHash?.toLowerCase();
  const localNonce = account.currentDisputeProofNonce;
  const remoteNonce = account.counterpartyDisputeProofNonce;
  const localProposerIsLeft = account.currentDisputeProofProposerIsLeft;
  const remoteProposerIsLeft = account.counterpartyDisputeProofProposerIsLeft;
  if (
    !account.currentDisputeProofHanko ||
    !account.counterpartyDisputeProofHanko ||
    !localHash ||
    !remoteHash ||
    !localBody ||
    localBody !== remoteBody ||
    (localNonce === remoteNonce && localProposerIsLeft === remoteProposerIsLeft && localHash !== remoteHash) ||
    typeof localProposerIsLeft !== 'boolean' ||
    typeof remoteProposerIsLeft !== 'boolean'
  ) return { issue: 'bilateral-dispute-uncertified' };
  if (
    !bytes32(localHash) ||
    !bytes32(remoteHash) ||
    !bytes32(localBody) ||
    typeof localNonce !== 'number' ||
    !Number.isSafeInteger(localNonce) ||
    localNonce < 0 ||
    typeof remoteNonce !== 'number' ||
    !Number.isSafeInteger(remoteNonce) ||
    remoteNonce < 0
  ) {
    return { issue: 'certified-dispute-invalid' };
  }
  return {
    hanko: {
      hash: localHash,
      proofBodyHash: localBody,
      proofNonce: localNonce,
      proposerIsLeft: localProposerIsLeft,
    },
  };
};

const accountFrameIssue = (
  state: EntityState,
  counterpartyId: string,
  account: AccountReplica,
): AccountBoardHankoRefreshMigration['reason'] | undefined => {
  if (
    account.proofHeader.fromEntity.toLowerCase() !== state.entityId.toLowerCase() ||
    account.proofHeader.toEntity.toLowerCase() !== counterpartyId
  ) {
    return 'account-identity-invalid';
  }
  if (!account.currentFrameHanko || !account.counterpartyFrameHanko) {
    return 'bilateral-frame-uncertified';
  }
  const height = Number(account.currentHeight);
  const frameHash = String(account.currentFrame.stateHash || '').toLowerCase();
  if (!Number.isSafeInteger(height) || height !== Number(account.currentFrame.height) || !bytes32(frameHash)) {
    return 'certified-frame-invalid';
  }
  return undefined;
};

export const accountNeedsBoardHankoRefreshForActivation = (
  account: AccountReplica,
  activation: Pick<BoardHankoRefreshActivation, 'boardEpoch'>,
): boolean => {
  const marker = account.boardHankoRefreshMigration;
  if (!marker || marker.boardEpoch !== activation.boardEpoch) return false;
  if (marker.reason !== 'issued') return true;
  return marker.issuedFrameHeight !== Number(account.currentHeight) ||
    marker.issuedFrameHash?.toLowerCase() !== String(account.currentFrame.stateHash || '').toLowerCase();
};

type BoardHankoRefreshEvidence = ReadonlyArray<string | number | bigint | boolean | undefined>;

const boardHankoRefreshEvidence = (
  account: AccountReplica,
): BoardHankoRefreshEvidence => [
  account.currentHeight,
  account.currentFrame.height,
  account.currentFrame.stateHash,
  account.currentFrameHanko,
  account.counterpartyFrameHanko,
  ...disputeHankoEvidence(account),
];

/** Capture only Account bytes whose change can make a fresh board Hanko refresh possible. */
export const captureAccountBoardHankoRefreshEvidence = (
  state: Pick<EntityState, 'accounts'>,
  accountIds: ReadonlySet<string>,
): ReadonlyMap<string, BoardHankoRefreshEvidence> => {
  const evidence = new Map<string, BoardHankoRefreshEvidence>();
  for (const rawAccountId of accountIds) {
    const accountId = rawAccountId.toLowerCase();
    const account = state.accounts instanceof EntityAccountCandidateMap
      ? state.accounts.getCertifiedBase(accountId)
      : state.accounts.get(accountId);
    if (account) evidence.set(accountId, boardHankoRefreshEvidence(account));
  }
  return evidence;
};

/** A marker-only mutation must never schedule another consensus frame. */
export const accountBoardHankoRefreshEvidenceChanged = (
  previous: BoardHankoRefreshEvidence | undefined,
  current: AccountReplica,
): boolean => {
  if (!previous) return true;
  return boardHankoRefreshEvidence(current).some((value, index) => value !== previous[index]);
};

/**
 * The refresh key is the certified registry epoch, which mirrors
 * EntityRegistry.boardEpochs. Callers apply this BoardActivated event to the
 * registry first, so the certified record must already be this exact board.
 */
export const resolveBoardHankoRefreshActivation = (
  state: EntityState,
  store: CertifiedBoardNodeStore,
  event: BoardActivatedEvent,
): BoardHankoRefreshActivation => {
  const entityId = event.data.entityId.toLowerCase();
  const record = resolveObserverCertifiedBoardRecord(state, store, entityId);
  if (
    !record ||
    record.source !== 'BoardActivated' ||
    record.boardHash !== event.data.newBoardHash.toLowerCase()
  ) {
    throw new Error(`BOARD_HANKO_REFRESH_CERTIFIED_BOARD_MISMATCH:${entityId}:${record?.boardHash ?? 'missing'}`);
  }
  if (!Number.isSafeInteger(record.boardEpoch) || record.boardEpoch < 1) {
    throw new Error(`BOARD_HANKO_REFRESH_BOARD_EPOCH_INVALID:${entityId}:${String(record.boardEpoch)}`);
  }
  return { entityId, boardEpoch: record.boardEpoch };
};

export const markBoardRotationHankoRefreshesPending = (
  env: EntityRuntimeContext,
  state: EntityState,
  activation: BoardHankoRefreshActivation,
): { activation: BoardHankoRefreshActivation; dirtyAccounts: string[] } => {
  if (activation.entityId !== state.entityId.toLowerCase()) return { activation, dirtyAccounts: [] };
  const dirtyAccounts: string[] = [];
  for (const rawCounterpartyId of state.accounts.keys()) {
    const account = getEntityAccountForWrite(state.accounts, rawCounterpartyId);
    if (!account) continue;
    const counterpartyId = rawCounterpartyId.toLowerCase();
    // An Account that never opened has nothing to sign again.
    const migration = Number(account.currentHeight) >= 1 || openAccountProposal(account)
      ? { boardEpoch: activation.boardEpoch, reason: 'pending' as const }
      : undefined;
    if (!migration && !account.boardHankoRefreshMigration) continue;
    applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, {
      type: 'replaceBoardHankoRefreshMigration',
      ...(migration ? { migration } : {}),
    });
    dirtyAccounts.push(counterpartyId);
  }
  return { activation, dirtyAccounts: dirtyAccounts.sort() };
};

/** Nothing is sent when the peer's signer is not known: transport discovery may find it later. */
const resolveRefreshSigner = (
  state: EntityState,
  store: CertifiedBoardNodeStore,
  counterpartyId: string,
  account: AccountReplica,
): string | undefined => {
  let reason = account.counterpartyFrameHanko ? 'proposer-unresolved' : 'counterparty-frame-hanko-missing';
  try {
    const signerId = resolveObserverCertifiedAccountCounterpartyProposer(store, state, account, counterpartyId);
    if (signerId) return signerId;
  } catch (error) {
    // An absent/non-authoritative bilateral witness is retryable. Corrupt
    // Account identity, frame hashes, or certified Patricia nodes remain loud.
    if (!(error instanceof HankoValidationError)) throw error;
    reason = error.message;
  }
  boardHankoRefreshLog.warn('route.unavailable', { counterpartyId, reason });
  return undefined;
};

const refreshInput = (
  { fromEntityId, toEntityId, domain, disputeConfig }:
    Pick<AccountInput, 'fromEntityId' | 'toEntityId' | 'domain' | 'disputeConfig'>,
  boardHankoRefresh: Extract<AccountInput, { kind: 'board_hanko_refresh' }>['boardHankoRefresh'],
): EntityTx => ({
  type: 'accountInput',
  data: {
    kind: 'board_hanko_refresh',
    fromEntityId,
    toEntityId,
    domain: copyAccountStateDomain(domain),
    disputeConfig: copyAccountDisputeConfig(disputeConfig),
    boardHankoRefresh,
  },
});

const unsent = (
  boardEpoch: number,
  reason: AccountBoardHankoRefreshMigration['reason'] | null,
): AccountHankoRefreshDraft => ({ outputs: [], hashesToSign: [], marker: reason && { boardEpoch, reason } });

const buildCertifiedAccountHankoRefreshDraft = (
  state: EntityState,
  store: CertifiedBoardNodeStore,
  boardEpoch: number,
  counterpartyId: string,
  account: AccountReplica,
): AccountHankoRefreshDraft => {
  const { hanko, issue } = exactBilateralDisputeHanko(account);
  if (issue) return unsent(boardEpoch, issue);
  const signerId = resolveRefreshSigner(state, store, counterpartyId, account);
  if (!signerId) return unsent(boardEpoch, 'output-route-unavailable');
  const height = account.currentHeight;
  const frameHash = account.currentFrame.stateHash.toLowerCase();
  const { domain, disputeConfig } = account.state;
  const context = `board-hanko-refresh:${boardEpoch}:${counterpartyId}`;
  return {
    outputs: [buildAccountEntityOutput(counterpartyId, signerId, [refreshInput(
      { fromEntityId: state.entityId, toEntityId: counterpartyId, domain, disputeConfig },
      { height, frameHash, boardEpoch, ...(hanko ? { disputeHanko: hanko } : {}) },
    )])],
    hashesToSign: [
      { hash: frameHash, type: 'accountFrame', context: `${context}:frame` },
      ...(hanko ? [{ hash: hanko.hash, type: 'dispute' as const, context: `${context}:dispute` }] : []),
    ],
    marker: { boardEpoch, reason: 'issued', issuedFrameHeight: height, issuedFrameHash: frameHash },
  };
};

/**
 * The peer takes a new frame only from the current board, and an Account opens no second proposal before the first one
 * is answered. So the new board signs our unanswered proposal again and sends it. The frame that it creates gets its
 * own refresh after the answer. If the peer had already committed the proposal, its ACK is on the way and it refuses
 * this copy.
 */
const buildOpenProposalDraft = (
  boardEpoch: number,
  counterpartyId: string,
  open: NonNullable<AccountReplica['pendingAccountInput']>,
): AccountHankoRefreshDraft => {
  const context = `board-hanko-refresh:${boardEpoch}:${counterpartyId}`;
  const { ack, proposal } = open;
  // The ACK and the proposal may carry the same dispute proof, and a frame signs each hash once.
  const hashes = new Map<string, HashToSign>();
  if (ack) hashes.set(ack.frameHash, { hash: ack.frameHash, type: 'accountFrame', context: `${context}:ack` });
  hashes.set(proposal.frame.stateHash, {
    hash: proposal.frame.stateHash, type: 'accountFrame', context: `${context}:proposal`,
  });
  for (const dispute of [ack?.disputeHanko, proposal.disputeHanko]) {
    if (dispute) hashes.set(dispute.hash, { hash: dispute.hash, type: 'dispute', context: `${context}:dispute` });
  }
  const outputs: EntityOutput[] = [];
  if (ack) {
    // A peer that already holds this ACK takes no other signature for it, except from a refresh.
    outputs.push({ entityId: counterpartyId, entityTxs: [refreshInput(open, {
      height: ack.height,
      frameHash: ack.frameHash,
      boardEpoch,
      ...(ack.disputeHanko ? { disputeHanko: { ...ack.disputeHanko } } : {}),
    })] });
  }
  outputs.push({ entityId: counterpartyId, entityTxs: [{ type: 'accountInput', data: cloneIsolatedAccountInput(open) }] });
  return {
    outputs,
    hashesToSign: [...hashes.values()],
    marker: { boardEpoch, reason: 'bilateral-frame-uncertified' },
  };
};

const buildAccountHankoRefreshDraft = (
  state: EntityState,
  store: CertifiedBoardNodeStore,
  { boardEpoch }: BoardHankoRefreshActivation,
  counterpartyId: string,
  account: AccountReplica,
): AccountHankoRefreshDraft => {
  const open = openAccountProposal(account);
  // Only the first pass after an activation meets a proposal of the replaced board.
  if (open && account.boardHankoRefreshMigration?.reason === 'pending') {
    return buildOpenProposalDraft(boardEpoch, counterpartyId, open);
  }
  if (Number(account.currentHeight) < 1) return unsent(boardEpoch, null);
  const issue = accountFrameIssue(state, counterpartyId, account);
  if (issue) return unsent(boardEpoch, issue);
  return buildCertifiedAccountHankoRefreshDraft(state, store, boardEpoch, counterpartyId, account);
};

export const applyBoardRotationHankoRefreshMigrations = (
  env: EntityRuntimeContext,
  state: EntityState,
  updates: readonly BoardRotationAccountMigration[],
): void => {
  if (!(state.accounts instanceof EntityAccountCandidateMap)) {
    throw new Error('BOARD_HANKO_REFRESH_MIGRATION_CANDIDATE_REQUIRED');
  }
  for (const update of updates) {
    const account = getEntityAccountForWrite(state.accounts, update.counterpartyId);
    if (!account) throw new Error(`BOARD_HANKO_REFRESH_MIGRATION_ACCOUNT_MISSING:${update.counterpartyId}`);
    applyEntityAccountEnvelopeUpdate(env, update.counterpartyId, account, {
      type: 'replaceBoardHankoRefreshMigration',
      ...(update.marker ? { migration: update.marker } : {}),
    });
  }
};

/** Build at most one bounded frame of Account hashes already certified by both parties. */
export const buildBoardRotationHankoRefreshDrafts = (
  state: EntityState,
  store: CertifiedBoardNodeStore,
  activation: BoardHankoRefreshActivation,
  options: { afterCounterpartyId?: string; pendingOnly?: boolean } = {},
): BoardRotationHankoRefreshDrafts => {
  const after = String(options.afterCounterpartyId ?? '').toLowerCase();
  const outputs: EntityOutput[] = [];
  const hashesToSign: HashToSign[] = [];
  const accountMigrations: BoardRotationAccountMigration[] = [];
  const isLocal = activation.entityId === state.entityId.toLowerCase();
  const orderedAccounts = [...(isLocal ? state.accounts.entries() : [])]
    .map(([counterpartyId, account]) => [counterpartyId.toLowerCase(), account] as const)
    .filter(([counterpartyId, account]) => counterpartyId > after
      && (!options.pendingOnly || accountNeedsBoardHankoRefreshForActivation(account, activation)))
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);

  const batch = orderedAccounts.slice(0, MAX_BOARD_HANKO_REFRESHES_PER_FRAME);

  for (const [counterpartyId, account] of batch) {
    const draft = buildAccountHankoRefreshDraft(state, store, activation, counterpartyId, account);
    outputs.push(...draft.outputs);
    hashesToSign.push(...draft.hashesToSign);
    accountMigrations.push({ counterpartyId, marker: draft.marker });
  }
  return {
    outputs,
    hashesToSign,
    accountMigrations,
    hasMore: orderedAccounts.length > batch.length,
    // Only transport discovery can improve without an Account transition.
    // Structural/certification issues remain visible in the bounded marker
    // and are re-armed by scheduleChangedAccountBoardHankoRefreshes when that Account
    // actually changes. Polling them every second creates an infinite wake
    // loop while adding no new evidence.
    retryRequired: accountMigrations.some(update =>
      update.marker?.reason === 'output-route-unavailable'),
    nextAfterCounterpartyId: batch.at(-1)?.[0] ?? (isLocal ? after : ''),
  };
};
