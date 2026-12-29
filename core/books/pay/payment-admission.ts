import { mutualHubCapacity } from '../../pathfinding/capacity';
import { sameAccountStateDomain } from '../../account/commitment/state-root';
import { canProcessAccountTxForDisputeStatus } from '../../account/consensus/dispute/policy';
import { HTLC, LIMITS, TOKENS } from '../../config/constants';
import type { BookIntentSlotWriter } from '../../entity/books/book-intents';
import { committedAvailableOutboundCapacity } from './outbound-capacity';
import {
  buildRoutingProfileIndex,
  lookupUniqueRoutingProfile,
  quoteHtlcPaymentRouteWithIndex,
  type RoutingProfile,
  type RoutingProfileIndex,
} from '../../pathfinding/htlc-quote';
import { resolvePaymentDeadlineWindow } from '../../protocol/payments/delivery';
import { createOnionEnvelopes } from '../../protocol/htlc/codec/envelope';
import {
  calculateHopRevealHeight,
  calculateHopTimelock,
  hashHtlcSecret,
  routeHasLoop,
} from '../../protocol/htlc/utils';
import {
  canonicalConsensusValuesEqual,
  encodeCanonicalConsensusBytes,
} from '../../protocol/serialization/binary-codec';
import { isWellFormed, keccakBytesHash } from '../../protocol/crypto/keccak-text';
import { getDeterministicHtlcTestSecret } from '../../protocol/htlc/test-secret-capability';
import type { EntityInfraContext } from '../../types/entity/infra-context';
import type { PreparedOriginatedHtlcPayment } from '../../types/entity/htlc-infra-context';
import type { EntityTx } from '../../types/entity-tx';
import { getErrorCode } from '../../protocol/errors/coded-error';
import { FailureDispositionError, rejectFailure } from '../../protocol/errors/failure-taxonomy';
import { toJHeight, toUnixMs } from '../../protocol/units';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import { bytesToHex, hexToBytes } from '../../support/bytes/hex-bytes';
import { createStructuredLogger, shortHash } from '../../support/logger';

const paymentLog = createStructuredLogger('books.pay');

const HTLC_PROFILE_ERROR_CODES: ReadonlySet<string> = new Set([
  'HTLC_PAYMENT_PROFILE_MATCH_COUNT',
  'HTLC_PAYMENT_PROFILE_TOKEN_NOT_ADVERTISED',
  'HTLC_PAYMENT_PROFILE_ACCOUNT_MISSING',
]);
import { compareStableText } from '../../protocol/serialization';
import type { Profile } from '../../entity/profile';
import type { EntityState } from '../../entity/types';
import type { AccountStateDomain } from '../../types/account';
import { MalformedEntityFrameInputError } from '../../entity/tx/processing/invariant-errors';

type HtlcPaymentTx = Extract<EntityTx, { type: 'htlcPayment' }>;

/** Only J inputs earlier in this frame can raise the height a payment sees. */
export const paymentJHeightAfter = (height: number, tx: EntityTx): number => {
  if (tx.type === 'j_event') return Math.max(height, tx.data.scannedThroughHeight);
  if (tx.type === 'j_anchor') return Math.max(height, tx.data.anchorHeight);
  return height;
};

/** The certified J input is applied before the payment in the same frame.
 * Using the parent height expires a new lock when catch-up exceeds its window.
 * Consensus authenticates the J range; later inputs cannot influence earlier payments.
 */
function* originatedPaymentInputs(state: EntityState, txs: readonly EntityTx[]) {
  let jHeight = state.lastFinalizedJHeight;
  for (const tx of txs) {
    jHeight = paymentJHeightAfter(jHeight, tx);
    if (tx.type === 'htlcPayment') yield { tx, jHeight };
  }
}

function rejectHtlcPayment(message: string): never {
  throw rejectFailure('HTLC_PAYMENT_INVALID', message);
}

const entityId = (value: unknown, code: string): string => {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) return rejectHtlcPayment(code);
  return normalized;
};

const positive = (value: unknown, code: string): bigint => {
  if (typeof value !== 'bigint' || value <= 0n || value > UINT256_MAX) return rejectHtlcPayment(code);
  return value;
};

const assertRawHtlcPayment = (tx: HtlcPaymentTx): void => {
  const allowed = new Set(['amount', 'deliveryMode', 'maxSenderDebit', 'route', 'targetEntityId', 'tokenId', 'description', 'hashlock', 'startedAtMs']);
  if (Object.keys(tx.data).some(key => !allowed.has(key))) rejectHtlcPayment('HTLC_PAYMENT_FIELDS_INVALID');
  if (!Number.isSafeInteger(tx.data.tokenId) || tx.data.tokenId < 0 || tx.data.tokenId > TOKENS.MAX_TOKEN_ID) {
    rejectHtlcPayment('HTLC_PAYMENT_TOKEN_INVALID');
  }
  positive(tx.data.amount, 'HTLC_PAYMENT_AMOUNT_INVALID');
  positive(tx.data.maxSenderDebit, 'HTLC_PAYMENT_MAX_SENDER_DEBIT_INVALID');
  if (tx.data.maxSenderDebit < tx.data.amount) rejectHtlcPayment('HTLC_PAYMENT_MAX_SENDER_DEBIT_BELOW_AMOUNT');
  if (tx.data.deliveryMode !== 'instant' && tx.data.deliveryMode !== 'async') rejectHtlcPayment('HTLC_PAYMENT_DELIVERY_MODE_INVALID');
  if (tx.data.description !== undefined && (
    typeof tx.data.description !== 'string'
    || tx.data.description !== tx.data.description.trim()
    // A validator checks this itself: the proposer's frame skips the entry validator.
    || !isWellFormed(tx.data.description)
    || new TextEncoder().encode(tx.data.description).byteLength > LIMITS.MAX_ENTITY_HTLC_NOTE_LENGTH
  )) rejectHtlcPayment('HTLC_PAYMENT_DESCRIPTION_INVALID');
  if (tx.data.hashlock !== undefined && !/^0x[0-9a-f]{64}$/.test(tx.data.hashlock)) {
    rejectHtlcPayment('HTLC_PAYMENT_HASHLOCK_INVALID');
  }
};

// `lookupUniqueRoutingProfile` throws a plain Error (shared with htlc-quote.ts's
// non-peer-rejectable callers); every HTLC payment call site here is
// peer-rejectable data, so rewrap its message through rejectHtlcPayment to
// keep the FailureDispositionError('reject', ...) disposition unchanged.
const uniqueProfile = (index: RoutingProfileIndex, id: string): RoutingProfile => {
  try {
    return lookupUniqueRoutingProfile(index, id);
  } catch (error) {
    return rejectHtlcPayment(error instanceof Error ? error.message : String(error));
  }
};

/**
 * Proposer and co-validators price a route through this one boundary. The
 * leader picks both the route and the Profiles, so a hop that never advertised
 * the token must reject the proposal; a plain Error would halt every honest
 * co-validator that replays it.
 */
const quoteOriginRoute = (index: RoutingProfileIndex, route: readonly string[], tx: HtlcPaymentTx) => {
  try {
    return quoteHtlcPaymentRouteWithIndex(index, [...route], tx.data.tokenId, tx.data.amount);
  } catch (error) {
    const code = getErrorCode(error);
    if (code && HTLC_PROFILE_ERROR_CODES.has(code) && error instanceof Error) return rejectHtlcPayment(error.message);
    throw error;
  }
};

// Validate all hops, including the first (which pays no routing fee).
const hopAccountDomain = (
  index: RoutingProfileIndex,
  from: string,
  to: string,
  tokenId: number,
): AccountStateDomain => {
  const owner = uniqueProfile(index, from);
  const peer = uniqueProfile(index, to);
  const fromAccount = owner.accounts.find(row => row.counterpartyId.toLowerCase() === to);
  const toAccount = peer.accounts.find(row => row.counterpartyId.toLowerCase() === from);
  if (owner.metadata.isHub && peer.metadata.isHub &&
      (!fromAccount || !mutualHubCapacity(owner, peer, fromAccount, tokenId))) {
    return rejectHtlcPayment(`HTLC_PAYMENT_PROFILE_ACCOUNT_MISSING:${from}:${to}`);
  }
  if (fromAccount && toAccount) {
    if (!sameAccountStateDomain(fromAccount.domain, toAccount.domain)) {
      rejectHtlcPayment(`HTLC_PAYMENT_PROFILE_ACCOUNT_DOMAIN_MISMATCH:${from}:${to}`);
    }
    return fromAccount.domain;
  }
  const soleAccount = fromAccount ?? toAccount;
  if (!soleAccount) return rejectHtlcPayment(`HTLC_PAYMENT_PROFILE_ACCOUNT_MISSING:${from}:${to}`);
  return soleAccount.domain;
};

/** The Account domain of every hop. The source must be this Entity, and its first hop must be the Account it holds. */
const originHopDomains = (
  state: EntityState,
  profileIndex: RoutingProfileIndex,
  route: readonly string[],
  tokenId: number,
): AccountStateDomain[] => {
  const [source, ...hops] = route;
  if (!source) return rejectHtlcPayment('HTLC_PAYMENT_ROUTE_INVALID');
  if (uniqueProfile(profileIndex, source).entityEncryptionPublicKey !== state.entityEncryptionPublicKey) {
    rejectHtlcPayment('HTLC_PAYMENT_SOURCE_PROFILE_KEY_MISMATCH');
  }
  for (const hop of hops.slice(0, -1)) {
    if (uniqueProfile(profileIndex, hop).metadata?.isHub !== true) {
      rejectHtlcPayment(`HTLC_PAYMENT_ROUTE_NON_HUB_INTERMEDIATE:${hop}`);
    }
  }
  let from = source;
  return hops.map((to, index) => {
    const domain = hopAccountDomain(profileIndex, from, to, tokenId);
    if (index === 0) {
      const local = state.accounts.get(to);
      if (!local || !sameAccountStateDomain(local.state.domain, domain)) {
        rejectHtlcPayment(`HTLC_PAYMENT_SOURCE_ACCOUNT_DOMAIN_MISMATCH:${source}:${to}`);
      }
    }
    from = to;
    return domain;
  });
};

const normalizeRoute = (raw: readonly string[], source: string, target: string): string[] => {
  const route = raw.map(value => entityId(value, 'HTLC_PAYMENT_ROUTE_ENTITY_INVALID'));
  if (route.length < 2 || route[0] !== source || route.at(-1) !== target) rejectHtlcPayment('HTLC_PAYMENT_ROUTE_INVALID');
  if (route.length - 1 > HTLC.MAX_HOPS) rejectHtlcPayment('HTLC_PAYMENT_ROUTE_TOO_LONG');
  if (routeHasLoop(route)) rejectHtlcPayment('HTLC_PAYMENT_ROUTE_LOOP');
  return route;
};

export const hashRawHtlcPaymentTx = (tx: HtlcPaymentTx): string =>
  keccakBytesHash(encodeCanonicalConsensusBytes(tx));

/**
 * Proposer-only entropy, created before Entity consensus starts. The preimage
 * is never put in the Entity transaction or prepared context; only the target
 * ciphertext contains it. Validator replay therefore cannot reconstruct the
 * bearer secret from the shared Entity decryption key.
 */
export const generateHtlcPaymentPreimage = (): string =>
  bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));

const generateHtlcEphemeralPrivateKey = (deterministicTestSeed?: string): string => {
  const bytes = deterministicTestSeed === undefined
    ? globalThis.crypto.getRandomValues(new Uint8Array(32))
    : hexToBytes(keccakBytesHash(new TextEncoder().encode(deterministicTestSeed)));
  // Make the serialized private scalar canonical before noble applies the same
  // RFC 7748 clamping internally.
  bytes[0] = (bytes[0] ?? 0) & 248;
  bytes[31] = ((bytes[31] ?? 0) & 127) | 64;
  return bytesToHex(bytes);
};

type OriginSelection = Pick<PreparedOriginatedHtlcPayment, 'targetEntityId' | 'route' | 'hashlock'>;

/** What the payer signs for this route at this frame: the proposer writes these terms, a validator derives them again. */
const originTerms = (
  state: EntityState,
  profileIndex: RoutingProfileIndex,
  tx: HtlcPaymentTx,
  jHeight: number,
  { targetEntityId, route, hashlock }: OriginSelection,
): { terms: Omit<PreparedOriginatedHtlcPayment, 'txHash' | 'envelope'>; hopForwardAmounts: Map<string, bigint> } => {
  const { tokenId, amount: recipientAmount, description = '', deliveryMode, maxSenderDebit } = tx.data;
  const startedAtMs = tx.data.startedAtMs ?? state.timestamp;
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs !== state.timestamp) rejectHtlcPayment('HTLC_PAYMENT_STARTED_AT_INVALID');
  const { senderLockAmount, hopForwardAmounts } = quoteOriginRoute(profileIndex, route, tx);
  if (senderLockAmount > maxSenderDebit) rejectHtlcPayment('HTLC_PAYMENT_MAX_SENDER_DEBIT_EXCEEDED');
  const { blockTimeMs, chainId } = state.config.jurisdiction ?? {};
  const totalHops = route.length - 1;
  const window = resolvePaymentDeadlineWindow({
    blockTimeMs,
    chainId,
    mode: deliveryMode,
    runtimeJHeight: toJHeight(jHeight),
    timestamp: toUnixMs(startedAtMs),
    totalHops,
  });
  const nextHopEntityId = route[1];
  if (!nextHopEntityId) return rejectHtlcPayment('HTLC_PAYMENT_ROUTE_INVALID');
  return {
    hopForwardAmounts,
    terms: {
      targetEntityId, tokenId, recipientAmount, route, description, deliveryMode, startedAtMs,
      hashlock, senderLockAmount, maxSenderDebit, totalFee: senderLockAmount - recipientAmount,
      timelock: calculateHopTimelock(window.baseTimelock, 0, chainId),
      revealBeforeHeight: calculateHopRevealHeight(window.baseHeight, 0, totalHops, blockTimeMs, chainId),
      nextHopEntityId,
    },
  };
};

type OriginatedPaymentsInput = Readonly<{
  state: EntityState;
  proposalTxs: readonly EntityTx[];
  profiles: readonly Profile[];
  /** Each approved payment that may close with its whole proposal unprepared. */
  refusableDrafts: ReadonlyMap<EntityTx, string>;
}>;

export const materializeOriginatedHtlcPayments = async (
  input: OriginatedPaymentsInput & {
    resolveRoute(tx: HtlcPaymentTx): Promise<readonly string[]>;
    assertRouteAuthority(route: readonly string[]): Promise<void>;
  },
): Promise<PreparedOriginatedHtlcPayment[]> => {
  let prepared: { draftId: string | undefined; payment: PreparedOriginatedHtlcPayment }[] = [];
  const refusedDrafts = new Set<string>();
  const proposalHashlocks = new Set<string>();
  const proposalTxHashes = new Set<string>();
  const profileIndex = buildRoutingProfileIndex(input.profiles);
  for (const { tx: candidate, jHeight } of originatedPaymentInputs(input.state, input.proposalTxs)) {
    const draftId = input.refusableDrafts.get(candidate);
    if (draftId !== undefined && refusedDrafts.has(draftId)) continue;
    try {
      assertRawHtlcPayment(candidate);
      const source = entityId(input.state.entityId, 'HTLC_PAYMENT_SOURCE_INVALID');
      const target = entityId(candidate.data.targetEntityId, 'HTLC_PAYMENT_TARGET_INVALID');
      const selectedRoute = candidate.data.route.length > 0 ? candidate.data.route : await input.resolveRoute(candidate);
      const route = normalizeRoute(selectedRoute, source, target);
      const txHash = hashRawHtlcPaymentTx(candidate);
      // Equal raw payments share one prepared entry. Reject the later owner
      // inside this attribution boundary so an honest sibling can certify.
      if (proposalTxHashes.has(txHash)) rejectHtlcPayment(`HTLC_PAYMENT_TX_DUPLICATE:${txHash}`);
      const localSecret = getDeterministicHtlcTestSecret(candidate);
      const secret = localSecret ?? generateHtlcPaymentPreimage();
      const hashlock = hashHtlcSecret(secret);
      if (candidate.data.hashlock !== undefined && candidate.data.hashlock !== hashlock) {
        rejectHtlcPayment('HTLC_PAYMENT_HASHLOCK_MISMATCH');
      }
      if (input.state.paybook.entries.has(hashlock) || proposalHashlocks.has(hashlock)) {
        rejectHtlcPayment(`HTLC_PAYMENT_HASHLOCK_ALREADY_ACTIVE:${hashlock}`);
      }
      const { terms, hopForwardAmounts } = originTerms(
        input.state, profileIndex, candidate, jHeight, { targetEntityId: target, route, hashlock },
      );
      const domains = originHopDomains(input.state, profileIndex, route, terms.tokenId);
      const publicKeys = new Map(route.map(id => [id, uniqueProfile(profileIndex, id).entityEncryptionPublicKey]));
      const jurisdiction = input.state.config.jurisdiction;
      let keyIndex = 0;
      await input.assertRouteAuthority(route);
      const envelope = await createOnionEnvelopes(
        route, secret, publicKeys, domains,
        hopForwardAmounts, candidate.data.description, terms.startedAtMs,
        { ...terms, blockTimeMs: jurisdiction?.blockTimeMs, chainId: jurisdiction?.chainId },
        () => generateHtlcEphemeralPrivateKey(
          localSecret === undefined ? undefined : `${txHash}:${keyIndex++}`,
        ),
      );
      prepared.push({ draftId, payment: { txHash, ...terms, envelope } });
      proposalTxHashes.add(txHash);
      proposalHashlocks.add(hashlock);
    } catch (error) {
      if (!(error instanceof FailureDispositionError) || error.disposition !== 'reject') throw error;
      if (draftId !== undefined) {
        // A draft runs whole or not at all, so none of its payments keeps a prepared entry.
        refusedDrafts.add(draftId);
        for (const { payment } of prepared.filter(entry => entry.draftId === draftId)) {
          proposalTxHashes.delete(payment.txHash);
          proposalHashlocks.delete(payment.hashlock);
        }
        prepared = prepared.filter(entry => entry.draftId !== draftId);
        paymentLog.warn('draft.payment_unprepared', { proposal: shortHash(draftId), reason: error.message });
        continue;
      }
      // The originating signer owns this raw payment. Evict its exact tx so
      // another accepted payment in the same candidate can still certify.
      const rejected = new MalformedEntityFrameInputError(candidate.type, error.message);
      rejected.frameTx = candidate;
      throw rejected;
    }
  }
  return prepared
    .map(({ payment }) => payment)
    .sort((left, right) => compareStableText(left.txHash, right.txHash));
};

const assertPreparedOrigin = (
  state: EntityState,
  jHeight: number,
  profileIndex: RoutingProfileIndex,
  tx: HtlcPaymentTx,
  origin: PreparedOriginatedHtlcPayment,
): void => {
  const source = entityId(state.entityId, 'HTLC_PAYMENT_SOURCE_INVALID');
  const target = entityId(tx.data.targetEntityId, 'HTLC_PAYMENT_TARGET_INVALID');
  const route = normalizeRoute(origin.route, source, target);
  if (tx.data.route.length > 0 && !canonicalConsensusValuesEqual(route, normalizeRoute(tx.data.route, source, target))) {
    rejectHtlcPayment(`HTLC_PAYMENT_PREPARED_ROUTE_MISMATCH:${origin.txHash}`);
  }
  originHopDomains(state, profileIndex, route, tx.data.tokenId);
  const { terms } = originTerms(state, profileIndex, tx, jHeight, {
    targetEntityId: tx.data.targetEntityId.toLowerCase(), route: origin.route, hashlock: origin.hashlock,
  });
  if (tx.data.hashlock !== undefined && tx.data.hashlock !== origin.hashlock) {
    rejectHtlcPayment(`HTLC_PAYMENT_PREPARED_HASHLOCK_MISMATCH:${origin.txHash}`);
  }
  for (const [key, value] of Object.entries(terms)) {
    if (origin[key as keyof typeof terms] !== value) rejectHtlcPayment(`HTLC_PAYMENT_PREPARED_${key.toUpperCase()}_MISMATCH:${origin.txHash}`);
  }
};

/** Validators authenticate public payment facts but never recreate proposer entropy. */
export const assertOriginatedHtlcPayments = (
  input: OriginatedPaymentsInput & { originated: readonly PreparedOriginatedHtlcPayment[] },
): void => {
  const expected = [...originatedPaymentInputs(input.state, input.proposalTxs)].map(({ tx, jHeight }) =>
    ({ tx, jHeight, txHash: hashRawHtlcPaymentTx(tx), draftId: input.refusableDrafts.get(tx) }));
  const unused = new Map(input.originated.map(origin => [origin.txHash, origin]));
  if (unused.size !== input.originated.length) rejectHtlcPayment('HTLC_PAYMENT_PREPARED_ORIGIN_COUNT_MISMATCH');
  const draftIsPrepared = new Map<string, boolean>();
  const isPrepared = (draftId: string): boolean => {
    const known = draftIsPrepared.get(draftId);
    if (known !== undefined) return known;
    const hashes = expected.flatMap(entry => entry.draftId === draftId ? [entry.txHash] : []);
    const complete = new Set(hashes).size === hashes.length && hashes.every(hash => unused.has(hash));
    draftIsPrepared.set(draftId, complete);
    return complete;
  };
  const proposalHashlocks = new Set<string>();
  const profileIndex = buildRoutingProfileIndex(input.profiles);
  for (const { tx, jHeight, txHash, draftId } of expected) {
    if (draftId !== undefined && !isPrepared(draftId)) continue;
    assertRawHtlcPayment(tx);
    const origin = unused.get(txHash);
    if (!origin) rejectHtlcPayment(`HTLC_PAYMENT_PREPARED_CONTEXT_REQUIRED:${txHash}`);
    unused.delete(txHash);
    if (input.state.paybook.entries.has(origin.hashlock) || proposalHashlocks.has(origin.hashlock)) {
      rejectHtlcPayment(`HTLC_PAYMENT_HASHLOCK_ALREADY_ACTIVE:${origin.hashlock}`);
    }
    proposalHashlocks.add(origin.hashlock);
    assertPreparedOrigin(input.state, jHeight, profileIndex, tx, origin);
  }
  if (unused.size > 0) rejectHtlcPayment('HTLC_PAYMENT_PREPARED_ORIGIN_COUNT_MISMATCH');
};

export const validatePreparedHtlcPayment = (
  state: EntityState,
  tx: HtlcPaymentTx,
  infraContext: EntityInfraContext | undefined,
  hasPaybookEntry: (hashlock: string) => boolean = hashlock => state.paybook.entries.has(hashlock),
  bookIntentSlot?: BookIntentSlotWriter,
  hasStage1SettledOutboundLock?: (accountId: string, hashlock: string, iAmLeft: boolean) => boolean,
): PreparedOriginatedHtlcPayment | 'account_in_dispute' => {
  assertRawHtlcPayment(tx);
  if (!infraContext) rejectHtlcPayment('HTLC_PAYMENT_INFRA_CONTEXT_REQUIRED');
  const txHash = hashRawHtlcPaymentTx(tx);
  const prepared = infraContext.htlc.originated.find(entry => entry.txHash === txHash);
  if (!prepared) {
    const available = infraContext.htlc.originated.slice(0, 8).map(entry => entry.txHash).join(',');
    rejectHtlcPayment(
      `HTLC_PAYMENT_PREPARED_CONTEXT_REQUIRED:${txHash}:` +
      `available=${infraContext.htlc.originated.length}[${available}]`,
    );
  }
  if (prepared.targetEntityId !== tx.data.targetEntityId.toLowerCase()
    || prepared.tokenId !== tx.data.tokenId || prepared.recipientAmount !== tx.data.amount
    || prepared.maxSenderDebit !== tx.data.maxSenderDebit || prepared.deliveryMode !== tx.data.deliveryMode
    || (tx.data.startedAtMs !== undefined && prepared.startedAtMs !== tx.data.startedAtMs)) {
    rejectHtlcPayment(`HTLC_PAYMENT_PREPARED_CONTEXT_MISMATCH:${txHash}`);
  }
  if (hasPaybookEntry(prepared.hashlock)) {
    rejectHtlcPayment(`HTLC_PAYMENT_HASHLOCK_ALREADY_ACTIVE:${prepared.hashlock}`);
  }
  const account = state.accounts.get(prepared.nextHopEntityId);
  if (!account) rejectHtlcPayment(`HTLC_PAYMENT_OUTBOUND_ACCOUNT_UNAVAILABLE:${txHash}`);
  // Refused, it would take the dispute of the same command along.
  if (!canProcessAccountTxForDisputeStatus(account.status)) return 'account_in_dispute';
  const available = committedAvailableOutboundCapacity(state, prepared.nextHopEntityId, prepared.tokenId, {
    bookIntentSlot,
    hasStage1SettledOutboundLock: hasStage1SettledOutboundLock
      ? (hashlock, iAmLeft) => hasStage1SettledOutboundLock(prepared.nextHopEntityId, hashlock, iAmLeft)
      : undefined,
  });
  if (available < prepared.senderLockAmount) {
    rejectHtlcPayment(`HTLC_PAYMENT_OUTBOUND_CAPACITY_INSUFFICIENT:${txHash}`);
  }
  return prepared;
};
