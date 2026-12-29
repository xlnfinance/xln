import { describe, expect, test } from 'bun:test';
import { hexlify } from 'ethers';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { createAccountSlots } from '../../../account/input/mempool';
import { collectDerivedDeadlines } from '../../../entity/scheduler/derived-deadlines';
import { deriveSignerKeySync } from '../../../account/crypto';
import {
  inboundPaymentTimeoutError,
  retireDisputedPaybookEntries,
} from '../../../books/pay/lifecycle';
import {
  expandEffectiveHtlcFrameTxsWithOwners,
  materializeHtlcPreparedInfraContext,
} from '../../../books/pay/materialize-context';
import { assertOriginatedHtlcPayments, hashRawHtlcPaymentTx } from '../../../books/pay/payment-admission';
import { validateHtlcPreparedInfraContext } from '../../../books/pay/prepared-context-validation';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { applyBookIntentProgram, createBookIntentProgram, type BookIntentSlotWriter } from '../../../entity/books/book-intents';
import { failedProposalHtlcFollowup } from '../../../entity/consensus/account/failed-proposal-followups';
import { applyKnownHtlcSecret } from '../../../entity/tx/j-events-htlc';
import { validateEntityState } from '../../../entity/state/state-validation';
import { applyCommittedAccountFrameFollowups } from '../../../entity/tx/handlers/account/committed-frame-followups';
import {
  applyCommittedHtlcLockFollowup,
  applyHtlcSecretFollowups,
  applyHtlcTimeoutFollowups,
  type HtlcFollowupContext,
} from '../../../entity/tx/handlers/account/committed-htlc-followups';
import { handleUnsafeAccountFrame } from '../../../entity/tx/handlers/account/dispute-input';
import {
  handleProcessHtlcTimeoutsEntityTx,
  handleResolveHtlcLockEntityTx,
} from '../../../entity/tx/handlers/htlc/direct';
import { advanceEntityCommandNonce } from '../../../entity/command';
import { getPrevFrameHash } from '../../../entity/consensus/frame/lineage';
import { prepareEntityTxState } from '../../../entity/state-clone';
import type { EntityTxExecutionOptions } from '../../../entity/tx/apply';
import { createEmptyEnv } from '../../../runtime';
import { buildCryptographicProfileFixture } from '../../helpers/cryptographic-profile';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';
import { propose, vote } from './context/paying-board';
import { maxHtlcHorizonMs } from '../../../account/htlc-deadline';
import { HTLC, HTLC_ENFORCEMENT_RESERVE_MS, LIMITS, resolveHtlcTimingProfile } from '../../../config/constants';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { MalformedEntityFrameInputError } from '../../../entity/tx/processing/invariant-errors';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import { createOnionEnvelopes } from '../../../protocol/htlc/codec/envelope';
import {
  clearHtlcSecrets,
  primeDecryptedOpaqueHtlcLayer,
  isDecryptedOpaqueHtlcLayerPrimed,
  hashOpaqueHtlcCiphertext,
} from '../../../protocol/htlc/multi-recipient';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { isLeftEntity } from '../../../protocol/identity/entity-id';
import type { EntityCandidateEffect, EntityState, PaybookEntry } from '../../../entity/types';
import type { AccountFrame, AccountReplica, AccountTx, HtlcLock } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import {
  addr,
  entity,
  installJurisdictions,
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

const runtimeFor = (state: EntityState) => {
  const env = createEmptyEnv('htlc-paybook');
  env.state.timestamp = state.timestamp;
  installJurisdictions(env, state.config.jurisdiction!);
  return env;
};

const execution = (state: EntityState, bookIntentSlot: BookIntentSlotWriter) => {
  const env = runtimeFor(state);
  const options: EntityTxExecutionOptions = {
    accountConsensusContext: createAccountConsensusContext(env, state),
    bookIntentSlot,
    storageChanges: [],
    candidateEffects: [],
  };
  return [env, options] as const;
};

const putLock = (account: AccountReplica, lock: HtlcLock): void => {
  const { locks } = account.state;
  if (!(locks instanceof PersistentAccountStateMap)) throw new Error('TEST_ACCOUNT_LOCKS_NOT_PERSISTENT');
  account.state.locks = locks.updated(lock.lockId, lock);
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

const followup = (
  state: EntityState,
  from: string,
  bookIntentSlot: BookIntentSlotWriter,
  accountTxs: HtlcFollowupContext['accountTxs'],
  candidateEffects: EntityCandidateEffect[] = [],
): HtlcFollowupContext => {
  const jurisdiction = state.config.jurisdiction!;
  const domain = { chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress! };
  return {
    env: runtimeFor(state),
    newState: state,
    input: makePeerInput(from, state.entityId, domain, state.timestamp, []).data,
    bookIntentSlot, accountTxs, candidateEffects, consumedPreparedHtlcBindings: new Set(),
  };
};

const prepareInbound = (state: EntityState, proposalTxs: EntityTx[]) =>
  materializeHtlcPreparedInfraContext({
    state, proposalTxs,
    entityEncryptionPublicKey: state.entityEncryptionPublicKey!,
    entityEncryptionPrivateKey: hexlify(deriveSignerKeySync(state.entityId, 'entity-encryption')),
    isEntityOnline: () => true,
    profiles: [],
    standingVotes: new Set(),
    assertRouteAuthority: async () => { throw new Error('Inbound preparation must not check an origin route'); },
    resolveRoute: async () => { throw new Error('Inbound preparation must not resolve an origin route'); },
  });

describe('HTLC Paybook', () => {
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
    // The frozen Account has no pending proposal.
    delete bobAcc.pendingFrame;
    delete bobAcc.pendingAccountInput;
    expect(inboundPaymentTimeoutError(state, ALICE, HASHLOCK_1)).toBeUndefined();

    bobAcc.status = 'dispute_preparing';
    expect(inboundPaymentTimeoutError(state, ALICE, HASHLOCK_1))
      .toBe(`HTLC_INBOUND_TIMEOUT_AWAITING_DOWNSTREAM_RESOLUTION:${HASHLOCK_1}`);

    bobAcc.status = 'disputed';
    bobAcc.activeDispute = {
      startedByLeft: false, initialProofbodyHash: entity('11'), initialNonce: 1, initialProposerIsLeft: false,
      disputeTimeout: state.timestamp / 1000 + 60, jNonce: 1, starterInitialArguments: '0x',
      starterCounterArguments: '0x', starterCounterProofbodyHash: entity('00'),
    };
    expect(inboundPaymentTimeoutError(state, ALICE, HASHLOCK_1))
      .toBe(`HTLC_INBOUND_TIMEOUT_AWAITING_DOWNSTREAM_RESOLUTION:${HASHLOCK_1}`);
  });

  test('P0-2: applyHtlcSecretFollowups ignores unrelated Account revealing originated secret', () => {
    const { j } = setupHub();
    const state = makeState(ALICE, addr('77'), j, HUB);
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
      followup(state, MALLORY, program.openSlot(), accountTxs, candidateEffects),
      [{ hashlock: HASHLOCK_1, secret: SECRET_1 }],
    );
    applyBookIntentProgram(state, program);
    expect(candidateEffects).toEqual([]);
    expect(state.paybook.entries.get(HASHLOCK_1)?.secret).toBeUndefined();

    // Legitimate outbound Hub reveal finalizes as expected.
    const legProgram = createBookIntentProgram();
    applyHtlcSecretFollowups(
      followup(state, HUB, legProgram.openSlot(), accountTxs, candidateEffects),
      [{ hashlock: HASHLOCK_1, secret: SECRET_1 }],
    );
    applyBookIntentProgram(state, legProgram);
    expect(candidateEffects.some(e => e.kind === 'runtimeEvent' && e.eventName === 'HtlcFinalized')).toBe(true);
    expect(state.paybook.entries.has(HASHLOCK_1)).toBe(false);
  });

  test('P0-3: materializeHtlcPreparedInfraContext attributes lockId!==hashlock and unparseable envelope layer to owner tx', async () => {
    const { state, domain } = setupHub();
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
        await prepareInbound(state, [owner]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MalformedEntityFrameInputError);
      expect((caught as MalformedEntityFrameInputError).frameTx).toBe(owner);
    }
  });

  const WAITING = { type: 'direct_payment', data: { tokenId: 1, amount: 1n } } as AccountTx;
  const waiting = (length: number): AccountTx[] => Array.from({ length }, () => WAITING);
  const inboundLock = (account: AccountReplica, payer: string, hashlock: string): void =>
    putLock(account, makeLock(isLeftEntity(payer, HUB), { lockId: hashlock, hashlock, timelock: 1_500_000n }));

  test('a finalized dispute takes only free slots of the payer, counting its frame, its stage and this event', () => {
    const retire = (used: { mempool?: number; frame?: number; staged?: number; event?: number }) => {
      const { state, aliceAcc } = setupHub();
      for (const hashlock of [HASHLOCK_1, HASHLOCK_2]) {
        inboundLock(aliceAcc, ALICE, hashlock);
        putPaybook(state, {
          hashlock, tokenId: 1, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB, createdTimestamp: state.timestamp,
        });
      }
      aliceAcc.mempool = waiting(LIMITS.ACCOUNT_MEMPOOL_SIZE - 2 + (used.mempool ?? 0) - (used.frame ?? 0));
      if (used.frame) aliceAcc.pendingFrame = { accountTxs: waiting(used.frame) } as AccountFrame;
      const queued = waiting(used.event ?? 0).map(tx => ({ accountId: ALICE, tx }));
      const before = queued.length;
      const program = createBookIntentProgram();
      retireDisputedPaybookEntries(state, BOB, queued, program.openSlot(),
        createAccountSlots(state.accounts, { stagedAccountTxs: () => waiting(used.staged ?? 0) }, queued));
      applyBookIntentProgram(state, program);
      expect(state.paybook.entries.size).toBe(0);
      expect(aliceAcc.state.locks.size).toBe(2);
      return queued.length - before;
    };
    expect(retire({})).toBe(2);
    expect(retire({ frame: 5 })).toBe(2);
    expect(retire({ mempool: 1 })).toBe(1);
    expect(retire({ staged: 1 })).toBe(1);
    expect(retire({ event: 1 })).toBe(1);
    expect(retire({ mempool: 1, frame: 5 })).toBe(1);
    expect(retire({ mempool: 2 })).toBe(0);
  });

  test('a full Account keeps its expired lock for later and never blocks the timeout of another customer', async () => {
    const { state, aliceAcc, malloryAcc } = setupHub(2_000_000);
    inboundLock(aliceAcc, ALICE, HASHLOCK_1);
    inboundLock(aliceAcc, ALICE, HASHLOCK_2);
    inboundLock(malloryAcc, MALLORY, HASHLOCK_1);
    const due = () => collectDerivedDeadlines(state, state.timestamp)
      .flatMap(deadline => deadline.type === 'htlc_timeout' ? [deadline.data] : []);
    const expire = async (expiredLocks: ReturnType<typeof due>) => {
      const program = createBookIntentProgram();
      const { accountTxs } = await handleProcessHtlcTimeoutsEntityTx(
        state, { type: 'processHtlcTimeouts', data: { expiredLocks } }, ...execution(state, program.openSlot()));
      return (accountTxs ?? []).map(({ accountId }) => accountId);
    };
    const all = due();
    expect(all).toHaveLength(3);

    aliceAcc.mempool = waiting(LIMITS.ACCOUNT_MEMPOOL_SIZE);
    expect(due().map(({ accountId }) => accountId)).toEqual([MALLORY]);
    // Also when the queue filled up after the wake was planned.
    expect(await expire(all)).toEqual([MALLORY]);

    aliceAcc.mempool = waiting(LIMITS.ACCOUNT_MEMPOOL_SIZE - 1);
    expect(due()).toHaveLength(3);
    expect((await expire(due())).sort()).toEqual([ALICE, MALLORY].sort());
    aliceAcc.mempool = [];
    expect(await expire(due())).toHaveLength(3);
  });

  test('a secret learned after unpaid inbound finality cannot earn the forwarding fee', async () => {
    const { state, bobAcc } = setupHub();
    putLock(bobAcc, makeLock(isLeftEntity(HUB, BOB), { amount: 99n }));
    putPaybook(state, {
      hashlock: HASHLOCK_1, tokenId: 1, amount: 100n, pendingFee: 1n,
      inboundEntity: ALICE, outboundEntity: BOB, createdTimestamp: state.timestamp,
    });
    const priorFees = state.paybook.feesEarned;
    const finality = createBookIntentProgram();
    retireDisputedPaybookEntries(state, ALICE, [], finality.openSlot(), () => true);
    applyBookIntentProgram(state, finality);
    expect(state.paybook.entries.get(HASHLOCK_1)?.inboundSettled).toBe(true);

    const draft = prepareEntityTxState(state);
    const resolution = createBookIntentProgram();
    const resolved = await handleResolveHtlcLockEntityTx(draft, {
      type: 'resolveHtlcLock',
      data: { counterpartyEntityId: BOB, lockId: HASHLOCK_1, secret: SECRET_1 },
    }, ...execution(draft, resolution.openSlot()));
    applyBookIntentProgram(resolved.newState, resolution);
    expect(resolved.newState.paybook.feesEarned).toBe(priorFees);
    expect(resolved.newState.paybook.entries.get(HASHLOCK_1)?.pendingFee).toBeUndefined();
    expect(resolved.accountTxs?.map(tx => tx.accountId)).toEqual([BOB]);
  });

  test('P1-1: manual resolveHtlcLock arms secretAckPending, forwards Hub fee/resolve, and rejects with FailureDispositionError', async () => {
    const { state, aliceAcc, bobAcc } = setupHub();
    const aliceSent = isLeftEntity(ALICE, HUB);
    const SECRET_3 = `0x${'c3'.repeat(32)}`;
    const HASHLOCK_3 = hashHtlcSecret(SECRET_3);
    const SECRET_4 = `0x${'d4'.repeat(32)}`;
    const HASHLOCK_4 = hashHtlcSecret(SECRET_4);
    putLock(aliceAcc, makeLock(aliceSent));
    putLock(aliceAcc, makeLock(aliceSent, { lockId: HASHLOCK_3, hashlock: HASHLOCK_3 }));
    const hubSent = isLeftEntity(HUB, BOB);
    putLock(bobAcc, makeLock(hubSent, { lockId: HASHLOCK_2, hashlock: HASHLOCK_2, amount: 95n }));
    putLock(bobAcc, makeLock(hubSent, { lockId: HASHLOCK_4, hashlock: HASHLOCK_4 }));

    const resolve = (
      current: EntityState, data: Extract<EntityTx, { type: 'resolveHtlcLock' }>['data'], slot: BookIntentSlotWriter,
    ) => {
      // A direct handler owns its candidate, just as it does under applyEntityTx.
      const draft = prepareEntityTxState(current);
      return handleResolveHtlcLockEntityTx(draft, { type: 'resolveHtlcLock', data }, ...execution(draft, slot));
    };

    // Inbound manual resolve arms secretAckPending.
    const inProgram = createBookIntentProgram();
    const inRes = await resolve(state, { counterpartyEntityId: ALICE, lockId: `0x${HASHLOCK_1.slice(2).toUpperCase()}`, secret: SECRET_1 }, inProgram.openSlot());
    applyBookIntentProgram(inRes.newState, inProgram);
    const inEntry = inRes.newState.paybook.entries.get(HASHLOCK_1);
    const wake = [{ entityId: HUB, signerId: state.config.validators[0], entityTxs: [] }];
    expect(inRes.outputs).toEqual(wake);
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
    const fwdRes = await resolve(state, { counterpartyEntityId: BOB, lockId: HASHLOCK_2, secret: SECRET_2 }, fwdProgram.openSlot());
    applyBookIntentProgram(fwdRes.newState, fwdProgram);
    expect(fwdRes.newState.paybook.feesEarned).toBe(5n);
    expect(fwdRes.newState.paybook.entries.get(HASHLOCK_2)?.pendingFee).toBeUndefined();
    expect(fwdRes.newState.paybook.entries.get(HASHLOCK_2)?.secretAckPending).toBe(true);
    // One proposer wake covers both Account transactions.
    expect(fwdRes.outputs).toEqual(wake);
    expect(fwdRes.accountTxs?.map(t => t.accountId)).toEqual([ALICE, BOB]);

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
    const inFeeRes = await resolve(state, { counterpartyEntityId: ALICE, lockId: HASHLOCK_3, secret: SECRET_3 }, inFeeProgram.openSlot());
    applyBookIntentProgram(inFeeRes.newState, inFeeProgram);
    expect(inFeeRes.newState.paybook.feesEarned).toBe(7n);
    const firstDeadline = inFeeRes.newState.paybook.entries.get(HASHLOCK_3)?.secretAckDeadlineAt;
    inFeeRes.newState.timestamp = state.timestamp + 50_000;
    const retryProgram = createBookIntentProgram();
    const retryRes = await resolve(inFeeRes.newState, { counterpartyEntityId: ALICE, lockId: HASHLOCK_3, secret: SECRET_3 }, retryProgram.openSlot());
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
    const scRes = await resolve(state, { counterpartyEntityId: BOB, lockId: HASHLOCK_4, secret: SECRET_4 }, scProgram.openSlot());
    applyBookIntentProgram(scRes.newState, scProgram);
    expect(scRes.accountTxs?.map(t => t.accountId)).toEqual([BOB]);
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
        await resolve(state, data, createBookIntentProgram().openSlot());
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FailureDispositionError);
      expect((caught as FailureDispositionError).disposition).toBe('reject');
    }

    // processHtlcTimeouts rejects malformed expiredLocks items with FailureDispositionError('reject').
    const processTimeouts = async () => handleProcessHtlcTimeoutsEntityTx(
      state,
      { type: 'processHtlcTimeouts', data: { expiredLocks: [{ accountId: ALICE, lockId: 'bad' }] } },
      ...execution(state, createBookIntentProgram().openSlot()),
    );
    await expect(processTimeouts()).rejects.toThrow(FailureDispositionError);
  });

  test('P1-2: applyCommittedHtlcLockFollowup refuses missing nextHopAccount and exhausted forward timelock cleanly', async () => {
    const { state, domain } = setupHub();
    const missingHop = entity('99');
    const envelopeHash = hashOpaqueHtlcCiphertext(OPAQUE);
    const makeCase = (nextHopEntityId: string, timelock: bigint, revealBeforeHeight: number) => {
      const tx: Extract<AccountTx, { type: 'htlc_lock' }> = {
        type: 'htlc_lock',
        data: { lockId: HASHLOCK_1, hashlock: HASHLOCK_1, tokenId: 1, amount: 10n, timelock, revealBeforeHeight, envelope: OPAQUE },
      };
      const input = makePeerInput(ALICE, HUB, domain, state.timestamp, [tx], entity('fa')).data;
      if (input.kind !== 'ack_frame') throw new Error('Expected an Account proposal');
      const frame = input.proposal.frame;
      const binding = { fromEntityId: ALICE, toEntityId: HUB, domain, accountFrameHash: frame.stateHash, accountHeight: 2, hashlock: HASHLOCK_1, tokenId: 1, amount: 10n, timelock, revealBeforeHeight, envelopeHash };
      const prepared = { binding, outcome: { kind: 'forward' as const, nextHopEntityId, forwardAmount: 9n, innerEnvelope: OPAQUE } };
      const accountTxs: Array<{ accountId: string; tx: AccountTx }> = [];
      const program = createBookIntentProgram();
      return {
        tx, frame, accountTxs, program,
        ctx: {
          ...followup(state, ALICE, program.openSlot(), accountTxs),
          input,
          infraContext: {
            version: 1, proposerReplicaId: [HUB, addr('77')].join(':'), entityId: HUB, proposerSignerId: addr('77'),
            parentFrameHash: getPrevFrameHash(state), height: state.height + 1, gossipProfiles: [],
            peerAssertions: [{ entityId: nextHopEntityId, online: true }],
            htlc: { version: 1, originated: [], entries: [prepared] },
          },
          preparedHtlcEntriesByBinding: new Map([[`${frame.stateHash}:${HASHLOCK_1}`, prepared]]),
        } satisfies HtlcFollowupContext,
      };
    };

    const missing = makeCase(missingHop, 5_000_000n, 1_000);
    await applyCommittedHtlcLockFollowup(missing.ctx, missing.tx, missing.frame, isLeftEntity(ALICE, HUB), true);
    expect(missing.accountTxs).toEqual([
      { accountId: ALICE, tx: { type: 'htlc_resolve', data: { lockId: HASHLOCK_1, outcome: 'error', reason: 'next_hop_account_missing' } } },
    ]);

    const exhausted = makeCase(BOB, 1_000n, 1_000);
    await applyCommittedHtlcLockFollowup(exhausted.ctx, exhausted.tx, exhausted.frame, isLeftEntity(ALICE, HUB), true);
    expect(exhausted.accountTxs).toEqual([
      { accountId: ALICE, tx: { type: 'htlc_resolve', data: { lockId: HASHLOCK_1, outcome: 'error', reason: 'deadline_unsafe' } } },
    ]);
  });

  test('P1-3: assertOriginatedHtlcPayments rejects missing intermediate profile via FailureDispositionError', () => {
    const { j } = setupHub();
    const state = makeState(ALICE, addr('77'), j, HUB);
    const tx: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: { targetEntityId: BOB, tokenId: 1, amount: 10n, maxSenderDebit: 15n, route: [ALICE, HUB, BOB], deliveryMode: 'instant' },
    };
    const origin = {
      txHash: hashRawHtlcPaymentTx(tx),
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
    let caught: unknown;
    try {
      assertOriginatedHtlcPayments({
        state,
        proposalTxs: [tx],
        profiles: [{
          ...buildCryptographicProfileFixture({ entityId: ALICE, name: 'Alice', signingSeed: 'htlc-profile' }),
          entityEncryptionPublicKey: state.entityEncryptionPublicKey!,
          metadata: { isHub: false, routingFeePPM: 0, baseFee: 0n },
          accounts: [],
        }],
        refusableDrafts: new Map(),
        originated: [origin],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FailureDispositionError);
    expect((caught as FailureDispositionError).disposition).toBe('reject');
    expect(String(caught)).toContain('HTLC_PAYMENT_PROFILE_MATCH_COUNT');
  });

  test('P1-4: inbound deadline enforces outboundTimelock, clock skew, monotonic j_event/j_anchor, and final horizon', async () => {
    const now = 1_000_000;
    const { state, domain, bobAcc } = setupHub(now);
    state.config.jurisdiction = { ...state.config.jurisdiction!, blockTimeMs: 12_000 };
    const { enforcementReserveMs, minTimelockDeltaMs } = resolveHtlcTimingProfile(domain.chainId);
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
    const tightCtx = await prepareInbound(state, [fwdInput]);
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
    const anchorCtx = await prepareInbound(bobState, [jAnchorTx, staleJEvent, finalInput]);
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
    const overCtx = await prepareInbound(bobState, [overInput]);
    expect(overCtx.entries[0]?.outcome).toEqual({ kind: 'reject', reason: 'deadline_unsafe' });

    // Clock skew via nextHop currentFrame timestamp also rejects forward outcome.
    const safeTimelock = BigInt(now + enforcementReserveMs + 2 * minTimelockDeltaMs + 5_000);
    const skewEnv = await createOnionEnvelopes(
      [ALICE, HUB, BOB], SECRET_1, pks, [domain, domain],
      new Map([[HUB, 100n]]), '', now,
      { blockTimeMs: 12_000, chainId: domain.chainId, hashlock: HASHLOCK_1, tokenId: 1, senderLockAmount: 100n, timelock: safeTimelock, revealBeforeHeight: 500 },
      makeEphemeral(60),
    );
    const skewInput = makePeerInput(ALICE, HUB, domain, now, [{
      type: 'htlc_lock',
      data: { lockId: HASHLOCK_1, hashlock: HASHLOCK_1, tokenId: 1, amount: 100n, timelock: safeTimelock, revealBeforeHeight: 500, envelope: skewEnv },
    }], entity('f3'));
    const timelyCtx = await prepareInbound(state, [skewInput]);
    expect(timelyCtx.entries[0]?.outcome.kind).toBe('forward');
    bobAcc.currentFrame = { ...bobAcc.currentFrame, timestamp: now + 10_000 };
    const skewCtx = await prepareInbound(state, [skewInput]);
    expect(skewCtx.entries[0]?.outcome).toEqual({ kind: 'reject', reason: 'deadline_unsafe' });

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
      followup(state, BOB, p1.openSlot(), txs1),
      [{ hashlock: HASHLOCK_1, reason: 'cancel' }],
    );
    applyBookIntentProgram(state, p1);
    expect(txs1).toEqual([]);
    expect(state.paybook.entries.get(HASHLOCK_1)?.outboundSettled).toBe(true);

    state.paybook.entries.get(HASHLOCK_1)!.inboundSettled = true;
    const p2 = createBookIntentProgram();
    const txs2: Array<{ accountId: string; tx: AccountTx }> = [];
    applyHtlcTimeoutFollowups(
      followup(state, BOB, p2.openSlot(), txs2),
      [{ hashlock: HASHLOCK_1, reason: 'cancel' }],
    );
    applyBookIntentProgram(state, p2);
    expect(txs2).toEqual([]);
    expect(state.paybook.entries.has(HASHLOCK_1)).toBe(false);
  });

  test('P1-6: forwarding Hub retains paybook while outbound lock stays open and dispute-input collects pendingFee without crashing on conflict', async () => {
    const { state, bobAcc, domain } = setupHub();
    const hubSentBob = isLeftEntity(HUB, BOB);
    putLock(bobAcc, makeLock(hubSentBob));
    putPaybook(state, {
      hashlock: HASHLOCK_1, tokenId: 1, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB,
      secret: SECRET_1, secretAckPending: true, secretAckStartedAt: state.timestamp, secretAckDeadlineAt: state.timestamp + 120_000,
      createdTimestamp: state.timestamp,
    });
    const frame: AccountFrame = {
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
      followup(state, MALLORY, pMallory.openSlot(), malloryTxs),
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
      followup(state, BOB, pSettled.openSlot(), settledTxs),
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
    putLock(bobAcc, makeLock(hubSentBob, { lockId: HASHLOCK_2, hashlock: HASHLOCK_2, tokenId: 1 }));
    putPaybook(state, {
      hashlock: HASHLOCK_2, tokenId: 2, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB,
      pendingFee: 5n, createdTimestamp: state.timestamp,
    });
    const conflict = createBookIntentProgram();
    const slot = conflict.openSlot();
    const [env, options] = execution(state, slot);
    const effects = {
      outputs: [], accountTxs: [], candidateEffects: [], hashesToSign: [],
      swapOffersCreated: [], swapCancelRequests: [], swapOffersCancelled: [],
    };
    await handleUnsafeAccountFrame({
      env, state, input: makePeerInput(BOB, HUB, domain, state.timestamp, frame.accountTxs).data,
      account: bobAcc, counterpartyId: BOB, createdAccount: false, effects, options,
    }, { reason: 'late_reveal', evidenceSecrets: [{ hashlock: HASHLOCK_2, secret: SECRET_2 }] });
    applyBookIntentProgram(state, conflict);
    expect(effects.accountTxs).toEqual([]);
    expect(state.paybook.entries.get(HASHLOCK_2)).toMatchObject({ tokenId: 2, pendingFee: 5n });
    expect(state.paybook.entries.get(HASHLOCK_2)?.secret).toBeUndefined();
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
    putLock(aliceAcc, makeLock(isLeftEntity(ALICE, HUB)));
    expect(bobAcc.state.locks.size).toBe(0); // already cleared by dispute finality
    putPaybook(state, {
      hashlock: HASHLOCK_1, tokenId: 1, amount: 100n, inboundEntity: ALICE, outboundEntity: BOB,
      createdTimestamp: state.timestamp,
    });
    const retireTxs: Array<{ accountId: string; tx: AccountTx }> = [];
    const rp = createBookIntentProgram();
    retireDisputedPaybookEntries(state, BOB, retireTxs, rp.openSlot(), () => true);
    applyBookIntentProgram(state, rp);
    expect(state.paybook.entries.has(HASHLOCK_1)).toBe(false);
    expect(retireTxs).toEqual([
      { accountId: ALICE, tx: { type: 'htlc_resolve', data: { lockId: HASHLOCK_1, outcome: 'error', reason: 'downstream_error' } } },
    ]);

    // P2-C: expandEffectiveHtlcFrameTxsWithOwners skips retry nonce and expands same-frame propose + vote.
    const board = createEntityProposalFixture('htlc-commands', 2n, ['1', '2']);
    const leader = board.createValidator('1');
    const second = board.createValidator('2');
    const payment: EntityTx = {
      type: 'htlcPayment',
      data: { targetEntityId: BOB, tokenId: 1, amount: 10n, maxSenderDebit: 12n, route: [board.entityId, BOB], deliveryMode: 'instant' },
    };
    const asked = propose(leader, [payment]);
    const approving = vote(second, asked.id);
    const expanded = expandEffectiveHtlcFrameTxsWithOwners(leader.replica.state, [asked.command, approving]);
    expect(expanded).toHaveLength(1);
    expect(expanded[0]?.tx).toEqual(payment);
    expect(expanded[0]?.owner).toBe(approving);
    if (approving.type !== 'entityCommand') throw new Error('Expected a signed vote');
    const afterVote = advanceEntityCommandNonce(leader.replica.state, approving.data);
    expect(expandEffectiveHtlcFrameTxsWithOwners(afterVote, [asked.command, approving])).toEqual([]);

    // P2-D: clearing the active layer cache removes an actual memoized value.
    const publicKey = state.entityEncryptionPublicKey!;
    const contextHash = entity('40');
    primeDecryptedOpaqueHtlcLayer(OPAQUE, publicKey, contextHash, Uint8Array.of(1, 2, 3));
    expect(isDecryptedOpaqueHtlcLayerPrimed(OPAQUE, publicKey, contextHash)).toBe(true);
    expect(() => clearHtlcSecrets()).not.toThrow();
    expect(isDecryptedOpaqueHtlcLayerPrimed(OPAQUE, publicKey, contextHash)).toBe(false);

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
