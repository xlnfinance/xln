import { describe, expect, test } from 'bun:test';
import { hexlify } from 'ethers';
import { deriveSignerKeySync } from '../../../account/crypto';
import {
  inboundPaymentTimeoutError,
  retireDisputedPaybookEntries,
} from '../../../books/pay/lifecycle';
import {
  expandEffectiveHtlcFrameTxsWithOwners,
  materializeHtlcPreparedInfraContext,
} from '../../../books/pay/materialize-context';
import { assertOriginatedHtlcPayments } from '../../../books/pay/payment-admission';
import { validateHtlcPreparedInfraContext } from '../../../books/pay/prepared-context-validation';
import { applyBookIntentProgram, createBookIntentProgram } from '../../../entity/books/book-intents';
import { failedProposalHtlcFollowup } from '../../../entity/consensus/account/failed-proposal-followups';
import { applyKnownHtlcSecret } from '../../../entity/tx/j-events-htlc';
import { validateEntityState } from '../../../entity/state/state-validation';
import { applyCommittedAccountFrameFollowups } from '../../../entity/tx/handlers/account/committed-frame-followups';
import {
  applyCommittedHtlcLockFollowup,
  applyHtlcSecretFollowups,
  applyHtlcTimeoutFollowups,
} from '../../../entity/tx/handlers/account/committed-htlc-followups';
import { handleUnsafeAccountFrame } from '../../../entity/tx/handlers/account/dispute-input';
import {
  handleProcessHtlcTimeoutsEntityTx,
  handleResolveHtlcLockEntityTx,
} from '../../../entity/tx/handlers/htlc/direct';
import { createHash } from '../../../support/platform-crypto';
import { buildEntityTransactionProposalAction, hashEntityProposalAction } from '../../../entity/auth/authorization';
import { safeStringify } from '../../../protocol/serialization';
import { maxHtlcHorizonMs } from '../../../account/htlc-deadline';
import { HTLC, HTLC_ENFORCEMENT_RESERVE_MS, resolveHtlcTimingProfile } from '../../../config/constants';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { MalformedEntityFrameInputError } from '../../../entity/tx/processing/invariant-errors';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import { createOnionEnvelopes } from '../../../protocol/htlc/codec/envelope';
import {
  clearHtlcSecrets,
  hashOpaqueHtlcCiphertext,
} from '../../../protocol/htlc/multi-recipient';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { isLeftEntity } from '../../../protocol/identity/entity-id';
import type { EntityCandidateEffect, EntityState, PaybookEntry, ProposalAction } from '../../../entity/types';
import type { AccountFrame, AccountInput, AccountTx, HtlcLock } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import {
  addr,
  entity,
  makeAccount,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  putTestAccountDelta,
} from '../../helpers/cross-j';

const ALICE = entity('11');
const HUB = entity('22');
const BOB = entity('33');
const MALLORY = entity('44');
const SECRET_1 = `0x${'a1'.repeat(32)}`;
const HASHLOCK_1 = hashHtlcSecret(SECRET_1);
const SECRET_2 = `0x${'b2'.repeat(32)}`;
const HASHLOCK_2 = hashHtlcSecret(SECRET_2);
const OPAQUE = {
  version: 'xln:htlc-opaque:aes-gcm' as const,
  ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};

const setupHub = (now = 1_000_000, chainId = 31_337) => {
  const j = makeJurisdiction('htlc-audit', chainId, '55', '66');
  const domain = { chainId: j.chainId!, depositoryAddress: j.depositoryAddress! };
  const state = makeState(HUB, addr('77'), j);
  state.timestamp = now;
  const aliceAcc = makeAccount(HUB, ALICE, domain);
  const bobAcc = makeAccount(HUB, BOB, domain);
  const malloryAcc = makeAccount(HUB, MALLORY, domain);
  putTestAccountDelta(aliceAcc, { ...aliceAcc.state.deltas.get(1)!, collateral: 100_000n, ondelta: 100_000n, leftCreditLimit: 100_000n, rightCreditLimit: 100_000n });
  putTestAccountDelta(bobAcc, { ...bobAcc.state.deltas.get(1)!, collateral: 100_000n, ondelta: 100_000n, leftCreditLimit: 100_000n, rightCreditLimit: 100_000n });
  putTestAccountDelta(malloryAcc, { ...malloryAcc.state.deltas.get(1)!, collateral: 100_000n, ondelta: 100_000n, leftCreditLimit: 100_000n, rightCreditLimit: 100_000n });
  const accounts = openWritableEntityAccounts(state);
  accounts.set(ALICE, aliceAcc);
  accounts.set(BOB, bobAcc);
  accounts.set(MALLORY, malloryAcc);
  state.accounts = accounts;
  return { j, domain, state, aliceAcc, bobAcc, malloryAcc };
};

const makeLock = (senderIsLeft: boolean, overrides: Partial<HtlcLock> = {}): HtlcLock => ({
  lockId: HASHLOCK_1,
  hashlock: HASHLOCK_1,
  tokenId: 1,
  amount: 100n,
  timelock: 10_000_000n,
  revealBeforeHeight: 10_000,
  senderIsLeft,
  createdHeight: 1,
  createdTimestamp: 1_000_000,
  ...overrides,
});

const putPaybook = (state: EntityState, entry: PaybookEntry): void => {
  state.paybook.entries.set(entry.hashlock, entry);
};

const makePeerInput = (
  fromEntityId: string,
  toEntityId: string,
  domain: { chainId: number; depositoryAddress: string },
  frameTimestamp: number,
  accountTxs: AccountTx[],
  stateHash = entity('cc'),
): Extract<EntityTx, { type: 'accountInput' }> => ({
  type: 'accountInput',
  data: {
    kind: 'ack_frame',
    fromEntityId,
    toEntityId,
    domain,
    disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    proposal: {
      frameHanko: entity('dd'),
      frame: {
        height: 2,
        timestamp: frameTimestamp,
        jHeight: 0,
        accountTxs,
        prevFrameHash: '',
        accountStateRoot: entity('ee'),
        stateHash,
      },
    },
  },
});

describe('Wave 5C HTLC Paybook audit P0/P1/P2 regressions', () => {
  test('P0-1: inboundPaymentTimeoutError holds while outbound Account has activeDispute or dispute_preparing', () => {
    const { state, bobAcc } = setupHub();
    putPaybook(state, {
      hashlock: HASHLOCK_1,
      tokenId: 1,
      amount: 100n,
      inboundEntity: ALICE,
      outboundEntity: BOB,
      createdTimestamp: state.timestamp,
    });
    // Simulate freezeDisputedAccount having cleared pendingFrame and pendingAccountInput.
    bobAcc.pendingFrame = undefined;
    bobAcc.pendingAccountInput = undefined;
    expect(inboundPaymentTimeoutError(state, ALICE, HASHLOCK_1)).toBeUndefined();

    bobAcc.status = 'dispute_preparing';
    expect(inboundPaymentTimeoutError(state, ALICE, HASHLOCK_1))
      .toBe(`HTLC_INBOUND_TIMEOUT_AWAITING_DOWNSTREAM_RESOLUTION:${HASHLOCK_1}`);

    bobAcc.status = 'disputed';
    bobAcc.activeDispute = { startedAt: state.timestamp, starter: BOB } as typeof bobAcc.activeDispute;
    expect(inboundPaymentTimeoutError(state, ALICE, HASHLOCK_1))
      .toBe(`HTLC_INBOUND_TIMEOUT_AWAITING_DOWNSTREAM_RESOLUTION:${HASHLOCK_1}`);
  });

  test('P0-2: applyHtlcSecretFollowups ignores unrelated Account revealing originated secret', () => {
    const { state } = setupHub();
    state.entityId = ALICE;
    putPaybook(state, {
      hashlock: HASHLOCK_1,
      tokenId: 1,
      amount: 100n,
      originated: true,
      outboundEntity: HUB,
      createdTimestamp: state.timestamp,
    });
    const program = createBookIntentProgram();
    const candidateEffects: EntityCandidateEffect[] = [];
    const accountTxs: Array<{ accountId: string; tx: AccountTx }> = [];

    // Attack: Mallory reveals secret on an unrelated Account.
    applyHtlcSecretFollowups(
      {
        env: {} as never,
        state,
        newState: state,
        input: { fromEntityId: MALLORY },
        accountTxs,
        candidateEffects,
        bookIntentSlot: program.openSlot(),
      },
      [{ hashlock: HASHLOCK_1, secret: SECRET_1 }],
    );
    applyBookIntentProgram(state, program);
    expect(candidateEffects).toEqual([]);
    expect(state.paybook.entries.get(HASHLOCK_1)?.secret).toBeUndefined();

    // Legitimate outbound Hub reveal finalizes as expected.
    const legProgram = createBookIntentProgram();
    applyHtlcSecretFollowups(
      {
        env: {} as never,
        state,
        newState: state,
        input: { fromEntityId: HUB },
        accountTxs,
        candidateEffects,
        bookIntentSlot: legProgram.openSlot(),
      },
      [{ hashlock: HASHLOCK_1, secret: SECRET_1 }],
    );
    applyBookIntentProgram(state, legProgram);
    expect(candidateEffects.some(e => e.kind === 'runtimeEvent' && e.eventName === 'HtlcFinalized')).toBe(true);
    expect(state.paybook.entries.has(HASHLOCK_1)).toBe(false);
  });

  test('P0-3: materializeHtlcPreparedInfraContext attributes lockId!==hashlock and unparseable envelope layer to owner tx', async () => {
    const { state, domain } = setupHub();
    const privKey = hexlify(deriveSignerKeySync(HUB, 'entity-encryption'));
    for (const badLock of [
      {
        type: 'htlc_lock' as const,
        data: {
          lockId: HASHLOCK_2,
          hashlock: HASHLOCK_1,
          tokenId: 1,
          amount: 10n,
          timelock: 2_000_000n,
          revealBeforeHeight: 100,
          envelope: OPAQUE,
        },
      },
      {
        type: 'htlc_lock' as const,
        data: {
          lockId: HASHLOCK_1,
          hashlock: HASHLOCK_1,
          tokenId: 1,
          amount: 10n,
          timelock: 2_000_000n,
          revealBeforeHeight: 100,
          envelope: { version: 'bogus' as never, ciphertext: 'AA==' },
        },
      },
    ]) {
      const owner = makePeerInput(ALICE, HUB, domain, state.timestamp, [badLock]);
      let caught: unknown;
      try {
        await materializeHtlcPreparedInfraContext({
          state,
          proposalTxs: [owner],
          entityEncryptionPublicKey: state.entityEncryptionPublicKey!,
          entityEncryptionPrivateKey: privKey,
          isEntityOnline: () => true,
          profiles: [],
          parentFrameHash: state.prevFrameHash,
          height: state.height + 1,
          resolveRoute: async () => [],
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MalformedEntityFrameInputError);
      expect((caught as MalformedEntityFrameInputError).frameTx).toBe(owner);
    }
  });

  test('P1-1: manual resolveHtlcLock arms secretAckPending, forwards Hub fee/resolve, and rejects with FailureDispositionError', () => {
    const { state, aliceAcc, bobAcc } = setupHub();
    const aliceSent = isLeftEntity(ALICE, HUB);
    const SECRET_3 = `0x${'c3'.repeat(32)}`;
    const HASHLOCK_3 = hashHtlcSecret(SECRET_3);
    const SECRET_4 = `0x${'d4'.repeat(32)}`;
    const HASHLOCK_4 = hashHtlcSecret(SECRET_4);
    aliceAcc.state.locks = aliceAcc.state.locks.updated(HASHLOCK_1, makeLock(aliceSent));
    aliceAcc.state.locks = aliceAcc.state.locks.updated(HASHLOCK_3, makeLock(aliceSent, { lockId: HASHLOCK_3, hashlock: HASHLOCK_3 }));
    const hubSent = isLeftEntity(HUB, BOB);
    bobAcc.state.locks = bobAcc.state.locks.updated(HASHLOCK_2, makeLock(hubSent, { lockId: HASHLOCK_2, hashlock: HASHLOCK_2, amount: 95n }));
    bobAcc.state.locks = bobAcc.state.locks.updated(HASHLOCK_4, makeLock(hubSent, { lockId: HASHLOCK_4, hashlock: HASHLOCK_4 }));

    // Inbound manual resolve arms secretAckPending.
    const inProgram = createBookIntentProgram();
    const inRes = handleResolveHtlcLockEntityTx(
      state,
      { type: 'resolveHtlcLock', data: { counterpartyEntityId: ALICE, lockId: `0x${HASHLOCK_1.slice(2).toUpperCase()}`, secret: SECRET_1 } },
      false,
      inProgram.openSlot(),
    );
    applyBookIntentProgram(inRes.newState, inProgram);
    const inEntry = inRes.newState.paybook.entries.get(HASHLOCK_1);
    expect(inEntry?.secretAckPending).toBe(true);
    expect(inEntry?.secretAckDeadlineAt).toBeGreaterThan(state.timestamp);
    expect(inRes.accountTxs).toEqual([
      { accountId: ALICE, tx: { type: 'htlc_resolve', data: { lockId: HASHLOCK_1, outcome: 'secret', secret: SECRET_1 } } },
    ]);

    // Forwarding Hub outbound manual resolve collects pendingFee, queues inbound resolve, and arms ACK timeout.
    putPaybook(state, {
      hashlock: HASHLOCK_2,
      tokenId: 1,
      amount: 100n,
      inboundEntity: ALICE,
      outboundEntity: BOB,
      pendingFee: 5n,
      createdTimestamp: state.timestamp,
    });
    const fwdProgram = createBookIntentProgram();
    const fwdRes = handleResolveHtlcLockEntityTx(
      state,
      { type: 'resolveHtlcLock', data: { counterpartyEntityId: BOB, lockId: HASHLOCK_2, secret: SECRET_2 } },
      false,
      fwdProgram.openSlot(),
    );
    applyBookIntentProgram(fwdRes.newState, fwdProgram);
    expect(fwdRes.newState.paybook.feesEarned).toBe(5n);
    expect(fwdRes.newState.paybook.entries.get(HASHLOCK_2)?.pendingFee).toBeUndefined();
    expect(fwdRes.newState.paybook.entries.get(HASHLOCK_2)?.secretAckPending).toBe(true);
    expect(fwdRes.accountTxs.map(t => t.accountId)).toEqual([ALICE, BOB]);

    // Manual INBOUND resolve on forwarding Hub also collects pendingFee, and retry does NOT reset ACK deadline.
    putPaybook(state, {
      hashlock: HASHLOCK_3,
      tokenId: 1,
      amount: 100n,
      inboundEntity: ALICE,
      outboundEntity: BOB,
      pendingFee: 7n,
      createdTimestamp: state.timestamp,
    });
    const inFeeProgram = createBookIntentProgram();
    const inFeeRes = handleResolveHtlcLockEntityTx(
      state,
      { type: 'resolveHtlcLock', data: { counterpartyEntityId: ALICE, lockId: HASHLOCK_3, secret: SECRET_3 } },
      false,
      inFeeProgram.openSlot(),
    );
    applyBookIntentProgram(inFeeRes.newState, inFeeProgram);
    expect(inFeeRes.newState.paybook.feesEarned).toBe(7n);
    const firstDeadline = inFeeRes.newState.paybook.entries.get(HASHLOCK_3)?.secretAckDeadlineAt;
    inFeeRes.newState.timestamp = state.timestamp + 50_000;
    const retryProgram = createBookIntentProgram();
    const retryRes = handleResolveHtlcLockEntityTx(
      inFeeRes.newState,
      { type: 'resolveHtlcLock', data: { counterpartyEntityId: ALICE, lockId: HASHLOCK_3, secret: SECRET_3 } },
      false,
      retryProgram.openSlot(),
    );
    applyBookIntentProgram(retryRes.newState, retryProgram);
    expect(retryRes.newState.paybook.entries.get(HASHLOCK_3)?.secretAckDeadlineAt).toBe(firstDeadline);

    // Manual outbound resolve on originated self-cycle does NOT push inbound resolve or overwrite ACK timer.
    putPaybook(state, {
      hashlock: HASHLOCK_4,
      tokenId: 1,
      amount: 100n,
      originated: true,
      inboundEntity: ALICE,
      outboundEntity: BOB,
      secretAckPending: true,
      secretAckStartedAt: state.timestamp,
      secretAckDeadlineAt: state.timestamp + 10_000,
      createdTimestamp: state.timestamp,
    });
    const scProgram = createBookIntentProgram();
    const scRes = handleResolveHtlcLockEntityTx(
      state,
      { type: 'resolveHtlcLock', data: { counterpartyEntityId: BOB, lockId: HASHLOCK_4, secret: SECRET_4 } },
      false,
      scProgram.openSlot(),
    );
    applyBookIntentProgram(scRes.newState, scProgram);
    expect(scRes.accountTxs.map(t => t.accountId)).toEqual([BOB]);
    expect(scRes.newState.paybook.entries.get(HASHLOCK_4)?.secretAckDeadlineAt).toBe(state.timestamp + 10_000);

    // Invalid inputs throw typed FailureDispositionError('reject').
    for (const data of [
      { counterpartyEntityId: entity('99'), lockId: HASHLOCK_1, secret: SECRET_1 },
      { counterpartyEntityId: ALICE, lockId: 'bad', secret: SECRET_1 },
      { counterpartyEntityId: ALICE, lockId: HASHLOCK_1, secret: 'not-hex' },
      { counterpartyEntityId: ALICE, lockId: entity('98'), secret: SECRET_1 },
      { counterpartyEntityId: ALICE, lockId: HASHLOCK_1, secret: SECRET_2 },
    ]) {
      let caught: unknown;
      try {
        handleResolveHtlcLockEntityTx(state, { type: 'resolveHtlcLock', data }, false, createBookIntentProgram().openSlot());
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FailureDispositionError);
      expect((caught as FailureDispositionError).disposition).toBe('reject');
    }

    // processHtlcTimeouts rejects malformed expiredLocks items with FailureDispositionError('reject').
    expect(() => handleProcessHtlcTimeoutsEntityTx(
      state,
      { type: 'processHtlcTimeouts', data: { expiredLocks: [{ accountId: ALICE, lockId: 'bad' }] } },
      false,
      createBookIntentProgram().openSlot(),
    )).toThrow(FailureDispositionError);
  });

  test('P1-2: applyCommittedHtlcLockFollowup refuses missing nextHopAccount and exhausted forward timelock cleanly', async () => {
    const { state, domain } = setupHub();
    const missingHop = entity('99');
    const envelopeHash = hashOpaqueHtlcCiphertext(OPAQUE);
    const makeCase = (nextHopEntityId: string, timelock: bigint, revealBeforeHeight: number) => {
      const tx: Extract<AccountTx, { type: 'htlc_lock' }> = {
        type: 'htlc_lock',
        data: { lockId: HASHLOCK_1, hashlock: HASHLOCK_1, tokenId: 1, amount: 10n, timelock, revealBeforeHeight, envelopeHash, envelope: OPAQUE },
      };
      const frame = { stateHash: entity('fa'), height: 2, timestamp: state.timestamp, accountTxs: [tx] } as AccountFrame;
      const binding = { fromEntityId: ALICE, toEntityId: HUB, domain, accountFrameHash: frame.stateHash, accountHeight: 2, lockId: HASHLOCK_1, hashlock: HASHLOCK_1, tokenId: 1, amount: 10n, timelock, revealBeforeHeight, envelopeHash };
      const prepared = { binding, outcome: { kind: 'forward' as const, nextHopEntityId, forwardAmount: 9n, innerEnvelope: OPAQUE } };
      const accountTxs: Array<{ accountId: string; tx: AccountTx }> = [];
      const program = createBookIntentProgram();
      return {
        tx, frame, accountTxs, program,
        ctx: {
          env: {}, state, newState: state, input: { fromEntityId: ALICE, toEntityId: HUB, domain },
          account: { state: { locks: new Map() } }, outputs: [], accountTxs, candidateEffects: [],
          consumedPreparedHtlcBindings: new Set<string>(),
          infraContext: { htlc: { entries: [prepared] } },
          preparedHtlcEntriesByBinding: new Map([[`${frame.stateHash}:${HASHLOCK_1}`, prepared]]),
          bookIntentSlot: program.openSlot(),
        },
      };
    };

    const missing = makeCase(missingHop, 5_000_000n, 1_000);
    await applyCommittedHtlcLockFollowup(missing.ctx as never, missing.tx, missing.frame, isLeftEntity(ALICE, HUB), true);
    expect(missing.accountTxs).toEqual([
      { accountId: ALICE, tx: { type: 'htlc_resolve', data: { lockId: HASHLOCK_1, outcome: 'error', reason: 'next_hop_account_missing' } } },
    ]);

    const exhausted = makeCase(BOB, 1_000n, 1_000);
    await applyCommittedHtlcLockFollowup(exhausted.ctx as never, exhausted.tx, exhausted.frame, isLeftEntity(ALICE, HUB), true);
    expect(exhausted.accountTxs).toEqual([
      { accountId: ALICE, tx: { type: 'htlc_resolve', data: { lockId: HASHLOCK_1, outcome: 'error', reason: 'deadline_unsafe' } } },
    ]);
  });

  test('P1-3: assertOriginatedHtlcPayments rejects missing intermediate profile via FailureDispositionError', () => {
    const { state } = setupHub();
    const tx: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: { targetEntityId: BOB, tokenId: 1, amount: 10n, maxSenderDebit: 15n, route: [ALICE, HUB, BOB], deliveryMode: 'instant' },
    };
    const origin = {
      txHash: '0x' + '00'.repeat(32),
      targetEntityId: BOB,
      tokenId: 1,
      recipientAmount: 10n,
      route: [ALICE, HUB, BOB],
      description: '',
      deliveryMode: 'instant' as const,
      startedAtMs: state.timestamp,
      hashlock: HASHLOCK_1,
      senderLockAmount: 10n,
      maxSenderDebit: 15n,
      totalFee: 0n,
      timelock: 5_000_000n,
      revealBeforeHeight: 1_000,
      nextHopEntityId: HUB,
      envelope: OPAQUE,
    };
    state.entityId = ALICE;
    let caught: unknown;
    try {
      assertOriginatedHtlcPayments({
        state,
        proposalTxs: [tx],
        profiles: [{
          entityId: ALICE,
          entityEncryptionPublicKey: state.entityEncryptionPublicKey!,
          metadata: { isHub: false, routingFeePPM: 0, baseFee: 0n },
          accounts: [],
        }],
        height: 1,
        originated: [origin],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FailureDispositionError);
    expect((caught as FailureDispositionError).disposition).toBe('reject');
  });

  test('P1-4: inbound deadline enforces outboundTimelock, clock skew, monotonic j_event/j_anchor, and final horizon', async () => {
    const now = 1_000_000;
    const { state, domain, bobAcc } = setupHub(now);
    state.config.jurisdiction = { ...state.config.jurisdiction!, blockTimeMs: 12_000 };
    const { enforcementReserveMs, minTimelockDeltaMs } = resolveHtlcTimingProfile(domain.chainId);
    const hubPriv = hexlify(deriveSignerKeySync(HUB, 'entity-encryption'));
    const bobPriv = hexlify(deriveSignerKeySync(BOB, 'entity-encryption'));
    const bobPub = makeState(BOB, addr('88'), state.config.jurisdiction!).entityEncryptionPublicKey!;
    const pks = new Map([[ALICE, state.entityEncryptionPublicKey!], [HUB, state.entityEncryptionPublicKey!], [BOB, bobPub]]);

    const makeEphemeral = (seedBase: number) => {
      let i = 0;
      return () => {
        const bytes = deriveSignerKeySync(entity((seedBase + i++).toString(16).padStart(2, '0')), 'entity-encryption');
        bytes[0] = (bytes[0] ?? 0) & 248;
        bytes[31] = ((bytes[31] ?? 0) & 127) | 64;
        return hexlify(bytes);
      };
    };

    // Forward lock with timelock = now + reserve + delta + 1 -> outboundTimelock is inside revealTooLate!
    const tightTimelock = BigInt(now + enforcementReserveMs + minTimelockDeltaMs + 1);
    const fwdEnv = await createOnionEnvelopes(
      [ALICE, HUB, BOB], SECRET_1, pks, [domain, domain],
      new Map([[HUB, 100n]]), '', now,
      { blockTimeMs: 12_000, chainId: domain.chainId, hashlock: HASHLOCK_1, tokenId: 1, senderLockAmount: 100n, timelock: tightTimelock, revealBeforeHeight: 500 },
      makeEphemeral(1),
    );
    const fwdInput = makePeerInput(ALICE, HUB, domain, now, [{
      type: 'htlc_lock',
      data: { lockId: HASHLOCK_1, hashlock: HASHLOCK_1, tokenId: 1, amount: 100n, timelock: tightTimelock, revealBeforeHeight: 500, envelope: fwdEnv },
    }]);
    const tightCtx = await materializeHtlcPreparedInfraContext({
      state, proposalTxs: [fwdInput], entityEncryptionPublicKey: state.entityEncryptionPublicKey!, entityEncryptionPrivateKey: hubPriv,
      isEntityOnline: () => true, profiles: [], parentFrameHash: state.prevFrameHash, height: 1, resolveRoute: async () => [],
    });
    expect(tightCtx.entries[0]?.outcome).toEqual({ kind: 'reject', reason: 'deadline_unsafe' });

    // Stale j_event rollback must NOT lower jHeight; higher j_anchor raises jHeight and rejects final revealBeforeHeight <= jHeight.
    const finalTimelock = BigInt(now + enforcementReserveMs + minTimelockDeltaMs + 60_000);
    const finalEnv = await createOnionEnvelopes(
      [HUB, BOB], SECRET_2, new Map([[HUB, state.entityEncryptionPublicKey!], [BOB, bobPub]]), [domain],
      new Map(), '', now,
      { blockTimeMs: 12_000, chainId: domain.chainId, hashlock: HASHLOCK_2, tokenId: 1, senderLockAmount: 100n, timelock: finalTimelock, revealBeforeHeight: 150 },
      makeEphemeral(20),
    );
    const finalInput = makePeerInput(HUB, BOB, domain, now, [{
      type: 'htlc_lock',
      data: { lockId: HASHLOCK_2, hashlock: HASHLOCK_2, tokenId: 1, amount: 100n, timelock: finalTimelock, revealBeforeHeight: 150, envelope: finalEnv },
    }], entity('f1'));
    const bobState = makeState(BOB, addr('88'), { ...state.config.jurisdiction! });
    bobState.timestamp = now;
    bobState.lastFinalizedJHeight = 100;
    const jAnchorTx = { type: 'j_anchor', data: { anchorHeight: 200 } } as EntityTx;
    const staleJEvent = { type: 'j_event', data: { scannedThroughHeight: 50 } } as EntityTx;
    const anchorCtx = await materializeHtlcPreparedInfraContext({
      state: bobState, proposalTxs: [jAnchorTx, staleJEvent, finalInput],
      entityEncryptionPublicKey: bobState.entityEncryptionPublicKey!, entityEncryptionPrivateKey: bobPriv,
      isEntityOnline: () => true, profiles: [], parentFrameHash: bobState.prevFrameHash, height: 1, resolveRoute: async () => [],
    });
    expect(anchorCtx.entries[0]?.outcome).toEqual({ kind: 'reject', reason: 'deadline_unsafe' });

    // Over-horizon timelock on final recipient is also rejected even with skewed proposal timestamp.
    const overHorizon = BigInt(now + maxHtlcHorizonMs(domain.chainId) + 10_000);
    const overEnv = await createOnionEnvelopes(
      [HUB, BOB], SECRET_2, new Map([[HUB, state.entityEncryptionPublicKey!], [BOB, bobPub]]), [domain],
      new Map(), '', now,
      { blockTimeMs: 12_000, chainId: domain.chainId, hashlock: HASHLOCK_2, tokenId: 1, senderLockAmount: 100n, timelock: overHorizon, revealBeforeHeight: 500 },
      makeEphemeral(40),
    );
    const overInput = makePeerInput(HUB, BOB, domain, now + 30_000, [{
      type: 'htlc_lock',
      data: { lockId: HASHLOCK_2, hashlock: HASHLOCK_2, tokenId: 1, amount: 100n, timelock: overHorizon, revealBeforeHeight: 500, envelope: overEnv },
    }], entity('f2'));
    const overCtx = await materializeHtlcPreparedInfraContext({
      state: bobState, proposalTxs: [overInput],
      entityEncryptionPublicKey: bobState.entityEncryptionPublicKey!, entityEncryptionPrivateKey: bobPriv,
      isEntityOnline: () => true, profiles: [], parentFrameHash: bobState.prevFrameHash, height: 1, resolveRoute: async () => [],
    });
    expect(overCtx.entries[0]?.outcome).toEqual({ kind: 'reject', reason: 'deadline_unsafe' });

    // Clock skew via nextHop currentFrame timestamp also rejects forward outcome.
    const safeTimelock = BigInt(now + enforcementReserveMs + minTimelockDeltaMs + 5_000);
    const skewEnv = await createOnionEnvelopes(
      [ALICE, HUB, BOB], SECRET_1, pks, [domain, domain],
      new Map([[HUB, 100n]]), '', now,
      { blockTimeMs: 12_000, chainId: domain.chainId, hashlock: HASHLOCK_1, tokenId: 1, senderLockAmount: 100n, timelock: safeTimelock, revealBeforeHeight: 500 },
      makeEphemeral(60),
    );
    bobAcc.currentFrame = { ...bobAcc.currentFrame, timestamp: now + 10_000 };
    const skewInput = makePeerInput(ALICE, HUB, domain, now, [{
      type: 'htlc_lock',
      data: { lockId: HASHLOCK_1, hashlock: HASHLOCK_1, tokenId: 1, amount: 100n, timelock: safeTimelock, revealBeforeHeight: 500, envelope: skewEnv },
    }], entity('f3'));
    const skewCtx = await materializeHtlcPreparedInfraContext({
      state, proposalTxs: [skewInput],
      entityEncryptionPublicKey: state.entityEncryptionPublicKey!, entityEncryptionPrivateKey: hubPriv,
      isEntityOnline: () => true, profiles: [], parentFrameHash: state.prevFrameHash, height: 1, resolveRoute: async () => [],
    });
    expect(skewCtx.entries[0]?.outcome).toEqual({ kind: 'reject', reason: 'deadline_unsafe' });

    // Silence unused constant lint check if HTLC imported
    expect(HTLC.MIN_TIMELOCK_DELTA_MS).toBeGreaterThan(0);
    expect(HTLC_ENFORCEMENT_RESERVE_MS).toBeGreaterThan(0);
  });

  test('P1-5: applyHtlcTimeoutFollowups refuses to unwind inbound when secret is known and retires when inboundSettled', () => {
    const { state } = setupHub();
    putPaybook(state, {
      hashlock: HASHLOCK_1, tokenId: 1, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB,
      secret: SECRET_1, createdTimestamp: state.timestamp,
    });
    const p1 = createBookIntentProgram();
    const txs1: Array<{ accountId: string; tx: AccountTx }> = [];
    applyHtlcTimeoutFollowups(
      { env: {}, state, newState: state, input: { fromEntityId: BOB }, account: {}, outputs: [], accountTxs: txs1, candidateEffects: [], bookIntentSlot: p1.openSlot() } as never,
      [{ hashlock: HASHLOCK_1, reason: 'cancel' }],
    );
    applyBookIntentProgram(state, p1);
    expect(txs1).toEqual([]);
    expect(state.paybook.entries.get(HASHLOCK_1)?.outboundSettled).toBe(true);

    state.paybook.entries.get(HASHLOCK_1)!.inboundSettled = true;
    const p2 = createBookIntentProgram();
    const txs2: Array<{ accountId: string; tx: AccountTx }> = [];
    applyHtlcTimeoutFollowups(
      { env: {}, state, newState: state, input: { fromEntityId: BOB }, account: {}, outputs: [], accountTxs: txs2, candidateEffects: [], bookIntentSlot: p2.openSlot() } as never,
      [{ hashlock: HASHLOCK_1, reason: 'cancel' }],
    );
    applyBookIntentProgram(state, p2);
    expect(txs2).toEqual([]);
    expect(state.paybook.entries.has(HASHLOCK_1)).toBe(false);
  });

  test('P1-6: forwarding Hub retains paybook while outbound lock stays open and dispute-input collects pendingFee without crashing on conflict', async () => {
    const { state, bobAcc } = setupHub();
    const hubSentBob = isLeftEntity(HUB, BOB);
    bobAcc.state.locks = bobAcc.state.locks.updated(HASHLOCK_1, makeLock(hubSentBob));
    putPaybook(state, {
      hashlock: HASHLOCK_1, tokenId: 1, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB,
      secret: SECRET_1, secretAckPending: true, secretAckStartedAt: state.timestamp, secretAckDeadlineAt: state.timestamp + 120_000,
      createdTimestamp: state.timestamp,
    });
    const frame = {
      height: 2, timestamp: state.timestamp, jHeight: 0, prevFrameHash: '', accountStateRoot: '', stateHash: '',
      accountTxs: [{ type: 'htlc_resolve' as const, data: { lockId: HASHLOCK_1, outcome: 'secret' as const, secret: SECRET_1 } }],
    };
    const p1 = createBookIntentProgram();
    applyCommittedAccountFrameFollowups(state, ALICE, frame, true, [], undefined, [], p1.openSlot());
    applyBookIntentProgram(state, p1);
    const retained = state.paybook.entries.get(HASHLOCK_1);
    expect(retained?.inboundSettled).toBe(true);
    expect(retained?.secretAckPending).toBeUndefined();

    // Closing outbound now retires the retained forwarding entry.
    const p2 = createBookIntentProgram();
    applyCommittedAccountFrameFollowups(state, BOB, frame, false, [], undefined, [], p2.openSlot());
    applyBookIntentProgram(state, p2);
    expect(state.paybook.entries.has(HASHLOCK_1)).toBe(false);

    // Outbound commit before inbound marks outboundSettled = true.
    putPaybook(state, {
      hashlock: HASHLOCK_1, tokenId: 1, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB,
      secret: SECRET_1, createdTimestamp: state.timestamp,
    });
    const pOutFirst = createBookIntentProgram();
    applyCommittedAccountFrameFollowups(state, BOB, frame, false, [], undefined, [], pOutFirst.openSlot());
    applyBookIntentProgram(state, pOutFirst);
    expect(state.paybook.entries.get(HASHLOCK_1)?.outboundSettled).toBe(true);

    // applyHtlcSecretFollowups on an inboundSettled entry from a non-outbound Account keeps entry open;
    // from outbound it retires cleanly without pushing to finalized inbound.
    const SECRET_5 = `0x${'e5'.repeat(32)}`;
    const HASHLOCK_5 = hashHtlcSecret(SECRET_5);
    putPaybook(state, {
      hashlock: HASHLOCK_5, tokenId: 1, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB,
      inboundSettled: true, createdTimestamp: state.timestamp,
    });
    const pMallory = createBookIntentProgram();
    const malloryTxs: Array<{ accountId: string; tx: AccountTx }> = [];
    applyHtlcSecretFollowups(
      { env: {} as never, state, newState: state, input: { fromEntityId: MALLORY }, accountTxs: malloryTxs, candidateEffects: [], bookIntentSlot: pMallory.openSlot() },
      [{ hashlock: HASHLOCK_5, secret: SECRET_5 }],
    );
    applyBookIntentProgram(state, pMallory);
    expect(malloryTxs).toEqual([]);
    expect(state.paybook.entries.has(HASHLOCK_5)).toBe(true);

    // P2-1: failedProposalHtlcFollowup returns inbound_settled when route.inboundSettled or inboundAccount is disputed.
    expect(failedProposalHtlcFollowup(state, { hashlock: HASHLOCK_5, reason: 'capacity' }))
      .toEqual({ kind: 'inbound_settled', hashlock: HASHLOCK_5, reason: 'capacity' });

    // P2-2: applyKnownHtlcSecret skips pushing htlc_resolve and ACK timer on inboundSettled entry.
    const jSecretProgram = createBookIntentProgram();
    const jSecretTxs: Array<{ accountId: string; tx: AccountTx }> = [];
    applyKnownHtlcSecret(state, jSecretTxs, HASHLOCK_5, SECRET_5, 100, jSecretProgram.openSlot());
    applyBookIntentProgram(state, jSecretProgram);
    expect(jSecretTxs).toEqual([]);
    expect(state.paybook.entries.get(HASHLOCK_5)?.secretAckPending).toBeUndefined();

    // Reset secret for outbound finalize test.
    delete state.paybook.entries.get(HASHLOCK_5)!.secret;
    const pSettled = createBookIntentProgram();
    const settledTxs: Array<{ accountId: string; tx: AccountTx }> = [];
    applyHtlcSecretFollowups(
      { env: {} as never, state, newState: state, input: { fromEntityId: BOB }, accountTxs: settledTxs, candidateEffects: [], bookIntentSlot: pSettled.openSlot() },
      [{ hashlock: HASHLOCK_5, secret: SECRET_5 }],
    );
    applyBookIntentProgram(state, pSettled);
    expect(settledTxs).toEqual([]);
    expect(state.paybook.entries.has(HASHLOCK_5)).toBe(false);

    // Also verify disputed inboundAccount returns inbound_settled even when route.inboundSettled is absent.
    const SECRET_6 = `0x${'f6'.repeat(32)}`;
    const HASHLOCK_6 = hashHtlcSecret(SECRET_6);
    putPaybook(state, {
      hashlock: HASHLOCK_6, tokenId: 1, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB,
      createdTimestamp: state.timestamp,
    });
    state.accounts.get(ALICE)!.status = 'disputed';
    expect(failedProposalHtlcFollowup(state, { hashlock: HASHLOCK_6, reason: 'capacity' }))
      .toEqual({ kind: 'inbound_settled', hashlock: HASHLOCK_6, reason: 'capacity' });

    // Conflicting tokenId in paybook does NOT throw inside handleUnsafeAccountFrame.
    bobAcc.state.locks = bobAcc.state.locks.updated(HASHLOCK_2, makeLock(hubSentBob, { lockId: HASHLOCK_2, hashlock: HASHLOCK_2, tokenId: 1 }));
    putPaybook(state, {
      hashlock: HASHLOCK_2, tokenId: 2, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB,
      pendingFee: 5n, createdTimestamp: state.timestamp,
    });
    const conflictOut = await handleUnsafeAccountFrame({
      env: { state: { jReplicas: new Map() } } as never,
      state,
      input: {} as AccountInput,
      account: bobAcc,
      counterpartyId: BOB,
      createdAccount: false,
      dispute: { reason: 'late_reveal', evidenceSecrets: [{ hashlock: HASHLOCK_2, secret: SECRET_2 }] } as never,
      effects: { outputs: [], accountTxs: [], candidateEffects: [] } as never,
      bookIntentSlot: createBookIntentProgram().openSlot(),
    }).catch(err => err);
    // Downstream prepareDispute may reject due to minimal fixture, but MUST NOT throw PAYBOOK_TOKEN_CONFLICT.
    expect(String(conflictOut)).not.toContain('PAYBOOK_TOKEN_CONFLICT');
  });

  test('P2-A/B/C/D/E: prepared secret/UINT256 bounds, DisputeFinalized retire, command nonce/propose+vote expand, clearHtlcSecrets, and paybook validation', () => {
    const { state, aliceAcc, bobAcc, domain } = setupHub();

    // P2-A: mismatched final secret and > UINT256_MAX rejected.
    const badBinding = {
      fromEntityId: ALICE, toEntityId: HUB, domain,
      accountFrameHash: entity('30'), accountHeight: 1, envelopeHash: entity('40'),
      hashlock: HASHLOCK_1, tokenId: 1, amount: 10n, timelock: 100n, revealBeforeHeight: 9,
    };
    expect(() => validateHtlcPreparedInfraContext({
      version: 1, originated: [],
      entries: [{ binding: badBinding, outcome: { kind: 'final', secret: SECRET_2 } }],
    })).toThrow('HTLC_PREPARED_FINAL_SECRET_MISMATCH');
    expect(() => validateHtlcPreparedInfraContext({
      version: 1, originated: [],
      entries: [{ binding: { ...badBinding, amount: UINT256_MAX + 1n }, outcome: { kind: 'reject', reason: 'insufficient_capacity' } }],
    })).toThrow('HTLC_PREPARED_AMOUNT_INVALID');

    // P2-B: retireDisputedPaybookEntries unwinds active inbound on secret-less finalized outbound.
    aliceAcc.state.locks = aliceAcc.state.locks.updated(HASHLOCK_1, makeLock(isLeftEntity(ALICE, HUB)));
    expect(bobAcc.state.locks.size).toBe(0); // already cleared by dispute finality
    putPaybook(state, {
      hashlock: HASHLOCK_1, tokenId: 1, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB,
      createdTimestamp: state.timestamp,
    });
    const retireTxs: Array<{ accountId: string; tx: AccountTx }> = [];
    const rp = createBookIntentProgram();
    retireDisputedPaybookEntries(state, BOB, retireTxs, rp.openSlot());
    applyBookIntentProgram(state, rp);
    expect(state.paybook.entries.has(HASHLOCK_1)).toBe(false);
    expect(retireTxs).toEqual([
      { accountId: ALICE, tx: { type: 'htlc_resolve', data: { lockId: HASHLOCK_1, outcome: 'error', reason: 'downstream_error' } } },
    ]);

    // P2-C: expandEffectiveHtlcFrameTxsWithOwners skips retry nonce and expands same-frame propose + vote.
    const s1 = `0x${'10'.repeat(20)}`;
    const s2 = `0x${'20'.repeat(20)}`;
    const boardHash = entity('b0');
    const actionTxs: EntityTx[] = [{ type: 'htlcPayment', data: { targetEntityId: BOB, tokenId: 1, amount: 10n, maxSenderDebit: 12n, route: [HUB, BOB], deliveryMode: 'instant' } }];
    const action: ProposalAction = buildEntityTransactionProposalAction(actionTxs);
    const multiState = {
      config: { threshold: 2n, validators: [s1, s2], shares: { [s1]: 1n, [s2]: 1n } },
      proposals: new Map(),
      entityCommandNonces: { boardHash, boardEpoch: 1, bySigner: new Map([[s1, { nonce: 1n, commandHash: entity('c1') }]]) },
    } as unknown as EntityState;
    const retryCmd = {
      type: 'entityCommand',
      data: { authorSignerId: s1, boardHash, boardEpoch: 1, nonce: 1n, txs: action.data.txs },
    } as EntityTx;
    expect(expandEffectiveHtlcFrameTxsWithOwners(multiState, [retryCmd])).toEqual([]);

    const actionHash = hashEntityProposalAction(action);
    const proposalId = `prop_${createHash('sha256').update(safeStringify({ actionHash, proposer: s1, boardHash, boardEpoch: 1, commandNonce: 2n })).digest('hex')}`;
    const proposeCmd = {
      type: 'entityCommand',
      data: { authorSignerId: s1, boardHash, boardEpoch: 1, nonce: 2n, txs: [{ type: 'propose', data: { proposer: s1, action } }] },
    } as EntityTx;
    const voteCmd = {
      type: 'entityCommand',
      data: { authorSignerId: s2, boardHash, boardEpoch: 1, nonce: 1n, txs: [{ type: 'vote', data: { voter: s2, proposalId, choice: 'yes' } }] },
    } as EntityTx;
    expect(expandEffectiveHtlcFrameTxsWithOwners(multiState, [proposeCmd, voteCmd])).toHaveLength(1);

    // P2-D: clearHtlcSecrets clears registered caches without throwing.
    expect(() => clearHtlcSecrets()).not.toThrow();

    // P2-E: validateEntityState validates paybook entries and rejects corruption.
    const validForValidation = {
      ...state,
      accounts: new Map(),
      paybook: { feesEarned: state.paybook.feesEarned, entries: new Map(state.paybook.entries) },
    };
    expect(() => validateEntityState(validForValidation)).not.toThrow();
    const corrupt = { ...validForValidation, paybook: { feesEarned: -1n, entries: new Map() } };
    expect(() => validateEntityState(corrupt)).toThrow('feesEarned');
    const badSecretMap = new Map<string, PaybookEntry>([[HASHLOCK_1, { hashlock: HASHLOCK_1, secret: SECRET_2, createdTimestamp: 1 }]]);
    expect(() => validateEntityState({ ...validForValidation, paybook: { feesEarned: 0n, entries: badSecretMap } })).toThrow('hashlock mismatch');
    const badAckMap = new Map<string, PaybookEntry>([[HASHLOCK_1, { hashlock: HASHLOCK_1, secretAckPending: true, createdTimestamp: 1 }]]);
    expect(() => validateEntityState({ ...validForValidation, paybook: { feesEarned: 0n, entries: badAckMap } })).toThrow('secretAck fields invalid');
  });
});
