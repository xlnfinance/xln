import { hashHtlcSecret } from '../../protocol/htlc/utils';
import { paymentRevealHeightDeltaBlocks } from '../../types/finance/payment';
import { maxHtlcHorizonMs, maxInstantWindowMs } from '../../account/htlc-deadline';

import { MalformedEntityFrameInputError, RefusedInputs } from '../../entity/tx/processing/invariant-errors';
import { deriveDelta } from '../../account/utils';
import { getAccountPerspective } from '../../account/state/perspective';
import { accountInputProposal } from '../../account/consensus/flush';
import type { AccountTx } from '../../types/account';
import type { EntityTx } from '../../types/entity-tx';
import {
  preparedHtlcBindingKey,
  type HtlcPreparedInfraContext,
  type PreparedHtlcEntry,
} from '../../types/entity/htlc-infra-context';
import { computeHtlcEnvelopeContextHash , unwrapEnvelope, validateEnvelope } from '../../protocol/htlc/codec/envelope';
import {
  assertEntityEncryptionKeypair,
  assertOpaqueHtlcCiphertext,
  decryptOpaqueHtlcBytes,
  HtlcCiphertextAuthenticationError,
  isDecryptedOpaqueHtlcLayerPrimed,
  primeDecryptedOpaqueHtlcLayer,
} from '../../protocol/htlc/multi-recipient';
import { encryptedHtlcLayer, hashEncryptedHtlcLayer } from '../../protocol/htlc/codec/onion-layer';
import type { EntityState, ProposalAction } from '../../entity/types';
import type { SignedEntityCommandV1 } from '../../types/entity-tx';
import { deriveProposalIdentity, tallyProposalVotes, type ProposalVote } from '../../entity/tx/processing/proposals';
import { findAccountKey } from '../../entity/tx/account-key';
import { FINANCIAL, resolveHtlcTimingProfile } from '../../config/constants';
import { requiredHubFee } from '../../pathfinding/fees';
import type { Profile } from '../../entity/profile';
import { assertOriginatedHtlcPayments, hashRawHtlcPaymentTx, materializeOriginatedHtlcPayments } from './payment-admission';
import type { EntityInfraContext } from '../../types/entity/infra-context';
import { canonicalConsensusValuesEqual } from '../../protocol/serialization/binary-codec';
import { validateHtlcPreparedInfraContext, validatePreparedHtlcBinding } from './prepared-context-validation';
import { getEffectiveEntityInputTxs } from '../../entity/consensus/output/envelope';
import { createEntityCommandRunReader } from '../../entity/command';
import { resolveCanonicalEntityBoardShares } from '../../entity/auth/authorization';
import { normalizeAccountStateDomain } from '../../account/commitment/state-root';
import { cryptoPoolEnabled, decryptOnionLayersBatch, type OnionJobItem } from '../../protocol/crypto/crypto-pool';
import { countOp, OP_COUNTERS_ENABLED } from '../../support/performance/op-counters';
import { getPerfMs } from '../../support/time';
import { RecencyMemo } from '../../support/collections/recency-memo';
import { timePerfPhase } from '../../support/performance/profile';
import { compareStableText } from '../../protocol/serialization';
import { canProcessAccountTxForDisputeStatus } from '../../account/consensus/dispute/policy';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import { directPaymentDebit, requireTrustedPaymentGateway } from '../../protocol/payments/delivery';
import { requireCommittedDirectPaymentRoute } from '../../protocol/payments/route';
import { createInboundCapacityReader, hopTokenReservationKey } from './outbound-capacity';

export type MaterializeHtlcPreparedContextInput = Readonly<{
  state: EntityState;
  proposalTxs: readonly EntityTx[];
  entityEncryptionPublicKey: string;
  entityEncryptionPrivateKey: string;
  /** Undefined: this Runtime knows no route to the Entity. */
  isEntityOnline(entityId: string): boolean | undefined;
  profiles: readonly Profile[];
  parentFrameHash: string;
  height: number;
  resolveRoute(tx: Extract<EntityTx, { type: 'htlcPayment' }>): Promise<readonly string[]>;
  /** Refuses a payment routed through a Profile that fails authentication. */
  assertRouteAuthority(route: readonly string[]): Promise<void>;
  /** Votes that stand even when the payments they approve cannot be prepared: their proposals then close as refused. */
  standingVotes: ReadonlySet<EntityTx>;
}>;

export type AssertHtlcPreparedInfraContextInput = Readonly<{
  state: EntityState;
  proposalTxs: readonly EntityTx[];
  context: EntityInfraContext;
  entityEncryptionPrivateKey: string;
}>;

export type ExpandedHtlcFrameTx = Readonly<{
  tx: EntityTx;
  owner: EntityTx;
  /** The proposal that a vote of this frame approved. It may close as refused; its vote stands all the same. */
  draftId?: string;
}>;

type StagedProposal = Readonly<{ action: ProposalAction; votes: ReadonlyMap<string, ProposalVote> }>;
type AskedProposal = Parameters<typeof deriveProposalIdentity>[0];

/**
 * Reads a frame ahead of the reducer, one top-level transaction after another, and says what each of them executes:
 * - a command that the frame drops by its number (an old or repeated one) executes nothing
 * - a proposal that the same frame asks for is open for the votes behind it
 * - an approved `entity_transaction` appears once, on the vote that approves it
 * The caller confirms with `keep` each transaction that the frame takes; votes of the others count for nothing.
 * A command that the reducer would refuse needs no care here: it takes the whole attempt down.
 */
export const createEffectiveFrameReader = (state: EntityState): Readonly<{
  read(owner: EntityTx): ExpandedHtlcFrameTx[];
  keep(): void;
}> => {
  const shares = resolveCanonicalEntityBoardShares(state.config);
  const runs = createEntityCommandRunReader(state);
  /** Null: closed by a vote of this frame. */
  const staged = new Map<string, StagedProposal | null>();
  const pending = new Map<string, StagedProposal | null>();
  const asked: AskedProposal[] = [];
  const pendingAsked: AskedProposal[] = [];

  // An id hashes the whole action, so it is derived only for a vote on a proposal that State does not hold.
  const openProposal = (proposalId: string): StagedProposal | null | undefined => {
    const known = pending.has(proposalId) ? pending.get(proposalId) : staged.get(proposalId);
    if (known !== undefined) return known;
    const committed = state.proposals.get(proposalId);
    if (committed) return committed.refused === undefined ? committed : null;
    const request = [...asked, ...pendingAsked].find(entry => deriveProposalIdentity(entry).proposalId === proposalId);
    if (!request) return undefined;
    return { action: request.action, votes: new Map([[request.proposer, 'yes']]) };
  };

  const readVote = (tx: Extract<EntityTx, { type: 'vote' }>, owner: EntityTx): ExpandedHtlcFrameTx[] => {
    const draftId = tx.data.proposalId;
    const proposal = openProposal(draftId);
    const voter = tx.data.voter.trim().toLowerCase();
    if (!proposal || proposal.votes.has(voter)) return [];
    const votes = new Map(proposal.votes).set(voter, tx.data.choice);
    const { outcome } = tallyProposalVotes(votes, state.config);
    pending.set(draftId, outcome === 'open' ? { action: proposal.action, votes } : null);
    return outcome === 'approved' && proposal.action.type === 'entity_transaction'
      ? proposal.action.data.txs.map(child => ({ tx: child, owner, draftId }))
      : [];
  };

  const expand = (tx: EntityTx, owner: EntityTx, command?: SignedEntityCommandV1): ExpandedHtlcFrameTx[] => {
    if (tx.type === 'entityCommand') {
      return runs(tx.data) ? tx.data.txs.flatMap(child => expand(child, owner, tx.data)) : [];
    }
    if (tx.type === 'vote') return readVote(tx, owner);
    if (tx.type !== 'propose') return [{ tx, owner }];
    const proposer = tx.data.proposer.trim().toLowerCase();
    const { action } = tx.data;
    if ((shares.bySigner.get(proposer) ?? 0n) >= state.config.threshold) {
      return action.type === 'entity_transaction' ? action.data.txs.map(child => ({ tx: child, owner })) : [];
    }
    if (command) {
      const { boardHash, boardEpoch, nonce: commandNonce } = command;
      pendingAsked.push({ action, proposer, boardHash, boardEpoch, commandNonce });
    }
    return [];
  };

  return {
    read(owner) {
      pending.clear();
      pendingAsked.length = 0;
      // Preserve each top-level transaction (including runtimeOutput wrappers) as owner before unwrapping.
      return getEffectiveEntityInputTxs({ entityTxs: [owner] }).flatMap(tx => expand(tx, owner));
    },
    keep() {
      for (const [proposalId, proposal] of pending) staged.set(proposalId, proposal);
      asked.push(...pendingAsked);
      pending.clear();
      pendingAsked.length = 0;
    },
  };
};

/** Every transaction that the frame executes, in order, with the top-level transaction that brings it. */
export const expandEffectiveHtlcFrameTxsWithOwners = (
  state: EntityState,
  proposalTxs: readonly EntityTx[],
): ExpandedHtlcFrameTx[] => {
  const reader = createEffectiveFrameReader(state);
  return proposalTxs.flatMap(owner => {
    const effective = reader.read(owner);
    reader.keep();
    return effective;
  });
};

/** The transactions of proposals that votes of this frame approved, with the proposal of each. */
const collectDrafts = (
  expanded: readonly ExpandedHtlcFrameTx[],
  isIncluded: (owner: EntityTx) => boolean = () => true,
): ReadonlyMap<EntityTx, string> => new Map(expanded.flatMap(({ tx, owner, draftId }) =>
  draftId !== undefined && isIncluded(owner) ? [[tx, draftId] as const] : []));

/** Reducer-visible txs whose HTLC facts must be committed by the frame context. */
export const getEffectiveHtlcFrameTxs = (
  state: EntityState,
  proposalTxs: readonly EntityTx[],
): EntityTx[] => expandEffectiveHtlcFrameTxsWithOwners(state, proposalTxs).map(entry => entry.tx);

const reject = (
  binding: PreparedHtlcEntry['binding'],
  reason: Extract<PreparedHtlcEntry['outcome'], { kind: 'reject' }>['reason'],
): PreparedHtlcEntry => ({
  binding,
  outcome: { kind: 'reject', reason },
});

type AccountInputTx = Extract<EntityTx, { type: 'accountInput' }>;
type HtlcLockTx = Extract<AccountTx, { type: 'htlc_lock' }>;
type PreparedEnvelope = ReturnType<typeof unwrapEnvelope>;

// Ingress priming, wire fitting and materialization all derive the same
// binding and AAD context hash from one lock tx object; derive once per object.
type InboundBindingMemo = { binding: PreparedHtlcEntry['binding']; contextHash: string };
const inboundBindingMemos = new RecencyMemo<HtlcLockTx, InboundBindingMemo>(16_384);

const inboundBindingWithContext = (
  tx: AccountInputTx,
  proposal: NonNullable<ReturnType<typeof accountInputProposal>>,
  accountTx: HtlcLockTx,
): InboundBindingMemo => {
  const hit = inboundBindingMemos.get(accountTx);
  if (
    hit &&
    hit.binding.accountFrameHash === proposal.frame.stateHash.toLowerCase() &&
    hit.binding.fromEntityId === tx.data.fromEntityId.toLowerCase()
  ) {
    // Every entry owns its binding (see buildInboundBinding on shared references).
    return { binding: { ...hit.binding, domain: { ...hit.binding.domain } }, contextHash: hit.contextHash };
  }
  const binding = buildInboundBinding(tx, proposal, accountTx);
  // Peer-controlled terms are prepared before Account signature/semantic checks.
  // Attribute invalid bindings to their exact input so they cannot poison an
  // honest sibling transaction; cryptographic and storage failures still halt.
  try {
    validatePreparedHtlcBinding(binding);
  } catch (error) {
    const rejected = new MalformedEntityFrameInputError(
      tx.type,
      error instanceof Error ? error.message : String(error),
    );
    rejected.frameTx = tx;
    throw rejected;
  }
  const contextHash = computeHtlcEnvelopeContextHash({
    fromEntityId: binding.fromEntityId,
    toEntityId: binding.toEntityId,
    domain: binding.domain,
    hashlock: binding.hashlock,
    tokenId: binding.tokenId,
    amount: binding.amount,
    timelock: binding.timelock,
    revealBeforeHeight: binding.revealBeforeHeight,
  });
  const entry = { binding, contextHash };
  inboundBindingMemos.set(accountTx, entry);
  return entry;
};

const buildInboundBinding = (
  tx: AccountInputTx,
  proposal: NonNullable<ReturnType<typeof accountInputProposal>>,
  accountTx: HtlcLockTx,
): PreparedHtlcEntry['binding'] => {
  const layer = encryptedHtlcLayer(accountTx.data.envelope);
  if (!layer) throw new Error(`HTLC_PREPARED_LAYER_REQUIRED:${accountTx.data.lockId}`);
  if (accountTx.data.lockId.toLowerCase() !== accountTx.data.hashlock.toLowerCase()) {
    throw new Error(`PAYBOOK_LOCK_ID_MUST_EQUAL_HASHLOCK:${accountTx.data.lockId}:${accountTx.data.hashlock}`);
  }
  return {
    fromEntityId: tx.data.fromEntityId.toLowerCase(),
    toEntityId: tx.data.toEntityId.toLowerCase(),
    // Each binding owns canonical domain bytes. Reusing one input object across
    // batched locks makes protocol values depend on JavaScript object identity
    // and triggers Bun's known repeated-reference structuredClone corruption.
    domain: normalizeAccountStateDomain(tx.data.domain, 'HTLC_PREPARED_DOMAIN'),
    accountFrameHash: proposal.frame.stateHash.toLowerCase(),
    accountHeight: proposal.frame.height,
    envelopeHash: hashEncryptedHtlcLayer(layer),
    hashlock: accountTx.data.hashlock.toLowerCase(),
    tokenId: accountTx.data.tokenId,
    amount: accountTx.data.amount,
    timelock: accountTx.data.timelock,
    revealBeforeHeight: accountTx.data.revealBeforeHeight,
  };
};

// The same inbound lock is decrypted by the wire-budget fit (per attempt), by
// the proposal and by validator replay of the same frame. The X25519+cipher
// round is pure in (ciphertext, AAD, keys), so memoize by content.
type DecryptedInboundEnvelope = PreparedEnvelope | { rejectReason: 'decrypt_failed' | 'ciphertext_invalid' };
const decryptedInboundEnvelopes = new Map<string, DecryptedInboundEnvelope>();
const DECRYPTED_ENVELOPE_MEMO_MAX = 65_536;

const decryptInboundEnvelope = (
  input: MaterializeHtlcPreparedContextInput,
  accountTx: HtlcLockTx,
  binding: PreparedHtlcEntry['binding'],
  contextHash: string,
): PreparedEnvelope | PreparedHtlcEntry => {
  const key = `${input.entityEncryptionPublicKey}|${binding.envelopeHash}|${contextHash}`;
  let result = decryptedInboundEnvelopes.get(key);
  if (result === undefined) {
    result = decryptInboundEnvelopeUncached(input, accountTx, contextHash);
    if (decryptedInboundEnvelopes.size >= DECRYPTED_ENVELOPE_MEMO_MAX) decryptedInboundEnvelopes.clear();
    decryptedInboundEnvelopes.set(key, result);
  }
  return 'rejectReason' in result ? reject(binding, result.rejectReason) : result;
};

const decryptInboundEnvelopeUncached = (
  input: MaterializeHtlcPreparedContextInput,
  accountTx: HtlcLockTx,
  contextHash: ReturnType<typeof computeHtlcEnvelopeContextHash>,
): DecryptedInboundEnvelope => {
  const layer = encryptedHtlcLayer(accountTx.data.envelope);
  if (!layer) return { rejectReason: 'decrypt_failed' };
  let plaintext: Uint8Array;
  try {
    plaintext = decryptOpaqueHtlcBytes(
      layer,
      input.entityEncryptionPublicKey,
      input.entityEncryptionPrivateKey,
      contextHash,
    );
  } catch (error) {
    if (!(error instanceof HtlcCiphertextAuthenticationError)) throw error;
    return { rejectReason: 'decrypt_failed' };
  }
  try {
    const envelope = unwrapEnvelope(plaintext);
    validateEnvelope(envelope);
    return envelope;
  } catch {
    return { rejectReason: 'ciphertext_invalid' };
  }
};

/**
 * True when a secret revealed now may reach the payer inside its enforcement
 * reserve. One hop delta covers that trip. Counterexample without it: the
 * recipient reveals at timelock - reserve - 1ms, the payer reads the secret 1ms
 * later and must dispute an Account that both sides were settling.
 */
const revealTooLate = (state: EntityState, timelock: bigint): boolean => {
  const { enforcementReserveMs, minTimelockDeltaMs } = resolveHtlcTimingProfile(state.config.jurisdiction?.chainId);
  return timelock <= BigInt(state.timestamp + enforcementReserveMs + minTimelockDeltaMs);
};

type InboundPass = MaterializeHtlcPreparedContextInput & {
  readCapacity: ReturnType<typeof createInboundCapacityReader>;
};

const materializeForwardOutcome = (
  input: InboundPass,
  binding: PreparedHtlcEntry['binding'],
  envelope: Exclude<PreparedEnvelope, { finalRecipient: unknown }>,
  batchReservedByHopToken: Map<string, bigint>,
  extraReservedByHopTokenHashlock: Map<string, bigint>,
): PreparedHtlcEntry => {
  const nextHopEntityId = envelope.nextHop.toLowerCase();
  const accountKey = findAccountKey(input.state, nextHopEntityId);
  const known = accountKey === null ? undefined : input.state.accounts.get(accountKey);
  // An Account in a dispute takes no new lock. Without a refusal the payer waits for the deadline to get the money back.
  const account = known && canProcessAccountTxForDisputeStatus(known.status) ? known : undefined;
  if (!account) return reject(binding, 'next_hop_account_missing');
  // The signed time tells the deliveries apart: only a 24 hour payment may wait for a closed wallet.
  const online = input.isEntityOnline(nextHopEntityId);
  const waitsForReceiver = binding.timelock >
    BigInt(input.state.timestamp) + BigInt(maxInstantWindowMs(input.state.config.jurisdiction?.chainId));
  if (online === undefined || (!online && !waitsForReceiver)) return reject(binding, 'next_hop_offline');
  const delta = account.state.deltas.get(binding.tokenId);
  const forwardAmount = BigInt(envelope.forwardAmount);
  if (!delta) return reject(binding, 'insufficient_capacity');
  const { iAmLeft } = getAccountPerspective(account.state, input.state.entityId);
  const capacity = deriveDelta(delta, iAmLeft);
  const normalizedNextHop = (accountKey ?? nextHopEntityId).toLowerCase();
  const reservationKey = hopTokenReservationKey(accountKey ?? nextHopEntityId, binding.tokenId);
  const reserved = batchReservedByHopToken.get(reservationKey) ?? 0n;
  const normalizedHashlock = binding.hashlock.toLowerCase();
  const hashlockKey = `${normalizedNextHop}\0${binding.tokenId}\0${normalizedHashlock}`;
  const priorExtra = extraReservedByHopTokenHashlock.get(hashlockKey) ?? 0n;
  const otherBatchReserved = reserved - priorExtra;
  const { available, existingObligation } = input.readCapacity(
    normalizedNextHop, binding.tokenId, otherBatchReserved, normalizedHashlock,
  );
  if (available < forwardAmount) return reject(binding, 'insufficient_capacity');
  const requiredFee = requiredHubFee(input.state.hubRebalanceConfig, binding.amount, capacity);
  if (binding.amount - forwardAmount < requiredFee) return reject(binding, 'fee_below_policy');
  const jurisdiction = input.state.config.jurisdiction;
  if (
    binding.timelock > BigInt(input.state.timestamp) + BigInt(maxHtlcHorizonMs(jurisdiction?.chainId))
    || revealTooLate(input.state, binding.timelock)
    || binding.revealBeforeHeight - paymentRevealHeightDeltaBlocks(jurisdiction?.blockTimeMs, jurisdiction?.chainId)
      <= input.state.lastFinalizedJHeight
  ) return reject(binding, 'deadline_unsafe');
  const newExtra = forwardAmount > existingObligation ? forwardAmount - existingObligation : 0n;
  if (newExtra > priorExtra) {
    extraReservedByHopTokenHashlock.set(hashlockKey, newExtra);
    batchReservedByHopToken.set(reservationKey, reserved + (newExtra - priorExtra));
  }
  return {
    binding,
    outcome: {
      kind: 'forward',
      nextHopEntityId,
      forwardAmount,
      // Own a 2-key ciphertext object. The decrypt memo returns the onion
      // layer; sharing that innerEnvelope across bindings is the same class
      // of Bun structuredClone aliasing as a reused domain object.
      innerEnvelope: assertOpaqueHtlcCiphertext(envelope.innerEnvelope),
    },
  };
};

const materializeInboundEntry = (
  input: InboundPass,
  accountTx: HtlcLockTx,
  binding: PreparedHtlcEntry['binding'],
  contextHash: string,
  batchReservedByHopToken: Map<string, bigint>,
  extraReservedByHopTokenHashlock: Map<string, bigint>,
): PreparedHtlcEntry => {
  const envelope = decryptInboundEnvelope(input, accountTx, binding, contextHash);
  if ('binding' in envelope) return envelope;
  if ('finalRecipient' in envelope) {
    // Ciphertext authentication proves its sender, not that its preimage pays this lock.
    if (hashHtlcSecret(envelope.secret) !== binding.hashlock) return reject(binding, 'ciphertext_invalid');
    // A late lock is already committed. Keep its secret: the payer gets the
    // cancel, its upstream is refunded, and no reveal can land out of time.
    if (revealTooLate(input.state, binding.timelock) || binding.revealBeforeHeight <= input.state.lastFinalizedJHeight) {
      return reject(binding, 'deadline_unsafe');
    }
    return {
      binding,
      outcome: {
        kind: 'final', secret: envelope.secret,
        ...(envelope.description !== undefined ? { description: envelope.description } : {}),
        ...(envelope.startedAtMs !== undefined ? { startedAtMs: envelope.startedAtMs } : {}),
      },
    };
  }
  return materializeForwardOutcome(input, binding, envelope, batchReservedByHopToken, extraReservedByHopTokenHashlock);
};

type OwnedInboundEntry = { entry: PreparedHtlcEntry; ownerTx: EntityTx };

const validDirectPaymentReservation = (
  state: EntityState,
  tx: Extract<EntityTx, { type: 'directPayment' }>,
): { nextHop: string; tokenId: number; amount: bigint } | undefined => {
  const { amount, deliveryMode, targetEntityId, trustedGatewayEntityId, tokenId } = tx.data;
  if (deliveryMode !== 'direct' && deliveryMode !== 'trusted') return undefined;
  if (typeof amount !== 'bigint' || amount < FINANCIAL.MIN_PAYMENT_AMOUNT || amount > UINT256_MAX) return undefined;
  let route: string[];
  let debit: bigint;
  try {
    debit = directPaymentDebit(tx.data);
    route = requireCommittedDirectPaymentRoute({
      sourceEntityId: state.entityId,
      targetEntityId,
      route: tx.data.route,
    });
    if (deliveryMode === 'trusted') {
      requireTrustedPaymentGateway(route, targetEntityId, trustedGatewayEntityId);
    } else if (trustedGatewayEntityId !== undefined || route.length !== 2) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const nextHop = route[1];
  if (!nextHop) return undefined;
  const accountKey = findAccountKey(state, nextHop);
  const account = accountKey === null ? undefined : state.accounts.get(accountKey);
  if (!account || !canProcessAccountTxForDisputeStatus(account.status)) return undefined;
  return { nextHop: accountKey as string, tokenId, amount: debit };
};

const reserveIfAvailable = (
  input: InboundPass,
  batchReservedByHopToken: Map<string, bigint>,
  accountId: string,
  tokenId: number,
  amount: bigint,
): void => {
  const key = hopTokenReservationKey(accountId, tokenId);
  const reserved = batchReservedByHopToken.get(key) ?? 0n;
  if (input.readCapacity(accountId, tokenId, reserved).available >= amount) {
    batchReservedByHopToken.set(key, reserved + amount);
  }
};

const collectInboundEntries = (
  request: MaterializeHtlcPreparedContextInput,
  originated: HtlcPreparedInfraContext['originated'],
): OwnedInboundEntry[] => {
  const input: InboundPass = { ...request, readCapacity: createInboundCapacityReader(request.state) };
  const originatedByTxHash = new Map(originated.map(origin => [origin.txHash, origin]));
  const batchReservedByHopToken = new Map<string, bigint>();
  const extraReservedByHopTokenHashlock = new Map<string, bigint>();
  const decidedByBindingKey = new Map<string, PreparedHtlcEntry>();
  const entries: OwnedInboundEntry[] = [];
  for (const tx of input.proposalTxs) {
    if (tx.type === 'htlcPayment') {
      const origin = originatedByTxHash.get(hashRawHtlcPaymentTx(tx));
      if (!origin) continue;
      const accountKey = findAccountKey(input.state, origin.nextHopEntityId);
      const account = accountKey === null ? undefined : input.state.accounts.get(accountKey);
      if (!account || !canProcessAccountTxForDisputeStatus(account.status)) continue;
      reserveIfAvailable(
        input,
        batchReservedByHopToken,
        origin.nextHopEntityId,
        origin.tokenId,
        origin.senderLockAmount,
      );
      continue;
    }
    if (tx.type === 'directPayment') {
      const direct = validDirectPaymentReservation(input.state, tx);
      if (!direct) continue;
      reserveIfAvailable(input, batchReservedByHopToken, direct.nextHop, direct.tokenId, direct.amount);
      continue;
    }
    if (tx.type !== 'accountInput') continue;
    const proposal = accountInputProposal(tx.data);
    if (!proposal) continue;
    for (const accountTx of proposal.frame.accountTxs) {
      if (accountTx.type !== 'htlc_lock' || accountTx.data.envelope === undefined) continue;
      const { binding, contextHash } = inboundBindingWithContext(tx, proposal, accountTx);
      const frameHashlockKey = `${binding.accountFrameHash}:${binding.hashlock}`;
      const existing = decidedByBindingKey.get(frameHashlockKey);
      if (existing && canonicalConsensusValuesEqual(existing.binding, binding)) {
        // Exact retransmit of the same inbound lock in this frame — reuse its
        // decision without reserving outbound capacity a second time.
        entries.push({ entry: existing, ownerTx: tx });
        continue;
      }
      const reservedView = existing ? new Map(batchReservedByHopToken) : batchReservedByHopToken;
      const extraView = existing ? new Map(extraReservedByHopTokenHashlock) : extraReservedByHopTokenHashlock;
      const entry = materializeInboundEntry(input, accountTx, binding, contextHash, reservedView, extraView);
      if (!existing) decidedByBindingKey.set(frameHashlockKey, entry);
      entries.push({ entry, ownerTx: tx });
    }
  }
  return entries;
};

/**
 * Exact ordered-prefix fingerprint available to WAL replay without repeating
 * X25519 decryption. A persisted context can only describe a FIFO proposal
 * prefix whose inbound binding set is exactly this set: every HTLC fact of the
 * infra context that one effective transaction needs.
 */
export const collectHtlcContextKeys = (tx: EntityTx): string[] => {
  if (tx.type === 'htlcPayment') return [hashRawHtlcPaymentTx(tx)];
  if (tx.type !== 'accountInput') return [];
  const proposal = accountInputProposal(tx.data);
  if (!proposal) return [];
  return proposal.frame.accountTxs.flatMap(accountTx =>
    accountTx.type === 'htlc_lock' && accountTx.data.envelope !== undefined
      ? [preparedHtlcBindingKey(inboundBindingWithContext(tx, proposal, accountTx).binding)]
      : []);
};

/**
 * One Account frame can reach a proposer twice in the same Runtime frame — a
 * peer retransmits, or the same proposal arrives over two transports — and
 * batching makes that ordinary rather than rare, because a wider frame covers
 * a wider delivery window. Two materializations of the same lock are the same
 * fact, so an identical repeat collapses. A genuine contradiction, two
 * different locks claimed for one frame and hashlock, is the sending peer's
 * frame: reject that accountInput (the proposer evicts it, a validator rejects
 * the proposal) instead of halting before Account validation could run.
 */
const canonicalizeInboundEntries = (entries: OwnedInboundEntry[]): PreparedHtlcEntry[] => {
  const decorated = entries.map(owned => ({ key: preparedHtlcBindingKey(owned.entry.binding), ...owned }));
  decorated.sort((left, right) => compareStableText(left.key, right.key));
  const canonical: PreparedHtlcEntry[] = [];
  const refused = new RefusedInputs();
  for (const { entry, ownerTx } of decorated) {
    const previous = canonical[canonical.length - 1];
    if (
      previous === undefined ||
      previous.binding.accountFrameHash !== entry.binding.accountFrameHash ||
      previous.binding.hashlock !== entry.binding.hashlock
    ) {
      canonical.push(entry);
      continue;
    }
    if (canonicalConsensusValuesEqual(previous, entry)) continue;
    refused.judge(ownerTx.data, () => {
      const rejected = new MalformedEntityFrameInputError(
        ownerTx.type,
        `HTLC_PREPARED_BINDING_CONFLICT:${entry.binding.accountFrameHash}:${entry.binding.hashlock}`,
      );
      rejected.frameTx = ownerTx;
      throw rejected;
    });
  }
  refused.throwIfAny();
  return canonical;
};

/** Peer terms are judged once, for all inputs together; every later read of a binding meets the memo. */
const refuseInvalidInboundBindings = (proposalTxs: readonly EntityTx[]): void => {
  const refused = new RefusedInputs();
  for (const tx of proposalTxs) {
    const proposal = tx.type === 'accountInput' ? accountInputProposal(tx.data) : undefined;
    if (tx.type !== 'accountInput' || !proposal) continue;
    refused.judge(tx.data, () => {
      for (const accountTx of proposal.frame.accountTxs) {
        if (accountTx.type === 'htlc_lock' && accountTx.data.envelope !== undefined) {
          inboundBindingWithContext(tx, proposal, accountTx);
        }
      }
    });
  }
  refused.throwIfAny();
};

/**
 * Every inbound lock layer costs one X25519 scalar multiplication plus an AEAD
 * open. On a Hub that is thousands per frame; the crypto pool decrypts them
 * in parallel and warms the layer memo, so the synchronous walk below only
 * unwraps plaintext. Failures are left to the synchronous path to classify.
 */
type LayerPrimingInput = Pick<MaterializeHtlcPreparedContextInput, 'state' | 'proposalTxs' | 'entityEncryptionPublicKey' | 'entityEncryptionPrivateKey'>;

// Priming started at proposal start overlaps selection and fit; materialize
// awaits it and then primes only what that pass did not cover.
let inflightLayerPriming: { txs: readonly EntityTx[]; done: Promise<void> } | null = null;

/** Fire-and-forget: decrypt this proposal's inbound layers on the pool while the main thread selects/fits. */
export const startInboundLayerPriming = (input: LayerPrimingInput): void => {
  if (!cryptoPoolEnabled()) return;
  const effective = { ...input, proposalTxs: getEffectiveHtlcFrameTxs(input.state, input.proposalTxs) };
  const done = primeInboundLayerDecryption(effective).catch(() => undefined);
  const entry = { txs: effective.proposalTxs, done };
  inflightLayerPriming = entry;
  void done.finally(() => {
    if (inflightLayerPriming === entry) inflightLayerPriming = null;
  });
};

/**
 * Ingress priming: inputs arrive while the main thread is still applying the
 * previous frame, so pool decryption started here overlaps real work. Results
 * only warm the layer memo; nothing is awaited.
 */
export const primeInboundLayersAtIngress = (input: LayerPrimingInput): void => {
  if (!cryptoPoolEnabled()) return;
  void primeInboundLayerDecryption({ ...input, proposalTxs: getEffectiveHtlcFrameTxs(input.state, input.proposalTxs) })
    .catch(() => undefined);
};

const isPrefixOf = (prefix: readonly EntityTx[], whole: readonly EntityTx[]): boolean =>
  prefix.length <= whole.length && prefix.every((tx, index) => whole[index] === tx);

const primeInboundLayerDecryption = async (input: LayerPrimingInput): Promise<void> => {
  if (!cryptoPoolEnabled()) return;
  const startedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  const items: OnionJobItem[] = [];
  for (const tx of input.proposalTxs) {
    if (tx.type !== 'accountInput') continue;
    const proposal = accountInputProposal(tx.data);
    if (!proposal) continue;
    for (const accountTx of proposal.frame.accountTxs) {
      if (accountTx.type !== 'htlc_lock' || accountTx.data.envelope === undefined) continue;
      const layer = encryptedHtlcLayer(accountTx.data.envelope);
      if (!layer) continue;
      const { contextHash } = inboundBindingWithContext(tx, proposal, accountTx);
      if (isDecryptedOpaqueHtlcLayerPrimed(layer, input.entityEncryptionPublicKey, contextHash)) continue;
      items.push({
        ciphertext: layer,
        publicKey: input.entityEncryptionPublicKey,
        privateKey: input.entityEncryptionPrivateKey,
        contextHash,
      });
    }
  }
  countOp('htlc.onion.prime.collect', items.length, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - startedAt) * 1_000) : 0);
  if (items.length === 0) return;
  const awaitedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  const results = await decryptOnionLayersBatch(items);
  countOp('htlc.onion.prime.await', items.length, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - awaitedAt) * 1_000) : 0);
  if (!results) return;
  let primed = 0;
  results.forEach((result, index) => {
    const item = items[index];
    if (!item || !(result instanceof Uint8Array)) return;
    primeDecryptedOpaqueHtlcLayer(item.ciphertext, item.publicKey, item.contextHash, result);
    primed += 1;
  });
  countOp('htlc.onion.prime.primed', primed);
};

/** Proposer-only materialization. Validators replay only the returned bytes. */
export const materializeHtlcPreparedInfraContext = async (
  input: MaterializeHtlcPreparedContextInput,
): Promise<HtlcPreparedInfraContext> => {
  // Infrastructure/key provisioning failures are never peer-rejectable data.
  // Validate once, outside the attacker-controlled envelope loop, and fail loud.
  assertEntityEncryptionKeypair(input.entityEncryptionPublicKey, input.entityEncryptionPrivateKey);
  const expanded = expandEffectiveHtlcFrameTxsWithOwners(input.state, input.proposalTxs);
  const effectiveInput = { ...input, proposalTxs: expanded.map(entry => entry.tx) };
  refuseInvalidInboundBindings(effectiveInput.proposalTxs);
  const inflight = inflightLayerPriming;
  if (inflight) await timePerfPhase('htlc.materialize.awaitPrime', () => inflight.done);
  // A fitted prefix of the candidate set is already covered by that pass.
  if (!inflight || !isPrefixOf(effectiveInput.proposalTxs, inflight.txs)) {
    await timePerfPhase('htlc.materialize.prime', () => primeInboundLayerDecryption(effectiveInput));
  }
  let entries: HtlcPreparedInfraContext['entries'];
  let originated: HtlcPreparedInfraContext['originated'];
  try {
    originated = await timePerfPhase('htlc.materialize.originated', () =>
      materializeOriginatedHtlcPayments({
        state: effectiveInput.state,
        proposalTxs: effectiveInput.proposalTxs,
        profiles: effectiveInput.profiles,
        height: effectiveInput.height,
        resolveRoute: effectiveInput.resolveRoute,
        assertRouteAuthority: effectiveInput.assertRouteAuthority,
        refusableDrafts: collectDrafts(expanded, owner => input.standingVotes.has(owner)),
      }),
    );
    entries = timePerfPhase('htlc.materialize.collect', () =>
      canonicalizeInboundEntries(collectInboundEntries(effectiveInput, originated)));
  } catch (error) {
    // Materialization expands signed commands before frame application. Match
    // application's recursive unwind using one ordered expansion so cumulative
    // multi-vote approvals rebind to the vote that crossed threshold.
    if (error instanceof MalformedEntityFrameInputError && error.frameTx !== undefined) {
      const owner = expanded.find(entry => entry.tx === error.frameTx)?.owner;
      if (owner) error.frameTx = owner;
    }
    throw error;
  }
  return { version: 1, entries, originated };
};

/** Validators reproduce proposer materialization from committed facts exactly. */
export const assertHtlcPreparedInfraContext = async (
  input: AssertHtlcPreparedInfraContextInput,
): Promise<void> => {
  const expanded = expandEffectiveHtlcFrameTxsWithOwners(input.state, input.proposalTxs);
  const effectiveProposalTxs = expanded.map(entry => entry.tx);
  const actual = validateHtlcPreparedInfraContext(input.context.htlc);
  const online = new Map(input.context.peerAssertions.map(assertion => [assertion.entityId, assertion.online]));
  const replayInput: MaterializeHtlcPreparedContextInput = {
    state: input.state,
    proposalTxs: effectiveProposalTxs,
    entityEncryptionPublicKey: input.state.entityEncryptionPublicKey,
    entityEncryptionPrivateKey: input.entityEncryptionPrivateKey,
    isEntityOnline: entityId => online.get(entityId),
    profiles: input.context.gossipProfiles,
    parentFrameHash: input.context.parentFrameHash,
    height: input.context.height,
    resolveRoute: async () => { throw new Error('HTLC_PAYMENT_VALIDATOR_ROUTE_RESOLUTION_FORBIDDEN'); },
    assertRouteAuthority: async () => { throw new Error('HTLC_PAYMENT_VALIDATOR_ROUTE_AUTHORITY_FORBIDDEN'); },
    standingVotes: new Set(),
  };
  assertEntityEncryptionKeypair(replayInput.entityEncryptionPublicKey, replayInput.entityEncryptionPrivateKey);
  assertOriginatedHtlcPayments({
    state: input.state,
    proposalTxs: effectiveProposalTxs,
    profiles: input.context.gossipProfiles,
    height: input.context.height,
    originated: actual.originated,
    refusableDrafts: collectDrafts(expanded),
  });
  const expectedEntries = canonicalizeInboundEntries(collectInboundEntries(replayInput, actual.originated));
  if (!canonicalConsensusValuesEqual(expectedEntries, actual.entries)) {
    const expectedKeys = expectedEntries.map(entry => preparedHtlcBindingKey(entry.binding));
    const actualKeys = actual.entries.map(entry => preparedHtlcBindingKey(entry.binding));
    const mismatchIndex = expectedKeys.findIndex((key, index) => key !== actualKeys[index]);
    const firstMismatch = mismatchIndex >= 0
      ? mismatchIndex
      : Math.min(expectedKeys.length, actualKeys.length);
    // Leader-supplied prepared HTLC context failed deterministic validator replay:
    // classify as a typed proposal rejection so one Byzantine leader cannot halt
    // validating Runtimes before quorum (local keypair checks above stay fail-stop).
    throw new MalformedEntityFrameInputError(
      'accountInput',
      `HTLC_PREPARED_INBOUND_REPLAY_MISMATCH:` +
      `expected=${expectedEntries.length}:actual=${actual.entries.length}:` +
      `index=${firstMismatch}:` +
      `expectedKey=${expectedKeys[firstMismatch] ?? 'missing'}:` +
      `actualKey=${actualKeys[firstMismatch] ?? 'missing'}`,
    );
  }
};
