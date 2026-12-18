import type { EntityTokenUsdAnchors } from '../../../../jurisdiction/machine/jurisdiction-runtime';
import { normalizeEntityRef } from '../../account-key';
import type { AccountInput, AccountReplica } from '../../../../types/account';
import { PersistentAccountStateMap } from '../../../../account/state/persistent-state-map';
import type { EntityState } from '../../../types';
import {
  accountStateDomainFromJurisdiction,
  computeAccountStateRoot,
  EMPTY_ACCOUNT_STATE_ROOT,
  normalizeAccountStateDomain,
  sameAccountStateDomain,
} from '../../../../account/commitment/state-root';
import { isAccountWatchSeed } from '../../../../protocol/identity/account-watch-seed';
import {
  DEFAULT_ACCOUNT_TOKEN_IDS,
  resolveJurisdictionRebalanceDefaults,
} from '../../../../account/config/defaults';
import { createEmptyAccountJClaimAccumulator } from '../../../../account/j-claims/j-claim-accumulator';
import {
  accountInputReferenceHeight,
} from '../../../../account/consensus/flush';
import { getAccountInputEnvelopeError } from '../../../../account/input';
import {
  AccountInputEvidenceError,
  type AccountInputRejectionCode,
} from '../../../../account/input/input-rejection';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import { addMessage } from '../../../frame-events';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { isLeftEntity } from '../../../id';
import {
  accountDisputeOwnFloorSeconds,
  canonicalAccountDisputeConfig,
} from '../../../../account/config/dispute-config';
import type { EntityTx } from '../../../../types/entity-tx';
import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';

const accountHandlerLog = createStructuredLogger('account.handler');
const rejectAccountInput = (code: AccountInputRejectionCode, reason: string): never => {
  throw new AccountInputEvidenceError(code, reason);
};

type InboundAccountResolution = {
  account: AccountReplica;
  counterpartyId: string;
  createdAccount: boolean;
};

const findAccountKey = (
  accounts: ReadonlyMap<string, AccountReplica>,
  counterpartyId: string,
): string | null => {
  const target = normalizeEntityRef(counterpartyId);
  return accounts.has(target) ? target : null;
};

const assertAccountInputParticipants = (
  state: EntityState,
  input: AccountInput,
): string => {
  if (normalizeEntityRef(input.toEntityId) !== normalizeEntityRef(state.entityId)) {
    return rejectAccountInput(
      'ACCOUNT_INPUT_PARTY_MISMATCH',
      `ACCOUNT_INPUT_WRONG_TARGET: expected=${shortId(state.entityId)} got=${shortId(input.toEntityId)}`,
    );
  }
  if (normalizeEntityRef(input.fromEntityId) === normalizeEntityRef(state.entityId)) {
    return rejectAccountInput(
      'ACCOUNT_INPUT_PARTY_MISMATCH',
      `ACCOUNT_INPUT_SELF_SENDER: entity=${shortId(state.entityId)}`,
    );
  }
  return normalizeEntityRef(input.fromEntityId);
};

const resolveInboundAccountDomain = (
  state: EntityState,
  input: AccountInput,
  counterpartyId: string,
): AccountReplica['state']['domain'] => {
  if (input.domain === undefined) {
    return rejectAccountInput(
      'ACCOUNT_INPUT_DOMAIN_INVALID',
      `ACCOUNT_INPUT_DOMAIN_REQUIRED:${counterpartyId}`,
    );
  }
  let domain: AccountReplica['state']['domain'];
  try {
    domain = normalizeAccountStateDomain(input.domain, 'ACCOUNT_INPUT_DOMAIN');
  } catch {
    return rejectAccountInput(
      'ACCOUNT_INPUT_DOMAIN_INVALID',
      `ACCOUNT_INPUT_DOMAIN_INVALID:${counterpartyId}`,
    );
  }
  const jurisdiction = state.config?.jurisdiction;
  if (!jurisdiction) {
    throw new Error(`ACCOUNT_STATE_DOMAIN_MISSING: entity=${shortId(state.entityId)}`);
  }
  if (!sameAccountStateDomain(domain, accountStateDomainFromJurisdiction(jurisdiction))) {
    return rejectAccountInput(
      'ACCOUNT_INPUT_DOMAIN_MISMATCH',
      `ACCOUNT_INPUT_DOMAIN_MISMATCH:${counterpartyId}`,
    );
  }
  return domain;
};

const assertUnknownAccountGenesis = (
  state: EntityState,
  input: AccountInput,
  counterpartyId: string,
  hasAck: boolean,
  hasProposal: boolean,
): void => {
  const runtimeKind = (input as { kind?: unknown }).kind;
  if (!['ack', 'ack_frame', 'dispute', 'board_hanko_refresh'].includes(String(runtimeKind))) {
    const error =
      `ACCOUNT_GENESIS_FRAME_REQUIRED: entity=${shortId(state.entityId)} ` +
      `counterparty=${shortId(counterpartyId)} inputHeight=0`;
    addMessage(state, error);
    throw new Error(error);
  }
  if ((hasAck && !hasProposal) || input.kind === 'board_hanko_refresh') {
    const code = input.kind === 'board_hanko_refresh'
      ? 'ACCOUNT_BOARD_HANKO_REFRESH_UNKNOWN_ACCOUNT'
      : 'ACCOUNT_INPUT_ACK_FOR_UNKNOWN_ACCOUNT';
    return rejectAccountInput(
      input.kind === 'board_hanko_refresh'
        ? 'ACCOUNT_INPUT_BOARD_HANKO_REFRESH_INVALID'
        : 'ACCOUNT_INPUT_ACK_UNMATCHED',
      `${code}: from=${input.fromEntityId.slice(-8)} to=${input.toEntityId.slice(-8)}`,
    );
  }
  const incomingFrameHeight = Number(accountInputReferenceHeight(input) ?? 0);
  if (hasProposal && incomingFrameHeight === 1) return;
  const code = incomingFrameHeight > 1 ? 'ACCOUNT_SYNC_REQUIRED' : 'ACCOUNT_GENESIS_FRAME_REQUIRED';
  const error =
    `${code}: entity=${shortId(state.entityId)} ` +
    `counterparty=${shortId(counterpartyId)} inputHeight=${incomingFrameHeight}`;
  return rejectAccountInput('ACCOUNT_INPUT_FRAME_CHAIN_INVALID', error);
};

const createInboundAccountState = (
  state: EntityState,
  counterpartyId: string,
  domain: AccountReplica['state']['domain'],
  watchSeed: string,
  disputeConfig: AccountReplica['state']['disputeConfig'],
  anchorOf: EntityTokenUsdAnchors,
): AccountReplica => {
  const leftEntity = isLeftEntity(state.entityId, counterpartyId)
    ? state.entityId
    : counterpartyId;
  const rightEntity = isLeftEntity(state.entityId, counterpartyId)
    ? counterpartyId
    : state.entityId;
  const account: AccountReplica = {
    state: {
      leftEntity,
      rightEntity,
      domain,
      watchSeed,
      deltas: PersistentAccountStateMap.empty('deltas'),
      locks: PersistentAccountStateMap.empty('locks'),
      swapOffers: PersistentAccountStateMap.empty('swapOffers'),
      pulls: PersistentAccountStateMap.empty('pulls'),
      leftPendingJClaims: createEmptyAccountJClaimAccumulator(),
      rightPendingJClaims: createEmptyAccountJClaimAccumulator(),
      lastFinalizedJHeight: 0,
      disputeConfig: canonicalAccountDisputeConfig(disputeConfig),
      jNonce: 0,
      requestedRebalance: PersistentAccountStateMap.empty('requestedRebalance'),
      requestedRebalanceFeeState: PersistentAccountStateMap.empty('requestedRebalanceFeeState'),
    },
    status: 'active',
    mempool: [],
    currentFrame: {
      height: 0,
      timestamp: 0,
      jHeight: 0,
      accountTxs: [],
      prevFrameHash: '',
      accountStateRoot: EMPTY_ACCOUNT_STATE_ROOT,
      stateHash: '',
    },
    currentHeight: 0,
    rollbackCount: 0,
    proofHeader: {
      fromEntity: state.entityId,
      toEntity: counterpartyId,
      nextProofNonce: 1,
    },
    pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
    shadow: {
      rebalance: {
        policy: PersistentAccountStateMap.fromEntries(
          'rebalanceShadowPolicy',
          // Same rule as the opener (seedOpenAccountPolicies): no default policy for an unanchored token.
          DEFAULT_ACCOUNT_TOKEN_IDS.flatMap(tokenId => {
            const anchor = anchorOf(tokenId);
            return anchor.kind === 'anchored'
              ? [[tokenId, resolveJurisdictionRebalanceDefaults(state.config.jurisdiction, anchor)] as const]
              : [];
          }),
        ),
        submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted'),
      },
    },
  };
  // The inbound replica knows its complete genesis Account state, so it can
  // commit accountStateRoot immediately. It still has no signed Account frame:
  // stateHash remains empty until bilateral consensus accepts H=1.
  account.currentFrame.accountStateRoot = computeAccountStateRoot(account.state, undefined, 'inboundGenesis');
  return account;
};

/**
 * The genesis proposer chooses the bilateral clock, but the receiver signs every
 * proof carrying it. Our own window is our counter-dispute share of
 * T = S + left + right and our Pull reveal window; a short one lets the peer
 * start with a stale proof and finalize before we can counter. Reject (never
 * rewrite) an own window below our committed floor. The peer may waive its own.
 */
const resolveInboundDisputeConfig = (
  state: EntityState,
  input: AccountInput,
  counterpartyId: string,
): AccountReplica['state']['disputeConfig'] => {
  let disputeConfig: AccountReplica['state']['disputeConfig'];
  try {
    disputeConfig = canonicalAccountDisputeConfig(input.disputeConfig);
  } catch {
    return rejectAccountInput(
      'ACCOUNT_INPUT_DISPUTE_CONFIG_INVALID',
      `ACCOUNT_INPUT_DISPUTE_CONFIG_INVALID:${counterpartyId}`,
    );
  }
  const ownSeconds = isLeftEntity(state.entityId, counterpartyId)
    ? disputeConfig.leftResponseSeconds
    : disputeConfig.rightResponseSeconds;
  const floorSeconds = accountDisputeOwnFloorSeconds(
    state.profile.isHub,
    state.config.jurisdiction?.accountDisputeFloorSeconds,
  );
  if (ownSeconds < floorSeconds) {
    return rejectAccountInput(
      'ACCOUNT_INPUT_DISPUTE_CONFIG_INVALID',
      `ACCOUNT_INPUT_DISPUTE_CONFIG_OWN_WINDOW_BELOW_FLOOR:${counterpartyId}:${ownSeconds}:${floorSeconds}`,
    );
  }
  return disputeConfig;
};

export const resolveInboundAccount = (
  state: EntityState,
  input: AccountInput,
  hasAck: boolean,
  hasProposal: boolean,
  anchorOf: EntityTokenUsdAnchors,
  authorityPrepared = false,
): InboundAccountResolution => {
  const counterpartyId = assertAccountInputParticipants(state, input);
  const existingKey = findAccountKey(state.accounts, counterpartyId);
  const existing = existingKey ? getEntityAccountForWrite(state.accounts, existingKey) : undefined;
  if (existing) {
    if (!authorityPrepared) {
      const envelopeError = getAccountInputEnvelopeError(existing.state, input);
      if (envelopeError) return rejectAccountInput(envelopeError.code, envelopeError.reason);
    }
    return { account: existing, counterpartyId, createdAccount: false };
  }
  assertUnknownAccountGenesis(state, input, counterpartyId, hasAck, hasProposal);
  const domain = resolveInboundAccountDomain(state, input, counterpartyId);
  if (!isAccountWatchSeed(input.watchSeed)) {
    return rejectAccountInput(
      'ACCOUNT_INPUT_WATCH_SEED_INVALID',
      `ACCOUNT_INPUT:ACCOUNT_WATCH_SEED_INVALID:${counterpartyId}`,
    );
  }
  const watchSeed = input.watchSeed.toLowerCase();
  const disputeConfig = resolveInboundDisputeConfig(state, input, counterpartyId);
  accountHandlerLog.debug('machine.create', { counterparty: shortId(counterpartyId) });
  const account = createInboundAccountState(
    state,
    counterpartyId,
    domain,
    watchSeed,
    disputeConfig,
    anchorOf,
  );
  accountHandlerLog.debug('machine.candidate_created', { counterparty: shortId(counterpartyId) });
  return { account, counterpartyId, createdAccount: true };
};

/**
 * The Account worker stage creates inbound genesis accounts before the per-tx
 * loop, so an evidence rejection there has no owning frame tx and would halt
 * the Runtime. Bind it to the exact `accountInput` tx that carried the input,
 * the same typed reject the in-loop path raises, so the proposer evicts it.
 */
export const inboundAccountEvidenceFrameRejection = (
  error: unknown,
  input: AccountInput,
  entityTxs: readonly EntityTx[],
): unknown => {
  if (!(error instanceof AccountInputEvidenceError)) return error;
  const rejected = new MalformedEntityFrameInputError(
    'accountInput',
    `ACCOUNT_INPUT_EVIDENCE_REJECTED:${error.code}:${error.message}`,
  );
  const owner = entityTxs.find(tx => tx.type === 'accountInput' && tx.data === input);
  if (owner) rejected.frameTx = owner;
  return rejected;
};
