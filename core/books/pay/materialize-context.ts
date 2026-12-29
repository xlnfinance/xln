import { hashHtlcSecret } from '../../protocol/htlc/utils';
import { keccakBytesHash } from '../../protocol/crypto/keccak-text';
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
  registerHtlcSecretCacheCleaner,
} from '../../protocol/htlc/multi-recipient';
import { encryptedHtlcLayer, hashEncryptedHtlcLayer } from '../../protocol/htlc/codec/onion-layer';
import type { EntityState, ProposalAction } from '../../entity/types';
import { findAccountKey } from '../../entity/tx/account-key';
import { FINANCIAL, resolveHtlcTimingProfile } from '../../config/constants';
import { requiredHubFee } from '../../pathfinding/fees';
import type { Profile } from '../../entity/profile';
import { assertOriginatedHtlcPayments, hashRawHtlcPaymentTx, materializeOriginatedHtlcPayments } from './payment-admission';
import type { EntityInfraContext } from '../../types/entity/infra-context';
import { canonicalConsensusValuesEqual } from '../../protocol/serialization/binary-codec';
import { validateHtlcPreparedInfraContext, validatePreparedHtlcBinding } from './prepared-context-validation';
import { getEffectiveEntityInputTxs } from '../../entity/consensus/output/envelope';
import {
  hashEntityProposalAction,
  resolveCanonicalEntityBoardShares,
} from '../../entity/auth/authorization';
import { createHash } from '../../support/platform-crypto';
import { normalizeAccountStateDomain } from '../../account/commitment/state-root';
import { cryptoPoolEnabled, decryptOnionLayersBatch, type OnionJobItem } from '../../protocol/crypto/crypto-pool';
import { countOp, OP_COUNTERS_ENABLED } from '../../support/performance/op-counters';
import { getPerfMs } from '../../support/time';
import { RecencyMemo } from '../../support/collections/recency-memo';
import { timePerfPhase } from '../../support/performance/profile';
import { compareStableText, safeStringify } from '../../protocol/serialization';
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
}>;

/**
 * Single O(N) ordered expansion of frame transactions matching reducer vote semantics:
 * - skips refused proposals (`proposal.refused !== undefined`)
 * - tracks committed + in-frame yes/no/abstain votes per proposal
 * - closes proposal when remaining voters cannot reach threshold
 * - expands each approved `entity_transaction` exactly once on the vote crossing threshold
 * - attributes every emitted child tx to its top-level `owner` command in `proposalTxs`
 */
export const expandEffectiveHtlcFrameTxsWithOwners = (
  state: EntityState,
  proposalTxs: readonly EntityTx[],
): ExpandedHtlcFrameTx[] => {
  const shares = resolveCanonicalEntityBoardShares(state.config);
  const totalShares = [...shares.bySigner.values()].reduce((sum, power) => sum + power, 0n);
  const nextNonceBySigner = new Map<string, bigint>();
  const stagedProposalsById = new Map<
    string,
    { proposer: string; action: ProposalAction; votes: Map<string, 'yes' | 'no' | 'abstain'> }
  >();
  const stagedVotesByProposal = new Map<string, Map<string, 'yes' | 'no' | 'abstain'>>();
  const closedInFrame = new Set<string>();

  type CommandCtx = { boardHash: string; boardEpoch: number; commandNonce: bigint };

  const expand = (tx: EntityTx, owner: EntityTx, cmdCtx?: CommandCtx): ExpandedHtlcFrameTx[] => {
    if (tx.type === 'entityCommand') {
      const data = tx.data;
      if (
        typeof data.authorSignerId !== 'string'
        || typeof data.boardHash !== 'string'
        || typeof data.boardEpoch !== 'number'
        || !Number.isSafeInteger(data.boardEpoch)
        || data.boardEpoch < 0
        || typeof data.nonce !== 'bigint'
      ) {
        return data.txs.flatMap(child => expand(child, owner));
      }
      const signer = data.authorSignerId.trim().toLowerCase();
      const boardHash = data.boardHash.toLowerCase();
      const boardEpoch = data.boardEpoch;
      const nonce = data.nonce;
      const nonceKey = `${boardHash}:${boardEpoch}:${signer}`;
      const storedNonces = state.entityCommandNonces;
      const expected = nextNonceBySigner.get(nonceKey) ?? (
        storedNonces
        && storedNonces.boardHash.toLowerCase() === boardHash
        && storedNonces.boardEpoch === boardEpoch
          ? (storedNonces.bySigner.get(signer)?.nonce ?? 0n) + 1n
          : 1n
      );
      if (nonce < expected) return [];
      if (nonce === expected) {
        nextNonceBySigner.set(nonceKey, expected + 1n);
        const nextCtx: CommandCtx = { boardHash, boardEpoch, commandNonce: nonce };
        return data.txs.flatMap(child => expand(child, owner, nextCtx));
      }
      return data.txs.flatMap(child => expand(child, owner));
    }
    if (tx.type === 'propose' && tx.data.action.type === 'entity_transaction') {
      const proposer = tx.data.proposer.trim().toLowerCase();
      const proposerShare = shares.bySigner.get(proposer) ?? 0n;
      if (proposerShare >= state.config.threshold) {
        return tx.data.action.data.txs.flatMap(child => expand(child, owner));
      }
      if (cmdCtx && proposerShare > 0n) {
        let actionHash: string;
        try {
          actionHash = hashEntityProposalAction(tx.data.action);
        } catch {
          return [];
        }
        const proposalData = safeStringify({
          actionHash,
          proposer,
          boardHash: cmdCtx.boardHash,
          boardEpoch: cmdCtx.boardEpoch,
          commandNonce: cmdCtx.commandNonce,
        });
        const proposalId = `prop_${createHash('sha256').update(proposalData).digest('hex')}`;
        if (!state.proposals.has(proposalId) && !stagedProposalsById.has(proposalId)) {
          stagedProposalsById.set(proposalId, {
            proposer,
            action: tx.data.action,
            votes: new Map([[proposer, 'yes']]),
          });
        }
      }
      return [];
    }
    if (tx.type === 'vote') {
      const proposalId = tx.data.proposalId;
      const committedProposal = state.proposals.get(proposalId);
      const proposal = committedProposal ?? stagedProposalsById.get(proposalId);
      if (!proposal || (committedProposal && committedProposal.refused !== undefined) || closedInFrame.has(proposalId)) return [];
      const voterId = tx.data.voter.trim().toLowerCase();
      let stagedVotes = stagedVotesByProposal.get(proposalId);
      if (!stagedVotes) {
        stagedVotes = new Map<string, 'yes' | 'no' | 'abstain'>();
        stagedVotesByProposal.set(proposalId, stagedVotes);
      }
      // Duplicate vote inside the same proposal or frame cannot add power or re-trigger execution.
      if (proposal.votes.has(voterId) || stagedVotes.has(voterId)) return [];

      let yesBefore = 0n;
      let nonYesBefore = 0n;
      for (const [signerId, rawVote] of proposal.votes.entries()) {
        const power = shares.bySigner.get(signerId) ?? 0n;
        const choice = typeof rawVote === 'object' ? rawVote.choice : rawVote;
        if (choice === 'yes') yesBefore += power;
        else nonYesBefore += power;
      }
      for (const [signerId, choice] of stagedVotes.entries()) {
        const power = shares.bySigner.get(signerId) ?? 0n;
        if (choice === 'yes') yesBefore += power;
        else nonYesBefore += power;
      }

      const choice = tx.data.choice;
      const voterShare = shares.bySigner.get(voterId) ?? 0n;
      stagedVotes.set(voterId, choice);
      if (choice !== 'yes') {
        const nonYesAfter = nonYesBefore + voterShare;
        if (totalShares > 0n && nonYesAfter >= totalShares - state.config.threshold + 1n) {
          closedInFrame.add(proposalId);
        }
        return [];
      }
      const yesAfter = yesBefore + voterShare;
      if (yesBefore < state.config.threshold && yesAfter >= state.config.threshold) {
        closedInFrame.add(proposalId);
        if (proposal.action.type === 'entity_transaction') {
          return proposal.action.data.txs.flatMap(child => expand(child, owner));
        }
      }
      return [];
    }
    return [{ tx, owner }];
  };

  // Preserve each top-level transaction (including runtimeOutput wrappers) as owner before unwrapping.
  return proposalTxs.flatMap(owner =>
    getEffectiveEntityInputTxs({ entityTxs: [owner] }).flatMap(tx => expand(tx, owner)),
  );
};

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
  if (!Number.isSafeInteger(proposal.frame.timestamp) || proposal.frame.timestamp < 0) {
    const rejected = new MalformedEntityFrameInputError(
      tx.type,
      'HTLC_PREPARED_FRAME_TIMESTAMP_INVALID',
    );
    rejected.frameTx = tx;
    throw rejected;
  }
  const hit = inboundBindingMemos.get(accountTx);
  if (
    hit &&
    hit.binding.accountFrameHash === proposal.frame.stateHash.toLowerCase() &&
    hit.binding.fromEntityId === tx.data.fromEntityId.toLowerCase()
  ) {
    // Every entry owns its binding (see buildInboundBinding on shared references).
    return { binding: { ...hit.binding, domain: { ...hit.binding.domain } }, contextHash: hit.contextHash };
  }
  // Peer-controlled terms are prepared before Account signature/semantic checks.
  // Attribute invalid bindings to their exact input so they cannot poison an
  // honest sibling transaction; cryptographic and storage failures still halt.
  let binding: PreparedHtlcEntry['binding'];
  try {
    binding = buildInboundBinding(tx, proposal, accountTx);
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
const privateKeyFingerprints = new Map<string, string>();
const DECRYPTED_ENVELOPE_MEMO_MAX = 65_536;
const PRIVATE_KEY_FINGERPRINT_MEMO_MAX = 256;

registerHtlcSecretCacheCleaner(() => {
  decryptedInboundEnvelopes.clear();
  privateKeyFingerprints.clear();
});

const getPrivateKeyFingerprint = (privateKey: string): string => {
  let fingerprint = privateKeyFingerprints.get(privateKey);
  if (fingerprint === undefined) {
    fingerprint = keccakBytesHash(new TextEncoder().encode(privateKey));
    if (privateKeyFingerprints.size >= PRIVATE_KEY_FINGERPRINT_MEMO_MAX) privateKeyFingerprints.clear();
    privateKeyFingerprints.set(privateKey, fingerprint);
  }
  return fingerprint;
};

const decryptInboundEnvelope = (
  input: MaterializeHtlcPreparedContextInput,
  accountTx: HtlcLockTx,
  binding: PreparedHtlcEntry['binding'],
  contextHash: string,
): PreparedEnvelope | PreparedHtlcEntry => {
  const privateKeyFingerprint = getPrivateKeyFingerprint(input.entityEncryptionPrivateKey);
  const key = `${input.entityEncryptionPublicKey}|${privateKeyFingerprint}|${binding.envelopeHash}|${contextHash}`;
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
const revealTooLate = (nowMs: number, timelock: bigint, chainId?: number): boolean => {
  const { enforcementReserveMs, minTimelockDeltaMs } = resolveHtlcTimingProfile(chainId);
  return timelock <= BigInt(nowMs) + BigInt(enforcementReserveMs) + BigInt(minTimelockDeltaMs);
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
  jHeight: number,
  proposalTimestamp: number,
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
  const effectiveNow = Math.max(input.state.timestamp, proposalTimestamp, account.currentFrame?.timestamp ?? 0);
  const { minTimelockDeltaMs } = resolveHtlcTimingProfile(jurisdiction?.chainId);
  const outboundTimelock = binding.timelock - BigInt(minTimelockDeltaMs);
  if (
    binding.timelock > BigInt(input.state.timestamp) + BigInt(maxHtlcHorizonMs(jurisdiction?.chainId))
    || outboundTimelock <= 0n
    || revealTooLate(effectiveNow, outboundTimelock, jurisdiction?.chainId)
    || binding.revealBeforeHeight - paymentRevealHeightDeltaBlocks(jurisdiction?.blockTimeMs, jurisdiction?.chainId)
      <= jHeight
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
  jHeight: number,
  proposalTimestamp: number,
): PreparedHtlcEntry => {
  const envelope = decryptInboundEnvelope(input, accountTx, binding, contextHash);
  if ('binding' in envelope) return envelope;
  if ('finalRecipient' in envelope) {
    // Ciphertext authentication proves its sender, not that its preimage pays this lock.
    if (hashHtlcSecret(envelope.secret) !== binding.hashlock) return reject(binding, 'ciphertext_invalid');
    const jurisdiction = input.state.config.jurisdiction;
    const effectiveNow = Math.max(input.state.timestamp, proposalTimestamp);
    // A late lock is already committed. Keep its secret: the payer gets the
    // cancel, its upstream is refunded, and no reveal can land out of time.
    if (
      binding.timelock > BigInt(input.state.timestamp) + BigInt(maxHtlcHorizonMs(jurisdiction?.chainId))
      || revealTooLate(effectiveNow, binding.timelock, jurisdiction?.chainId)
      || binding.revealBeforeHeight <= jHeight
    ) {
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
  return materializeForwardOutcome(
    input,
    binding,
    envelope,
    batchReservedByHopToken,
    extraReservedByHopTokenHashlock,
    jHeight,
    proposalTimestamp,
  );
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
  let jHeight = input.state.lastFinalizedJHeight;
  for (const tx of input.proposalTxs) {
    if (tx.type === 'j_event') {
      jHeight = Math.max(jHeight, tx.data.scannedThroughHeight);
      continue;
    }
    if (tx.type === 'j_anchor') {
      jHeight = Math.max(jHeight, tx.data.anchorHeight);
      continue;
    }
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
      const entry = materializeInboundEntry(
        input,
        accountTx,
        binding,
        contextHash,
        reservedView,
        extraView,
        jHeight,
        proposal.frame.timestamp,
      );
      if (!existing) decidedByBindingKey.set(frameHashlockKey, entry);
      entries.push({ entry, ownerTx: tx });
    }
  }
  return entries;
};

/**
 * Exact ordered-prefix fingerprint available to WAL replay without repeating
 * X25519 decryption. A persisted context can only describe a FIFO proposal
 * prefix whose inbound binding set is exactly this set.
 */
/** Every HTLC fact of the infra context that these transactions need: inbound locks and originated payments. */
export const collectHtlcContextKeys = (
  state: EntityState,
  proposalTxs: readonly EntityTx[],
): string[] => {
  const keys = getEffectiveHtlcFrameTxs(state, proposalTxs).flatMap(tx => {
    if (tx.type === 'htlcPayment') return [hashRawHtlcPaymentTx(tx)];
    if (tx.type !== 'accountInput') return [];
    const proposal = accountInputProposal(tx.data);
    if (!proposal) return [];
    return proposal.frame.accountTxs.flatMap(accountTx =>
      accountTx.type === 'htlc_lock' && accountTx.data.envelope !== undefined
        ? [preparedHtlcBindingKey(inboundBindingWithContext(tx, proposal, accountTx).binding)]
        : []);
  });
  return [...new Set(keys)].sort(compareStableText);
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
  const effectiveInput = { ...input, proposalTxs: getEffectiveHtlcFrameTxs(input.state, input.proposalTxs) };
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
      }),
    );
    entries = timePerfPhase('htlc.materialize.collect', () =>
      canonicalizeInboundEntries(collectInboundEntries(effectiveInput, originated)));
  } catch (error) {
    // Materialization expands signed commands before frame application. Match
    // application's recursive unwind using one ordered expansion so cumulative
    // multi-vote approvals rebind to the vote that crossed threshold.
    if (error instanceof MalformedEntityFrameInputError && error.frameTx !== undefined) {
      const expanded = expandEffectiveHtlcFrameTxsWithOwners(input.state, input.proposalTxs);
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
  const effectiveProposalTxs = getEffectiveHtlcFrameTxs(input.state, input.proposalTxs);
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
  };
  assertEntityEncryptionKeypair(replayInput.entityEncryptionPublicKey, replayInput.entityEncryptionPrivateKey);
  assertOriginatedHtlcPayments({
    state: input.state,
    proposalTxs: effectiveProposalTxs,
    profiles: input.context.gossipProfiles,
    height: input.context.height,
    originated: actual.originated,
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
