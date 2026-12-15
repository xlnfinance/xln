import { paymentRevealHeightDeltaBlocks } from '../../../../types/finance/payment';
import type {
  AccountFrame,
  AccountOutput,
  AccountInput,
  AccountReplica,
  AccountTx,
  HtlcLock,
} from '../../../../types/account';
import type { EntityCandidateEffect, EntityInput, EntityState, PaybookEntry } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { HEAVY_LOGS } from '../../../../support/debug-flags';
import { encryptedHtlcLayer, hashEncryptedHtlcLayer } from '../../../../protocol/htlc/codec/onion-layer';
import {
  armPaymentSecretAckTimeout,
  programPaymentTermination,
} from '../../../../books/pay/lifecycle';
import { pushCrossJurisdictionEntityOutput } from '../../j-events-htlc/cross-j-outputs';
import { CROSS_J_MAX_FILL_RATIO } from '../../../../extensions/cross-j/index';
import { buildHtlcFinalizedEventPayload } from '../../../../protocol/htlc/events';
import { createStructuredLogger } from '../../../../support/logger';
import type { AccountTxTarget } from './orderbook/queue';
import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';
import type { EntityInfraContext } from '../../../../types/entity/infra-context';
import { preparedHtlcBindingKey, type PreparedHtlcEntry } from '../../../../types/entity/htlc-infra-context';
import { LIMITS, resolveHtlcTimingProfile } from '../../../../config/constants';
import { haltRuntimeFailure } from '../../../../protocol/errors/failure-taxonomy';
import { hasInboundPayment } from '../../../../books/pay/views';
import { countOp } from '../../../../support/performance/op-counters';
import { sameAccountStateDomain } from '../../../../account/commitment/state-root';
import type { BookIntentSlotWriter } from '../../../books/book-intents';

const accountFollowupLog = createStructuredLogger('account.followup');

type HtlcFollowupContext = {
  env: EntityRuntimeContext;
  state: EntityState;
  newState: EntityState;
  input: AccountInput;
  account: AccountReplica;
  outputs: EntityInput[];
  accountTxs: AccountTxTarget[];
  candidateEffects: EntityCandidateEffect[];
  bookIntentSlot?: BookIntentSlotWriter;
  infraContext?: EntityInfraContext;
  preparedHtlcEntriesByBinding?: ReadonlyMap<string, PreparedHtlcEntry>;
  consumedPreparedHtlcBindings?: Set<string>;
};

type RevealedSecret = { secret: string; hashlock: string };
type DirectPaymentForward = Extract<AccountOutput, { kind: 'directPaymentForward' }>;
type HtlcSecretFollowupContext = Pick<
  HtlcFollowupContext,
  'env' | 'state' | 'newState' | 'outputs' | 'accountTxs' | 'candidateEffects' | 'bookIntentSlot'
>;

const getJurisdictionId = (state: EntityState, env: EntityRuntimeContext): string =>
  String(state.config?.jurisdiction?.name || env.activeJurisdiction || '').trim();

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
  if (!ctx.consumedPreparedHtlcBindings) throw new Error('HTLC_PREPARED_CONSUMPTION_TRACKER_REQUIRED');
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

const applyPreparedHtlcOutcome = (
  ctx: HtlcFollowupContext,
  lock: HtlcLock,
  prepared: PreparedHtlcEntry,
): void => {
  const bookIntentSlot = ctx.bookIntentSlot;
  if (!bookIntentSlot) throw new Error('ACCOUNT_INPUT_BOOK_INTENT_SLOT_REQUIRED');
  const inboundEntity = ctx.input.fromEntityId.toLowerCase();
  if (lock.lockId.toLowerCase() !== lock.hashlock.toLowerCase()) {
    throw new Error(`PAYBOOK_LOCK_ID_MUST_EQUAL_HASHLOCK:${lock.lockId}:${lock.hashlock}`);
  }
  const existingRoute = bookIntentSlot.getPaybookEntry(ctx.newState, lock.hashlock);
  const closesOriginatedSelfCycle = closesOwnCircularPayment(existingRoute, lock, prepared.outcome);
  if ((existingRoute && !closesOriginatedSelfCycle) || prepared.outcome.kind === 'reject') {
    const reason = existingRoute
      ? 'hashlock_already_active'
      : prepared.outcome.kind === 'reject' ? prepared.outcome.reason : 'hashlock_already_active';
    ctx.accountTxs.push({ accountId: inboundEntity, tx: {
      type: 'htlc_resolve', data: { lockId: lock.lockId, outcome: 'error', reason },
    } });
    countOp(`htlc.inbound.reject.${reason}`);
    return;
  }
  if (prepared.outcome.kind === 'final') {
    if (closesOriginatedSelfCycle) {
      const writableRoute = bookIntentSlot.getPaybookEntryForWrite(ctx.newState, lock.hashlock);
      if (!writableRoute) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${lock.hashlock}`);
      writableRoute.inboundEntity = inboundEntity;
    } else {
      bookIntentSlot.putPaybookEntry(ctx.newState, lock.hashlock, {
        hashlock: lock.hashlock, tokenId: lock.tokenId, amount: lock.amount,
        ...(prepared.outcome.startedAtMs !== undefined ? { startedAtMs: prepared.outcome.startedAtMs } : {}),
        ...(prepared.outcome.description ? { description: prepared.outcome.description } : {}),
        inboundEntity, createdTimestamp: ctx.newState.timestamp,
      });
    }
    // The verified onion preimage must survive a payer withholding the ACK.
    // Persist recovery evidence and arm enforcement before exposing it.
    const route = bookIntentSlot.getPaybookEntryForWrite(ctx.newState, lock.hashlock);
    if (!route) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${lock.hashlock}`);
    route.secret = prepared.outcome.secret.toLowerCase();
    armPaymentSecretAckTimeout(ctx.newState, route);
    ctx.accountTxs.push({ accountId: inboundEntity, tx: {
      type: 'htlc_resolve', data: { lockId: lock.lockId, outcome: 'secret', secret: route.secret },
    } });
    countOp('htlc.inbound.final');
    return;
  }
  const outboundTimelock =
    lock.timelock - BigInt(resolveHtlcTimingProfile(ctx.newState.config.jurisdiction?.chainId).minTimelockDeltaMs);
  const outboundRevealBeforeHeight = lock.revealBeforeHeight - paymentRevealHeightDeltaBlocks(
    ctx.newState.config.jurisdiction?.blockTimeMs,
    ctx.newState.config.jurisdiction?.chainId,
  );
  if (outboundTimelock <= 0n || outboundRevealBeforeHeight <= 0n) {
    throw new MalformedEntityFrameInputError(
      'htlc_lock',
      `HTLC_FORWARD_TIMELOCK_EXHAUSTED:${lock.hashlock}:${outboundTimelock}:${outboundRevealBeforeHeight}`,
    );
  }
  const nextHopAccount = ctx.newState.accounts.get(prepared.outcome.nextHopEntityId);
  // Work staged by this Account frame enters a mempool only after its last tx; overflowing there rejects the whole
  // Entity proposal. All staged work counts against this hop, so the bound needs no scan per lock.
  const nextHopOutstanding = ctx.accountTxs.length +
    (ctx.env.accountAuthorityEntityStage?.stagedAccountTxs(prepared.outcome.nextHopEntityId).length ?? 0) +
    (nextHopAccount?.mempool.length ?? 0) + (nextHopAccount?.pendingFrame?.accountTxs.length ?? 0);
  if (nextHopOutstanding >= LIMITS.ACCOUNT_MEMPOOL_SIZE) {
    ctx.accountTxs.push({
      accountId: inboundEntity,
      tx: { type: 'htlc_resolve', data: { lockId: lock.lockId, outcome: 'error', reason: 'next_hop_busy' } },
    });
    countOp('htlc.inbound.reject.next_hop_busy');
    return;
  }
  bookIntentSlot.putPaybookEntry(ctx.newState, lock.hashlock, {
    hashlock: lock.hashlock, tokenId: lock.tokenId, amount: lock.amount,
    inboundEntity,
    outboundEntity: prepared.outcome.nextHopEntityId,
    pendingFee: lock.amount - prepared.outcome.forwardAmount,
    createdTimestamp: ctx.newState.timestamp,
  });
  ctx.candidateEffects.push({
    kind: 'runtimeEvent',
    eventName: 'HtlcForwardAccepted',
    data: { entityId: ctx.newState.entityId, hashlock: lock.hashlock },
  });
  ctx.accountTxs.push({ accountId: prepared.outcome.nextHopEntityId, tx: { type: 'htlc_lock', data: {
    lockId: lock.hashlock, hashlock: lock.hashlock, tokenId: lock.tokenId,
    amount: prepared.outcome.forwardAmount,
    timelock: outboundTimelock,
    revealBeforeHeight: outboundRevealBeforeHeight,
    envelope: prepared.outcome.innerEnvelope,
  } } });
  countOp('htlc.inbound.forward');
};

/**
 * Account replay validates only canonical opaque bytes and their committed
 * hash. The owning Entity frame consumes its required prepared context in the
 * same transition; no post-commit forward action exists.
 */
export async function applyCommittedHtlcLockFollowup(
  ctx: HtlcFollowupContext,
  accountTx: AccountTx,
  committedFrame: AccountFrame,
  proposerIsLeft: boolean,
  committedViaNewFrame: boolean,
): Promise<void> {
  if (accountTx.type !== 'htlc_lock') return;
  // Only the Entity receiving a peer proposal decrypts and advances the onion.
  // The proposer later replays the same frame on ACK solely to commit its own
  // outbound Account state; requiring recipient context there would execute the
  // payment twice and ask the sender to decrypt ciphertext addressed to its peer.
  if (!committedViaNewFrame) return;
  if (accountTx.data.envelope === undefined) return;
  const layer = encryptedHtlcLayer(accountTx.data.envelope);
  if (!layer) {
    throw haltRuntimeFailure(
      'HTLC_ONION_ENCRYPTED_LAYER_REQUIRED',
      `HTLC_ONION_ENCRYPTED_LAYER_REQUIRED:${accountTx.data.lockId}`,
    );
  }
  if (!Number.isSafeInteger(committedFrame.height) || committedFrame.height <= 0) {
    throw haltRuntimeFailure(
      'HTLC_COMMITTED_FRAME_HEIGHT_INVALID',
      `HTLC_COMMITTED_FRAME_HEIGHT_INVALID:${committedFrame.height}`,
    );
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
    envelopeHash: hashEncryptedHtlcLayer(layer),
  };
  const prepared = requirePreparedHtlcEntry(ctx, lock, committedFrame);
  // A hashlock is the Entity-wide identity of one live routed payment. Without
  // this guard, a peer can commit a second lock through another Account and
  // replace the honest route below. The eventual preimage would then settle
  // the attacker's inbound lock while the honest upstream lock times out,
  // transferring the hub's outbound principal. The Account lock is already
  // committed, so reject only that colliding lock and preserve the first route.
  applyPreparedHtlcOutcome(ctx, lock, prepared);
}

export function applyDirectPaymentForwardFollowups(
  ctx: HtlcFollowupContext,
  forwards: readonly DirectPaymentForward[],
): void {
  const { state, newState, accountTxs } = ctx;
  if (forwards.length === 0) return;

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
          fromEntityId: state.entityId,
          toEntityId: nextHop,
          deliveryMode: forward.deliveryMode,
          trustedGatewayEntityId: forward.trustedGatewayEntityId,
        },
      },
    });
  }
}

export function applyHtlcTimeoutFollowups(ctx: HtlcFollowupContext, timedOutHashlocks: string[]): void {
  const { state, newState, accountTxs, candidateEffects } = ctx;
  if (timedOutHashlocks.length === 0) return;
  const bookIntentSlot = ctx.bookIntentSlot;
  if (!bookIntentSlot) throw new Error('ACCOUNT_INPUT_BOOK_INTENT_SLOT_REQUIRED');
  // Account consensus reports only failures of locks this Entity sent. The
  // hashlock alone does not name the route's lock: the same hashlock can be
  // locked toward us on any Account, so the failure must also come from the
  // route's own outbound Account before it may unwind the upstream lock.
  const counterparty = ctx.input.fromEntityId.toLowerCase();
  for (const timedOutHashlock of timedOutHashlocks) {
    const route = bookIntentSlot.getPaybookEntry(newState, timedOutHashlock);
    if (!route || route.outboundEntity?.toLowerCase() !== counterparty) continue;
    if (hasInboundPayment(route)) {
      accountTxs.push({
        accountId: route.inboundEntity,
        tx: {
          type: 'htlc_resolve',
          data: { lockId: timedOutHashlock, outcome: 'error', reason: 'downstream_error' },
        },
      });
    } else {
      candidateEffects.push({
        kind: 'runtimeEvent',
        eventName: 'HtlcFailed',
        data: {
          hashlock: timedOutHashlock,
          lockId: timedOutHashlock,
          reason: 'timeout',
          entityId: state.entityId,
          ...(route.description ? { description: route.description } : {}),
        },
      });
    }
    programPaymentTermination(newState, timedOutHashlock, bookIntentSlot);
  }
}

export function applyHtlcSecretFollowups(ctx: HtlcSecretFollowupContext, revealedSecrets: RevealedSecret[]): void {
  const { env, state, newState, outputs, accountTxs, candidateEffects } = ctx;
  if (revealedSecrets.length === 0) return;
  const bookIntentSlot = ctx.bookIntentSlot;
  if (!bookIntentSlot) throw new Error('ACCOUNT_INPUT_BOOK_INTENT_SLOT_REQUIRED');
  if (HEAVY_LOGS) accountFollowupLog.debug('htlc.secret_check', { secrets: revealedSecrets.length });

  for (const { secret, hashlock } of revealedSecrets) {
    const route = bookIntentSlot.getPaybookEntryForWrite(newState, hashlock);
    if (!route || route.secret) continue;
    const eventAmount = route.amount;
    const eventTokenId = route.tokenId;
    route.secret = secret;
    if (route.pendingFee) {
      bookIntentSlot.addPaybookFees(newState, route.pendingFee);
      delete route.pendingFee;
    }

    if (hasInboundPayment(route)) {
      accountTxs.push({
        accountId: route.inboundEntity,
        tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret } },
      });
      // Never also resolve an originated self-cycle's outbound lock here.
      // The same entity may be both route origin and terminal recipient, but
      // each intermediary must still learn the preimage from its committed
      // downstream Account frame and propagate it upstream. Closing the first
      // and last legs together would hide a broken middle-hop propagation path
      // and can leave asymmetric commitments across a crash or dispute.
      armPaymentSecretAckTimeout(newState, route);
      continue;
    }

    if (route.crossJurisdictionRelay) {
      const relay = route.crossJurisdictionRelay;
      pushCrossJurisdictionEntityOutput(outputs, relay.targetEntityId, [{
        type: 'resolveHtlcLock',
        data: {
          counterpartyEntityId: relay.targetCounterpartyEntityId,
          lockId: relay.targetLockId,
          secret,
          crossJurisdictionRouteId: relay.routeId,
          description: `Cross-j ${relay.routeId} target claim ${relay.fillRatio}/${CROSS_J_MAX_FILL_RATIO}`,
        },
      }], relay.targetSignerId);
    }
    programPaymentTermination(newState, hashlock, bookIntentSlot);
    candidateEffects.push({
      kind: 'runtimeEvent',
      eventName: 'HtlcFinalized',
      data: buildHtlcFinalizedEventPayload({
        entityId: state.entityId,
        fromEntity: state.entityId,
        ...(route.outboundEntity ? { toEntity: route.outboundEntity } : {}),
        hashlock,
        secret,
        lockId: hashlock,
        ...(eventAmount !== undefined ? { amount: eventAmount } : {}),
        ...(eventTokenId !== undefined ? { tokenId: eventTokenId } : {}),
        ...(route.startedAtMs !== undefined ? { startedAtMs: route.startedAtMs } : {}),
        ...(route.description ? { description: route.description } : {}),
        ...(getJurisdictionId(state, env) ? { jurisdictionId: getJurisdictionId(state, env) } : {}),
        finalizedAtMs: newState.timestamp,
      }),
    });
  }
}
