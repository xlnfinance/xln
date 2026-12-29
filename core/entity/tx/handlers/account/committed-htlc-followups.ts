import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import { canProcessAccountTxForDisputeStatus } from '../../../../account/consensus/dispute/policy';
import { paymentRevealHeightDeltaBlocks } from '../../../../types/finance/payment';
import type {
  AccountFrame,
  AccountOutput,
  AccountInput,
  AccountTx,
  HtlcLock,
} from '../../../../types/account';
import type { EntityCandidateEffect, EntityState, PaybookEntry } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { HEAVY_LOGS } from '../../../../support/debug-flags';
import { assertOpaqueHtlcCiphertext, hashOpaqueHtlcCiphertext } from '../../../../protocol/htlc/multi-recipient';
import {
  armPaymentSecretAckTimeout,
  htlcFailedEvent,
  programPaymentTermination,
  recordPaymentSecret,
} from '../../../../books/pay/lifecycle';
import { buildHtlcFinalizedEventPayload, buildHtlcReceivedEventPayload } from '../../../../protocol/htlc/events';
import { createStructuredLogger } from '../../../../support/logger';
import type { AccountTxTarget } from './orderbook/queue';
import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';
import {
  isHtlcRefusalReason,
  preparedHtlcBindingKey,
  type PreparedHtlcEntry,
} from '../../../../types/entity/htlc-infra-context';
import { readUncommittedHtlcEnds } from '../../../../account/input/mempool';
import { LIMITS, resolveHtlcTimingProfile } from '../../../../config/constants';
import { halt } from '../../processing/failures';
import { hasInboundPayment } from '../../../../books/pay/views';
import { countOp } from '../../../../support/performance/op-counters';
import { sameAccountStateDomain } from '../../../../account/commitment/state-root';
import type { AccountFailedHtlcLock } from '../../../../account/consensus/types';
import type { BookIntentSlotWriter } from '../../../books/book-intents';
import type { ApplyEntityTxOptions } from '../../apply';

const accountFollowupLog = createStructuredLogger('account.followup');

export type HtlcFollowupContext = Pick<
  ApplyEntityTxOptions, 'bookIntentSlot' | 'infraContext' | 'preparedHtlcEntriesByBinding'
> & {
  env: EntityRuntimeContext;
  newState: EntityState;
  input: AccountInput;
  accountTxs: AccountTxTarget[];
  candidateEffects: EntityCandidateEffect[];
  /** Every prepared entry of this Entity frame serves one lock. */
  consumedPreparedHtlcBindings: Set<string>;
  /** Our waiting ends for the locks of one peer frame. No queue changes while the followups of its input run. */
  waitingEnds?: { frame: AccountFrame; hashlocks: ReadonlySet<string> };
};

type RevealedSecret = { secret: string; hashlock: string };
type DirectPaymentForward = Extract<AccountOutput, { kind: 'directPaymentForward' }>;

const paymentEventFacts = (
  env: EntityRuntimeContext | undefined,
  state: EntityState,
  { amount, tokenId, startedAtMs, description }: PaybookEntry,
) => {
  const jurisdictionId = String(state.config?.jurisdiction?.name || env?.activeJurisdiction || '').trim();
  return {
    ...(amount !== undefined ? { amount } : {}),
    ...(tokenId !== undefined ? { tokenId } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(description ? { description } : {}),
    ...(jurisdictionId ? { jurisdictionId } : {}),
  };
};

export const htlcReceivedEvent = (
  env: EntityRuntimeContext | undefined,
  state: EntityState,
  route: PaybookEntry,
  fromEntity: string,
  hashlock: string,
  lockId: string,
): EntityCandidateEffect => ({
  kind: 'runtimeEvent',
  eventName: 'HtlcReceived',
  data: buildHtlcReceivedEventPayload({
    ...paymentEventFacts(env, state, route),
    entityId: state.entityId, fromEntity, toEntity: state.entityId, hashlock, lockId, receivedAtMs: state.timestamp,
  }),
});

export const htlcFinalizedEvent = (
  env: EntityRuntimeContext | undefined,
  state: EntityState,
  route: PaybookEntry,
  hashlock: string,
  secret: string,
): EntityCandidateEffect => ({
  kind: 'runtimeEvent',
  eventName: 'HtlcFinalized',
  data: buildHtlcFinalizedEventPayload({
    ...paymentEventFacts(env, state, route),
    ...(route.outboundEntity ? { toEntity: route.outboundEntity } : {}),
    entityId: state.entityId, fromEntity: state.entityId, hashlock, lockId: hashlock, secret,
    finalizedAtMs: state.timestamp,
  }),
});

const htlcError = (accountId: string, lockId: string, reason: string): AccountTxTarget =>
  ({ accountId, tx: { type: 'htlc_resolve', data: { lockId, outcome: 'error', reason } } });

export const htlcSecret = (accountId: string, lockId: string, secret: string): AccountTxTarget =>
  ({ accountId, tx: { type: 'htlc_resolve', data: { lockId, outcome: 'secret', secret } } });

/** The secret came back from downstream: the forwarding fee is earned, and the payer of this Entity, if any, pays now. */
export const settleRevealedPayment = (
  state: EntityState,
  accountTxs: AccountTxTarget[],
  route: PaybookEntry,
  hashlock: string,
  secret: string,
  bookIntentSlot: BookIntentSlotWriter,
): void => {
  recordPaymentSecret(state, route, secret, bookIntentSlot);
  if (!hasInboundPayment(route) || route.inboundSettled) return;
  accountTxs.push(htlcSecret(route.inboundEntity, hashlock, secret));
  // Never also resolve an originated self-cycle's outbound lock here.
  // The same entity may be both route origin and terminal recipient, but
  // each intermediary must still learn the preimage from its committed
  // downstream Account frame and propagate it upstream. Closing the first
  // and last legs together would hide a broken middle-hop propagation path
  // and can leave asymmetric commitments across a crash or dispute.
  armPaymentSecretAckTimeout(state, route);
};

const requirePreparedHtlcEntry = (
  ctx: HtlcFollowupContext,
  lock: HtlcLock,
  committedFrame: AccountFrame,
): PreparedHtlcEntry => {
  const envelopeHash = lock.envelopeHash?.toLowerCase();
  const prepared = ctx.infraContext && envelopeHash !== undefined
    ? ctx.preparedHtlcEntriesByBinding?.get(
        `${committedFrame.stateHash.toLowerCase()}:${lock.lockId.toLowerCase()}`,
      )
    : undefined;
  if (!prepared) throw new Error(`HTLC_PREPARED_CONTEXT_REQUIRED:${lock.lockId}`);
  const key = preparedHtlcBindingKey(prepared.binding);
  if (ctx.consumedPreparedHtlcBindings.has(key)) throw new Error(`HTLC_PREPARED_CONTEXT_REUSED:${key}`);
  ctx.consumedPreparedHtlcBindings.add(key);
  const binding = prepared.binding;
  if (
    binding.fromEntityId !== ctx.input.fromEntityId.toLowerCase()
    || binding.toEntityId !== ctx.input.toEntityId.toLowerCase()
    || binding.accountHeight !== committedFrame.height
    || binding.accountFrameHash !== committedFrame.stateHash.toLowerCase()
    || binding.envelopeHash !== envelopeHash
    || !sameAccountStateDomain(binding.domain, ctx.input.domain)
    || binding.hashlock !== lock.hashlock.toLowerCase()
    || binding.tokenId !== lock.tokenId
    || binding.amount !== lock.amount
    || binding.timelock !== lock.timelock
    || binding.revealBeforeHeight !== lock.revealBeforeHeight
  ) throw new Error(`HTLC_PREPARED_BINDING_MISMATCH:${lock.lockId}`);
  return prepared;
};

// The payee knows our hashlock and secret. Without equal token and amount it
// could send one unit back and have our full payment reported as received.
const closesOwnCircularPayment = (
  route: PaybookEntry | undefined, lock: HtlcLock, outcome: PreparedHtlcEntry['outcome'],
): boolean => outcome.kind === 'final' && route?.originated === true && !hasInboundPayment(route)
  && route.tokenId === lock.tokenId && route.amount === lock.amount;

/** We are the payee: collect the lock with the secret that the onion brought. */
const receiveFinalPayment = (
  ctx: HtlcFollowupContext,
  lock: HtlcLock,
  outcome: Extract<PreparedHtlcEntry['outcome'], { kind: 'final' }>,
  { closedByFrame, closesOwnPayment }: Readonly<{ closedByFrame: boolean; closesOwnPayment: boolean }>,
): void => {
  const { newState, bookIntentSlot, accountTxs } = ctx;
  const inboundEntity = ctx.input.fromEntityId.toLowerCase();
  if (hashHtlcSecret(outcome.secret).toLowerCase() !== lock.hashlock.toLowerCase()) {
    throw new MalformedEntityFrameInputError('htlc_lock', `HTLC_PREPARED_FINAL_SECRET_MISMATCH:${lock.hashlock}`);
  }
  const route: PaybookEntry | undefined = closesOwnPayment
    ? bookIntentSlot.getPaybookEntryForWrite(newState, lock.hashlock)
    : {
        hashlock: lock.hashlock, tokenId: lock.tokenId, amount: lock.amount,
        ...(outcome.startedAtMs !== undefined ? { startedAtMs: outcome.startedAtMs } : {}),
        ...(outcome.description ? { description: outcome.description } : {}),
        createdTimestamp: newState.timestamp,
      };
  if (!route) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${lock.hashlock}`);
  // Persist the verified preimage before the payer can withhold its ACK.
  route.inboundEntity = inboundEntity;
  route.secret = outcome.secret.toLowerCase();
  countOp('htlc.inbound.final');
  if (closedByFrame) {
    // The payer has paid in this very frame: no ACK to wait for. Only a payment to ourselves still has its first leg open.
    route.inboundSettled = true;
    ctx.candidateEffects.push(htlcReceivedEvent(ctx.env, newState, route, inboundEntity, lock.hashlock, lock.lockId));
    return;
  }
  armPaymentSecretAckTimeout(newState, route);
  if (!closesOwnPayment) bookIntentSlot.putPaybookEntry(newState, lock.hashlock, route);
  accountTxs.push(htlcSecret(inboundEntity, lock.lockId, route.secret));
};

const isOurEndWaiting = (ctx: HtlcFollowupContext, frame: AccountFrame, lock: HtlcLock): boolean => {
  if (ctx.waitingEnds?.frame !== frame) {
    const inboundEntity = ctx.input.fromEntityId.toLowerCase();
    const account = ctx.newState.accounts.get(inboundEntity);
    const locked = new Set(frame.accountTxs.flatMap(tx => tx.type === 'htlc_lock' ? [tx.data.hashlock.toLowerCase()] : []));
    ctx.waitingEnds = { frame, hashlocks: account ? readUncommittedHtlcEnds(
      account, locked, ctx.env.accountAuthorityEntityStage?.stagedAccountTxs(inboundEntity),
    ) : new Set() };
  }
  return ctx.waitingEnds.hashlocks.has(lock.hashlock.toLowerCase());
};

const applyPreparedHtlcOutcome = (
  ctx: HtlcFollowupContext,
  frame: AccountFrame,
  lock: HtlcLock,
  { outcome }: PreparedHtlcEntry,
  closedByFrame: boolean,
): void => {
  const { newState, bookIntentSlot, accountTxs } = ctx;
  // A payer may open and close a payment in one frame. Its end would find no lock and only fill our queue.
  const queueEnd = (end: AccountTxTarget): void => { if (!closedByFrame) accountTxs.push(end); };
  const inboundEntity = ctx.input.fromEntityId.toLowerCase();
  if (lock.lockId.toLowerCase() !== lock.hashlock.toLowerCase()) {
    throw new Error(`PAYBOOK_LOCK_ID_MUST_EQUAL_HASHLOCK:${lock.lockId}:${lock.hashlock}`);
  }
  const existingRoute = bookIntentSlot.getPaybookEntry(newState, lock.hashlock);
  const closesOriginatedSelfCycle = closesOwnCircularPayment(existingRoute, lock, outcome);
  const refuseLock = (reason: string): void => {
    queueEnd(htlcError(inboundEntity, lock.lockId, reason));
    countOp(`htlc.inbound.reject.${reason}`);
  };
  if (existingRoute && !closesOriginatedSelfCycle) return refuseLock('hashlock_already_active');
  if (outcome.kind === 'reject') return refuseLock(outcome.reason);
  // Our end of an older payment with this hashlock is not signed by the payer yet. It names only the hashlock, so it would
  // also close this lock and give the payer its money back, while the next hop still collects ours.
  if (!closedByFrame && isOurEndWaiting(ctx, frame, lock)) return refuseLock('hashlock_already_active');
  if (outcome.kind === 'final') {
    receiveFinalPayment(ctx, lock, outcome, { closedByFrame, closesOwnPayment: closesOriginatedSelfCycle });
    return;
  }
  const outboundTimelock =
    lock.timelock - BigInt(resolveHtlcTimingProfile(newState.config.jurisdiction?.chainId).minTimelockDeltaMs);
  const outboundRevealBeforeHeight = lock.revealBeforeHeight - paymentRevealHeightDeltaBlocks(
    newState.config.jurisdiction?.blockTimeMs,
    newState.config.jurisdiction?.chainId,
  );
  if (outboundTimelock <= 0n || outboundRevealBeforeHeight <= 0n) {
    queueEnd(htlcError(inboundEntity, lock.lockId, 'deadline_unsafe'));
    countOp('htlc.inbound.reject.deadline_unsafe');
    return;
  }
  const nextHopAccount = newState.accounts.get(outcome.nextHopEntityId);
  // Work staged by this Account frame enters a mempool only after its last tx; overflowing there rejects the whole
  // Entity proposal. All staged work counts against this hop, so the bound needs no scan per lock.
  const nextHopOutstanding = accountTxs.length +
    (ctx.env.accountAuthorityEntityStage?.stagedAccountTxs(outcome.nextHopEntityId).length ?? 0) +
    (nextHopAccount?.mempool.length ?? 0) + (nextHopAccount?.pendingFrame?.accountTxs.length ?? 0);
  // The context saw the next hop before this frame, and a dispute may have closed it since.
  const refusal = !nextHopAccount || !canProcessAccountTxForDisputeStatus(nextHopAccount.status) ? 'next_hop_account_missing'
    : nextHopOutstanding >= LIMITS.ACCOUNT_MEMPOOL_SIZE ? 'next_hop_busy' : undefined;
  if (refusal) {
    queueEnd(htlcError(inboundEntity, lock.lockId, refusal));
    countOp(`htlc.inbound.reject.${refusal}`);
    return;
  }
  bookIntentSlot.putPaybookEntry(newState, lock.hashlock, {
    hashlock: lock.hashlock, tokenId: lock.tokenId, amount: lock.amount,
    inboundEntity,
    // Only the secret lets a payer close its own fresh lock: the payment is received, and its lock needs no end later.
    ...(closedByFrame ? { inboundSettled: true as const } : {}),
    outboundEntity: outcome.nextHopEntityId,
    pendingFee: lock.amount - outcome.forwardAmount,
    createdTimestamp: newState.timestamp,
  });
  ctx.candidateEffects.push({
    kind: 'runtimeEvent',
    eventName: 'HtlcForwardAccepted',
    data: { entityId: newState.entityId, hashlock: lock.hashlock },
  });
  accountTxs.push({ accountId: outcome.nextHopEntityId, tx: { type: 'htlc_lock', data: {
    lockId: lock.hashlock, hashlock: lock.hashlock, tokenId: lock.tokenId,
    amount: outcome.forwardAmount,
    timelock: outboundTimelock,
    revealBeforeHeight: outboundRevealBeforeHeight,
    envelope: outcome.innerEnvelope,
  } } });
  countOp('htlc.inbound.forward');
};

/** Whether the lock at this place of the frame is closed further on in the same frame. */
export const readLocksClosedByFrame = ({ accountTxs }: Pick<AccountFrame, 'accountTxs'>): ((at: number) => boolean) => {
  const lastEnd = new Map<string, number>();
  for (const [at, tx] of accountTxs.entries()) if (tx.type === 'htlc_resolve') lastEnd.set(tx.data.lockId.toLowerCase(), at);
  return at => {
    const tx = accountTxs[at];
    return tx?.type === 'htlc_lock' && (lastEnd.get(tx.data.lockId.toLowerCase()) ?? -1) > at;
  };
};

/**
 * Account replay validates only canonical opaque bytes and their committed
 * hash. The owning Entity frame consumes its required prepared context in the
 * same transition; no post-commit forward action exists.
 */
export function applyCommittedHtlcLockFollowup(
  ctx: HtlcFollowupContext,
  accountTx: AccountTx,
  committedFrame: AccountFrame,
  proposerIsLeft: boolean,
  committedViaNewFrame: boolean,
  closedByFrame = false,
): void {
  if (accountTx.type !== 'htlc_lock') return;
  // Only the Entity receiving a peer proposal decrypts and advances the onion.
  // The proposer later replays the same frame on ACK solely to commit its own
  // outbound Account state; requiring recipient context there would execute the
  // payment twice and ask the sender to decrypt ciphertext addressed to its peer.
  if (!committedViaNewFrame) return;
  if (accountTx.data.envelope === undefined) return;
  const layer = assertOpaqueHtlcCiphertext(accountTx.data.envelope);
  if (!Number.isSafeInteger(committedFrame.height) || committedFrame.height <= 0) {
    throw halt('HTLC_COMMITTED_FRAME_HEIGHT_INVALID', committedFrame.height);
  }
  // The committed frame is the signed authority for this exact lock. Reading
  // it back from a mirrored Account body forced the Rust cutover to ship the
  // whole tree between its inbound and outbound visits. These fields are the
  // canonical lock constructor used by both engines; rejected locks never
  // appear in `frame.accountTxs`.
  const lock: HtlcLock = {
    lockId: accountTx.data.lockId,
    hashlock: accountTx.data.hashlock,
    timelock: accountTx.data.timelock,
    revealBeforeHeight: accountTx.data.revealBeforeHeight,
    amount: accountTx.data.amount,
    tokenId: accountTx.data.tokenId,
    senderIsLeft: proposerIsLeft,
    // The Account handler stamps the pre-proposal height. The containing
    // frame is exactly the next height (proposal/frame.ts); using the frame
    // height here would synthesize a different lock than either engine did.
    createdHeight: committedFrame.height - 1,
    createdTimestamp: committedFrame.timestamp,
    envelopeHash: hashOpaqueHtlcCiphertext(layer),
  };
  const prepared = requirePreparedHtlcEntry(ctx, lock, committedFrame);
  // A hashlock is the Entity-wide identity of one live routed payment. Without
  // this guard, a peer can commit a second lock through another Account and
  // replace the honest route below. The eventual preimage would then settle
  // the attacker's inbound lock while the honest upstream lock times out,
  // transferring the hub's outbound principal. The Account lock is already
  // committed, so reject only that colliding lock and preserve the first route.
  applyPreparedHtlcOutcome(ctx, committedFrame, lock, prepared, closedByFrame);
}

export function applyDirectPaymentForwardFollowups(
  ctx: HtlcFollowupContext,
  forwards: readonly DirectPaymentForward[],
): void {
  const { newState, accountTxs } = ctx;
  for (const [forwardIndex, forward] of forwards.entries()) {
    const nextHop = forward.route.length > 1 ? forward.route[1] : undefined;
    if (!nextHop) {
      throw new Error(`ROUTED_PAYMENT_NEXT_HOP_MISSING:index=${forwardIndex}`);
    }
    if (!newState.accounts.has(nextHop)) {
      throw new MalformedEntityFrameInputError(
        'accountInput',
        `ROUTED_PAYMENT_NEXT_HOP_ACCOUNT_MISSING:index=${forwardIndex}:nextHop=${nextHop}`,
      );
    }
    accountTxs.push({
      accountId: nextHop,
      tx: {
        type: 'direct_payment',
        data: {
          tokenId: forward.tokenId,
          amount: forward.amount,
          route: forward.route.slice(1),
          description: forward.description || 'Forwarded payment',
          fromEntityId: newState.entityId,
          toEntityId: nextHop,
          deliveryMode: forward.deliveryMode,
          trustedGatewayEntityId: forward.trustedGatewayEntityId,
        },
      },
    });
  }
}

export function applyHtlcTimeoutFollowups(
  ctx: HtlcFollowupContext,
  timedOutHashlocks: readonly AccountFailedHtlcLock[],
): void {
  const { newState, accountTxs, candidateEffects, bookIntentSlot } = ctx;
  // Account consensus reports only failures of locks this Entity sent. The
  // hashlock alone does not name the route's lock: the same hashlock can be
  // locked toward us on any Account, so the failure must also come from the
  // route's own outbound Account before it may unwind the upstream lock.
  const counterparty = ctx.input.fromEntityId.toLowerCase();
  for (const { hashlock: timedOutHashlock, reason: written } of timedOutHashlocks) {
    const route = bookIntentSlot.getPaybookEntry(newState, timedOutHashlock);
    if (!route || route.outboundEntity?.toLowerCase() !== counterparty) continue;
    if (hasInboundPayment(route) && (route.secret || route.inboundSettled)) {
      if (route.inboundSettled) {
        programPaymentTermination(newState, timedOutHashlock, bookIntentSlot);
      } else {
        const writable = bookIntentSlot.getPaybookEntryForWrite(newState, timedOutHashlock);
        if (writable) writable.outboundSettled = true;
      }
      continue;
    }
    // The peer can write any text into its release, so only a known refusal is repeated. `timeout` never goes
    // upstream: there it would claim that the upstream lock, which lives longer, has expired as well.
    const repeated = isHtlcRefusalReason(written) || (written === 'timeout' && !hasInboundPayment(route));
    const reason = repeated ? written : 'downstream_error';
    if (hasInboundPayment(route)) {
      accountTxs.push(htlcError(route.inboundEntity, timedOutHashlock, reason));
    } else candidateEffects.push(htlcFailedEvent(newState.entityId, route, reason));
    programPaymentTermination(newState, timedOutHashlock, bookIntentSlot);
  }
}

/** A secret proves that the payee has it, whoever locked. It ends the outbound leg only when it ended the lock that we sent. */
export function applyHtlcSecretFollowups(
  ctx: HtlcFollowupContext,
  revealedSecrets: readonly RevealedSecret[],
  ownLocksEnded: readonly string[],
): void {
  const { env, newState, accountTxs, candidateEffects, bookIntentSlot } = ctx;
  if (revealedSecrets.length === 0) return;
  if (HEAVY_LOGS) accountFollowupLog.debug('htlc.secret_check', { secrets: revealedSecrets.length });

  const counterparty = ctx.input?.fromEntityId.toLowerCase();
  for (const { secret, hashlock } of revealedSecrets) {
    const existing = bookIntentSlot.getPaybookEntry(newState, hashlock);
    if (!existing || existing.secret) continue;
    const endsOutbound = ownLocksEnded.includes(hashlock.toLowerCase()) && existing.outboundEntity?.toLowerCase() === counterparty;
    if (!hasInboundPayment(existing) && !endsOutbound) continue;
    if (existing.originated && counterparty && !endsOutbound) continue;
    const route = bookIntentSlot.getPaybookEntryForWrite(newState, hashlock);
    if (!route) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${hashlock}`);
    settleRevealedPayment(newState, accountTxs, route, hashlock, secret, bookIntentSlot);
    if (hasInboundPayment(route)) {
      // Sent back to its payer, both locks are in one Account: this secret can be of the inbound one. The committed end of
      // the outbound lock ends that payment.
      if (route.inboundSettled && endsOutbound
        && route.inboundEntity.toLowerCase() !== counterparty) {
        programPaymentTermination(newState, hashlock, bookIntentSlot);
      }
      continue;
    }
    programPaymentTermination(newState, hashlock, bookIntentSlot);
    candidateEffects.push(htlcFinalizedEvent(env, newState, route, hashlock, secret));
  }
}
