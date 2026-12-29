import { hashHtlcSecret } from '../../protocol/htlc/utils';
import { paymentRevealHeightDeltaBlocks } from '../../types/finance/payment';
import { maxHtlcHorizonMs, maxInstantWindowMs } from '../../account/htlc-deadline';

import { MalformedEntityFrameInputError, RefusedInputs } from '../../entity/tx/processing/invariant-errors';
import { deriveDelta } from '../../account/utils';
import { getAccountPerspective } from '../../account/state/perspective';
import { accountInputProposal } from '../../account/consensus/flush';
import type { AccountReplica, AccountTx } from '../../types/account';
import type { EntityTx } from '../../types/entity-tx';
import {
  preparedHtlcBindingKey,
  type HtlcPreparedInfraContext,
  type PreparedHtlcEntry,
} from '../../types/entity/htlc-infra-context';
import { computeHtlcEnvelopeContextHash } from '../../protocol/htlc/codec/envelope';
import {
  assertEntityEncryptionKeypair,
  assertOpaqueHtlcCiphertext,
  decryptOpaqueHtlcBytes,
  hashOpaqueHtlcCiphertext,
  HtlcCiphertextAuthenticationError,
  isDecryptedOpaqueHtlcLayerPrimed,
  primeDecryptedOpaqueHtlcLayer,
  type OpaqueHtlcCiphertext,
} from '../../protocol/htlc/multi-recipient';
import { decodeOnionLayer, type DecodedOnionLayer } from '../../protocol/htlc/codec/onion';
import type { EntityState, ProposalAction } from '../../entity/types';
import { deriveProposalIdentity, tallyProposalVotes, type ProposalVote } from '../../entity/tx/processing/proposals';
import { normalizeEntityRef } from '../../support/boundary-guards';
import { FINANCIAL, resolveHtlcTimingProfile } from '../../config/constants';
import { requiredHubFee } from '../../pathfinding/fees';
import type { Profile } from '../../entity/profile';
import {
  assertOriginatedHtlcPayments, hashRawHtlcPaymentTx, materializeOriginatedHtlcPayments, paymentJHeightAfter,
} from './payment-admission';
import type { EntityInfraContext } from '../../types/entity/infra-context';
import { canonicalConsensusValuesEqual } from '../../protocol/serialization/binary-codec';
import { validateHtlcPreparedInfraContext, validatePreparedHtlcBinding } from './prepared-context-validation';
import { getEffectiveEntityInputTxs } from '../../entity/consensus/output/envelope';
import { createEntityCommandRunReader, readEntityCommandSlot, type EntityCommandSlot } from '../../entity/command';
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
 * The caller confirms with `keep` each transaction that the frame takes; only its command numbers and votes count.
 * A command that the reducer would refuse needs no care here: it takes the whole attempt down.
 */
export const createEffectiveFrameReader = (state: EntityState): Readonly<{
  read(owner: EntityTx): ExpandedHtlcFrameTx[];
  keep(): void;
}> => {
  const shares = resolveCanonicalEntityBoardShares(state.config);
  const commands = createEntityCommandRunReader(state);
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
    if (!proposal || !shares.bySigner.has(voter) || proposal.votes.has(voter)) return [];
    const votes = new Map(proposal.votes).set(voter, tx.data.choice);
    const { outcome } = tallyProposalVotes(votes, state.config);
    pending.set(draftId, outcome === 'open' ? { action: proposal.action, votes } : null);
    return outcome === 'approved' && proposal.action.type === 'entity_transaction'
      ? proposal.action.data.txs.map(child => ({ tx: child, owner, draftId }))
      : [];
  };

  const expand = (tx: EntityTx, owner: EntityTx, command?: EntityCommandSlot): ExpandedHtlcFrameTx[] => {
    if (tx.type === 'entityCommand') {
      const slot = readEntityCommandSlot(tx.data);
      return commands.runs(slot) ? tx.data.txs.flatMap(child => expand(child, owner, slot)) : [];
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
      commands.begin();
      pending.clear();
      pendingAsked.length = 0;
      // Preserve each top-level transaction (including runtimeOutput wrappers) as owner before unwrapping.
      return getEffectiveEntityInputTxs({ entityTxs: [owner] }).flatMap(tx => expand(tx, owner));
    },
    keep() {
      commands.keep();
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

export const createHtlcTxExpander = (state: EntityState) => {
  const reader = createEffectiveFrameReader(state);
  return (owner: EntityTx): EntityTx[] => {
    const effective = reader.read(owner);
    reader.keep();
    return effective.map(entry => entry.tx);
  };
};

/** Eviction needs the top-level command that made this payment effective, including earlier votes in this frame. */
export const findHtlcFrameOwner = (
  state: EntityState,
  frameTxs: readonly EntityTx[],
  matches: (child: EntityTx) => boolean,
): EntityTx | undefined => {
  const expand = createHtlcTxExpander(state);
  return frameTxs.find(tx => expand(tx).some(matches));
};

const reject = (
  binding: PreparedHtlcEntry['binding'],
  reason: Extract<PreparedHtlcEntry['outcome'], { kind: 'reject' }>['reason'],
): PreparedHtlcEntry => ({ binding, outcome: { kind: 'reject', reason } });

type AccountInputTx = Extract<EntityTx, { type: 'accountInput' }>;
type HtlcLockTx = Extract<AccountTx, { type: 'htlc_lock' }>;
type InboundLock = Readonly<{
  tx: AccountInputTx;
  frame: NonNullable<ReturnType<typeof accountInputProposal>>['frame'];
  lock: HtlcLockTx;
  layer: OpaqueHtlcCiphertext;
}>;

const malformedInbound = (tx: AccountInputTx, error: unknown): MalformedEntityFrameInputError => {
  const rejected = new MalformedEntityFrameInputError(tx.type, error instanceof Error ? error.message : String(error));
  rejected.frameTx = tx;
  return rejected;
};

/** The inbound locks of one transaction that carry an onion layer for this Entity. */
function* inboundLocks(tx: EntityTx): Generator<InboundLock> {
  const proposal = tx.type === 'accountInput' ? accountInputProposal(tx.data) : undefined;
  if (tx.type !== 'accountInput' || !proposal) return;
  for (const lock of proposal.frame.accountTxs) {
    if (lock.type !== 'htlc_lock' || lock.data.envelope === undefined) continue;
    if (!Number.isSafeInteger(proposal.frame.timestamp) || proposal.frame.timestamp < 0) {
      throw malformedInbound(tx, 'HTLC_PREPARED_FRAME_TIMESTAMP_INVALID');
    }
    let layer: OpaqueHtlcCiphertext;
    try {
      layer = assertOpaqueHtlcCiphertext(lock.data.envelope);
    } catch (error) {
      throw malformedInbound(tx, error);
    }
    yield { tx, frame: proposal.frame, lock, layer };
  }
}

// Ingress priming, wire fitting and materialization all derive the same
// binding and AAD context hash from one lock tx object; derive once per object.
type InboundBindingMemo = { binding: PreparedHtlcEntry['binding']; contextHash: string };
const inboundBindingMemos = new RecencyMemo<HtlcLockTx, InboundBindingMemo>(16_384);

const inboundBindingWithContext = (inbound: InboundLock): InboundBindingMemo => {
  const { tx, frame, lock } = inbound;
  const hit = inboundBindingMemos.get(lock);
  if (
    hit &&
    hit.binding.accountFrameHash === frame.stateHash.toLowerCase() &&
    hit.binding.fromEntityId === tx.data.fromEntityId.toLowerCase()
  ) {
    // Every entry owns its binding (see buildInboundBinding on shared references).
    return { binding: { ...hit.binding, domain: { ...hit.binding.domain } }, contextHash: hit.contextHash };
  }
  const envelopeHash = hashOpaqueHtlcCiphertext(inbound.layer);
  let binding: PreparedHtlcEntry['binding'];
  // Peer-controlled terms are prepared before Account signature/semantic checks.
  // Attribute invalid bindings to their exact input so they cannot poison an
  // honest sibling transaction; cryptographic and storage failures still halt.
  try {
    binding = buildInboundBinding(inbound, envelopeHash);
    validatePreparedHtlcBinding(binding);
  } catch (error) {
    throw malformedInbound(tx, error);
  }
  const contextHash = computeHtlcEnvelopeContextHash(binding);
  const entry = { binding, contextHash };
  inboundBindingMemos.set(lock, entry);
  return entry;
};

const buildInboundBinding = ({ tx, frame, lock }: InboundLock, envelopeHash: string): PreparedHtlcEntry['binding'] => {
  const { lockId, hashlock, tokenId, amount, timelock, revealBeforeHeight } = lock.data;
  if (lockId.toLowerCase() !== hashlock.toLowerCase()) {
    throw new Error(`PAYBOOK_LOCK_ID_MUST_EQUAL_HASHLOCK:${lockId}:${hashlock}`);
  }
  return {
    fromEntityId: tx.data.fromEntityId.toLowerCase(),
    toEntityId: tx.data.toEntityId.toLowerCase(),
    // Each binding owns canonical domain bytes. Reusing one input object across
    // batched locks makes protocol values depend on JavaScript object identity
    // and triggers Bun's known repeated-reference structuredClone corruption.
    domain: normalizeAccountStateDomain(tx.data.domain, 'HTLC_PREPARED_DOMAIN'),
    accountFrameHash: frame.stateHash.toLowerCase(),
    accountHeight: frame.height,
    envelopeHash,
    hashlock: hashlock.toLowerCase(),
    tokenId,
    amount,
    timelock,
    revealBeforeHeight,
  };
};

/** The layer this Entity can read, or why it refuses the lock. The decrypted bytes are memoized below this call. */
const openInboundLayer = (
  input: MaterializeHtlcPreparedContextInput,
  layer: OpaqueHtlcCiphertext,
  contextHash: string,
): DecodedOnionLayer | 'decrypt_failed' | 'ciphertext_invalid' => {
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
    return 'decrypt_failed';
  }
  try {
    return decodeOnionLayer(plaintext);
  } catch {
    return 'ciphertext_invalid';
  }
};

/** One walk over the frame; both maps grow while the walk reserves outbound capacity. */
type InboundPass = MaterializeHtlcPreparedContextInput & {
  jHeight: number;
  readCapacity: ReturnType<typeof createInboundCapacityReader>;
  reservedByHopToken: Map<string, bigint>;
  extraReservedByHashlock: Map<string, bigint>;
};

/**
 * The reveal must reach the payer before its enforcement reserve begins.
 * Allow one delta for that trip. A hub also spends one delta forwarding the lock,
 * so judge the shorter outbound deadline against the latest Account clock.
 */
const deadlineUnsafe = (
  { state, jHeight }: InboundPass,
  binding: PreparedHtlcEntry['binding'],
  proposalTimestamp: number,
  outbound?: AccountReplica,
): boolean => {
  const { chainId, blockTimeMs } = state.config.jurisdiction ?? {};
  if (binding.timelock > BigInt(state.timestamp) + BigInt(maxHtlcHorizonMs(chainId))) return true;
  const { enforcementReserveMs, minTimelockDeltaMs } = resolveHtlcTimingProfile(chainId);
  const now = Math.max(state.timestamp, proposalTimestamp, outbound?.currentFrame?.timestamp ?? 0);
  const delta = BigInt(minTimelockDeltaMs);
  const timelock = outbound ? binding.timelock - delta : binding.timelock;
  if (timelock <= BigInt(now) + BigInt(enforcementReserveMs) + delta) return true;
  const heightDelta = outbound ? paymentRevealHeightDeltaBlocks(blockTimeMs, chainId) : 0;
  return binding.revealBeforeHeight - heightDelta <= jHeight;
};

/** An Account in a dispute takes no new lock or payment. */
const openAccount = (state: EntityState, entityId: string): AccountReplica | undefined => {
  const account = state.accounts.get(normalizeEntityRef(entityId));
  return account && canProcessAccountTxForDisputeStatus(account.status) ? account : undefined;
};

const materializeForwardOutcome = (
  input: InboundPass,
  binding: PreparedHtlcEntry['binding'],
  envelope: Exclude<DecodedOnionLayer, { finalRecipient: unknown }>,
  proposalTimestamp: number,
): PreparedHtlcEntry => {
  const { nextHop: nextHopEntityId } = envelope;
  const account = openAccount(input.state, nextHopEntityId);
  // Without a refusal the payer waits for the deadline to get the money back.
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
  const reservationKey = hopTokenReservationKey(nextHopEntityId, binding.tokenId);
  const reserved = input.reservedByHopToken.get(reservationKey) ?? 0n;
  const hashlockKey = `${reservationKey}\0${binding.hashlock}`;
  const priorExtra = input.extraReservedByHashlock.get(hashlockKey) ?? 0n;
  const { available, existingObligation } = input.readCapacity(
    nextHopEntityId, binding.tokenId, reserved - priorExtra, binding.hashlock,
  );
  if (available < forwardAmount) return reject(binding, 'insufficient_capacity');
  const requiredFee = requiredHubFee(input.state.hubRebalanceConfig, binding.amount, capacity);
  if (binding.amount - forwardAmount < requiredFee) return reject(binding, 'fee_below_policy');
  if (deadlineUnsafe(input, binding, proposalTimestamp, account)) return reject(binding, 'deadline_unsafe');
  const newExtra = forwardAmount > existingObligation ? forwardAmount - existingObligation : 0n;
  if (newExtra > priorExtra) {
    input.extraReservedByHashlock.set(hashlockKey, newExtra);
    input.reservedByHopToken.set(reservationKey, reserved + (newExtra - priorExtra));
  }
  return {
    binding,
    outcome: {
      kind: 'forward',
      nextHopEntityId,
      forwardAmount,
      innerEnvelope: envelope.innerEnvelope,
    },
  };
};

const materializeInboundEntry = (
  input: InboundPass,
  { layer, frame }: InboundLock,
  { binding, contextHash }: InboundBindingMemo,
): PreparedHtlcEntry => {
  const envelope = openInboundLayer(input, layer, contextHash);
  if (typeof envelope === 'string') return reject(binding, envelope);
  if ('finalRecipient' in envelope) {
    // Ciphertext authentication proves its sender, not that its preimage pays this lock.
    const { secret, description, startedAtMs } = envelope;
    if (hashHtlcSecret(secret) !== binding.hashlock) return reject(binding, 'ciphertext_invalid');
    // A late lock is already committed. Keep its secret: the payer gets the
    // cancel, its upstream is refunded, and no reveal can land out of time.
    if (deadlineUnsafe(input, binding, frame.timestamp)) return reject(binding, 'deadline_unsafe');
    return {
      binding,
      outcome: {
        kind: 'final', secret,
        ...(description !== undefined ? { description } : {}),
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      },
    };
  }
  return materializeForwardOutcome(input, binding, envelope, frame.timestamp);
};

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
  return openAccount(state, nextHop) && { nextHop, tokenId, amount: debit };
};

const reserveIfAvailable = (input: InboundPass, accountId: string, tokenId: number, amount: bigint): void => {
  const key = hopTokenReservationKey(accountId, tokenId);
  const reserved = input.reservedByHopToken.get(key) ?? 0n;
  if (input.readCapacity(accountId, tokenId, reserved).available >= amount) {
    input.reservedByHopToken.set(key, reserved + amount);
  }
};

/**
 * The decision for every inbound lock, in frame order because earlier transactions reserve capacity, sorted by key.
 *
 * One Account frame can reach a proposer twice in the same Runtime frame — a
 * peer retransmits, or the same proposal arrives over two transports — and
 * batching makes that ordinary rather than rare, because a wider frame covers
 * a wider delivery window. Two materializations of the same lock are the same
 * fact, so an identical repeat collapses and reserves nothing again. A genuine contradiction, two
 * different locks claimed for one frame and hashlock, is the sending peer's
 * frame: reject that accountInput (the proposer evicts it, a validator rejects
 * the proposal) instead of halting before Account validation could run.
 */
const materializeInboundEntries = (
  request: MaterializeHtlcPreparedContextInput,
  originated: HtlcPreparedInfraContext['originated'],
): PreparedHtlcEntry[] => {
  const input: InboundPass = {
    ...request,
    jHeight: request.state.lastFinalizedJHeight,
    readCapacity: createInboundCapacityReader(request.state),
    reservedByHopToken: new Map(),
    extraReservedByHashlock: new Map(),
  };
  const originatedByTxHash = new Map(originated.map(origin => [origin.txHash, origin]));
  const decided = new Map<string, { entry: PreparedHtlcEntry; conflicts: AccountInputTx[] }>();
  for (const tx of input.proposalTxs) {
    input.jHeight = paymentJHeightAfter(input.jHeight, tx);
    if (tx.type === 'htlcPayment') {
      const origin = originatedByTxHash.get(hashRawHtlcPaymentTx(tx));
      if (!origin || !openAccount(input.state, origin.nextHopEntityId)) continue;
      reserveIfAvailable(input, origin.nextHopEntityId, origin.tokenId, origin.senderLockAmount);
    } else if (tx.type === 'directPayment') {
      const direct = validDirectPaymentReservation(input.state, tx);
      if (direct) reserveIfAvailable(input, direct.nextHop, direct.tokenId, direct.amount);
    }
    for (const inbound of inboundLocks(tx)) {
      const bound = inboundBindingWithContext(inbound);
      const key = preparedHtlcBindingKey(bound.binding);
      const existing = decided.get(key);
      if (!existing) decided.set(key, { entry: materializeInboundEntry(input, inbound, bound), conflicts: [] });
      else if (!canonicalConsensusValuesEqual(existing.entry.binding, bound.binding)) existing.conflicts.push(inbound.tx);
    }
  }
  const entries = [...decided.values()];
  const decorated = entries.map(owned => ({ key: preparedHtlcBindingKey(owned.entry.binding), ...owned }));
  decorated.sort((left, right) => compareStableText(left.key, right.key));
  const refused = new RefusedInputs();
  for (const { key, conflicts } of decorated) {
    for (const tx of conflicts) {
      refused.judge(tx.data, () => {
        const rejected = new MalformedEntityFrameInputError(tx.type, `HTLC_PREPARED_BINDING_CONFLICT:${key}`);
        rejected.frameTx = tx;
        throw rejected;
      });
    }
  }
  refused.throwIfAny();
  return decorated.map(({ entry }) => entry);
};

/**
 * Exact ordered-prefix fingerprint available to WAL replay without repeating
 * X25519 decryption. A persisted context can only describe a FIFO proposal
 * prefix whose inbound binding set is exactly this set.
 *
 * Every HTLC fact of the infra context that these transactions need: inbound locks and originated payments.
 */
export const collectHtlcContextKeys = (effectiveTxs: readonly EntityTx[]): string[] => {
  const keys = effectiveTxs.flatMap(tx => tx.type === 'htlcPayment'
    ? [hashRawHtlcPaymentTx(tx)]
    : Array.from(inboundLocks(tx), inbound => preparedHtlcBindingKey(inboundBindingWithContext(inbound).binding)));
  return [...new Set(keys)].sort(compareStableText);
};

/** Peer terms are judged once, for all inputs together; every later read of a binding meets the memo. */
const refuseInvalidInboundBindings = (proposalTxs: readonly EntityTx[]): void => {
  const refused = new RefusedInputs();
  for (const tx of proposalTxs) {
    refused.judge(tx.data, () => {
      for (const inbound of inboundLocks(tx)) inboundBindingWithContext(inbound);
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
type LayerPriming = { txs: readonly EntityTx[]; done: Promise<void> };
let inflightLayerPriming: LayerPriming | null = null;

const primeFrameLayers = (input: LayerPrimingInput): LayerPriming => {
  const txs = getEffectiveHtlcFrameTxs(input.state, input.proposalTxs);
  return { txs, done: primeInboundLayerDecryption({ ...input, proposalTxs: txs }).catch(() => undefined) };
};

/** Fire-and-forget: decrypt this proposal's inbound layers on the pool while the main thread selects/fits. */
export const startInboundLayerPriming = (input: LayerPrimingInput): void => {
  if (!cryptoPoolEnabled()) return;
  const entry = primeFrameLayers(input);
  inflightLayerPriming = entry;
  void entry.done.finally(() => {
    if (inflightLayerPriming === entry) inflightLayerPriming = null;
  });
};

/**
 * Ingress priming: inputs arrive while the main thread is still applying the
 * previous frame, so pool decryption started here overlaps real work. Results
 * only warm the layer memo; nothing is awaited.
 */
export const primeInboundLayersAtIngress = (input: LayerPrimingInput): void => {
  if (cryptoPoolEnabled()) void primeFrameLayers(input).done;
};

const isPrefixOf = (prefix: readonly EntityTx[], whole: readonly EntityTx[]): boolean =>
  prefix.length <= whole.length && prefix.every((tx, index) => whole[index] === tx);

const primeInboundLayerDecryption = async (input: LayerPrimingInput): Promise<void> => {
  if (!cryptoPoolEnabled()) return;
  const startedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  const items: OnionJobItem[] = [];
  for (const tx of input.proposalTxs) {
    for (const inbound of inboundLocks(tx)) {
      const { contextHash } = inboundBindingWithContext(inbound);
      if (isDecryptedOpaqueHtlcLayerPrimed(inbound.layer, input.entityEncryptionPublicKey, contextHash)) continue;
      items.push({
        ciphertext: inbound.layer,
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
  let entries: HtlcPreparedInfraContext['entries'];
  let originated: HtlcPreparedInfraContext['originated'];
  try {
    refuseInvalidInboundBindings(effectiveInput.proposalTxs);
    const inflight = inflightLayerPriming;
    if (inflight) await timePerfPhase('htlc.materialize.awaitPrime', () => inflight.done);
    // A fitted prefix of the candidate set is already covered by that pass.
    if (!inflight || !isPrefixOf(effectiveInput.proposalTxs, inflight.txs)) {
      await timePerfPhase('htlc.materialize.prime', () => primeInboundLayerDecryption(effectiveInput));
    }
    originated = await timePerfPhase('htlc.materialize.originated', () =>
      materializeOriginatedHtlcPayments({
        ...effectiveInput,
        refusableDrafts: collectDrafts(expanded, owner => input.standingVotes.has(owner)),
      }),
    );
    entries = timePerfPhase('htlc.materialize.collect', () =>
      materializeInboundEntries(effectiveInput, originated));
  } catch (error) {
    // Materialization expands signed commands before frame application. Match
    // application's recursive unwind: evict the atomic admitted command, never
    // mutate its signed child list or consume a rejected command's nonce.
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
    standingVotes: new Set(),
    assertRouteAuthority: async () => { throw new Error('HTLC_PAYMENT_VALIDATOR_ROUTE_AUTHORITY_FORBIDDEN'); },
    resolveRoute: async () => { throw new Error('HTLC_PAYMENT_VALIDATOR_ROUTE_RESOLUTION_FORBIDDEN'); },
  };
  assertEntityEncryptionKeypair(replayInput.entityEncryptionPublicKey, replayInput.entityEncryptionPrivateKey);
  assertOriginatedHtlcPayments({ ...replayInput, originated: actual.originated, refusableDrafts: collectDrafts(expanded) });
  const expectedEntries = materializeInboundEntries(replayInput, actual.originated);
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
