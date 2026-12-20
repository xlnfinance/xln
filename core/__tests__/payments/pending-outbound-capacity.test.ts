import { describe, expect, test } from 'bun:test';
import { getBytes, hexlify } from 'ethers';
import { x25519 } from '@noble/curves/ed25519.js';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from '../../account/crypto';
import { createDefaultDelta } from '../../account/state/delta';
import { PersistentAccountStateMap } from '../../account/state/persistent-state-map';
import {
  committedAvailableOutboundCapacity,
  localAvailableOutboundCapacity,
} from '../../books/pay/outbound-capacity';
import {
  failOriginatedPayment,
  terminatePayment,
} from '../../books/pay/lifecycle';
import {
  assertHtlcPreparedInfraContext,
  materializeHtlcPreparedInfraContext,
} from '../../books/pay/materialize-context';
import { hashRawHtlcPaymentTx, validatePreparedHtlcPayment } from '../../books/pay/payment-admission';
import { advanceEntityCommandNonce, prepareLocallyAuthoredEntityTxs } from '../../entity/command';
import { applyBookIntentProgram, createBookIntentProgram } from '../../entity/books/book-intents';
import { applyEntityFrame } from '../../entity/consensus/frame/application';
import { selectProposableEntityTxs } from '../../entity/consensus/proposal/policy';
import { MalformedEntityFrameInputError } from '../../entity/tx/processing/invariant-errors';
import type { Profile } from '../../entity/profile';
import { computeCanonicalEntityConsensusStateHashCold } from '../../entity/consensus/state-root';
import { handleHtlcPayment } from '../../entity/tx/handlers/htlc/payment';
import { handleDirectPaymentEntityTx } from '../../entity/tx/handlers/payments/direct-payment';
import { buildQuorumHanko, getEntityConfigBoardHash } from '../../hanko/signing';
import { computeProfileHash, signProfileRuntimeRoute } from '../../entity/profile/profile-signing';
import { buildLocalEntityProfile } from '../../runtime/envelope/gossip/profile';
import { readEntityFrameEventMessages } from '../../entity/frame-events';
import { withDeterministicHtlcTestSecret } from '../../protocol/htlc/test-secret-capability';
import { createOnionEnvelopes } from '../../protocol/htlc/codec/envelope';
import { hashHtlcSecret } from '../../protocol/htlc/utils';
import { applyRuntimeInput, createEmptyEnv } from '../../runtime';
import type { AccountFrame, AccountTx, Delta, HtlcLock } from '../../types/account';
import type { EntityTx } from '../../types/entity-tx';
import type { EntityInfraContext } from '../../types/entity/infra-context';
import type { PreparedOriginatedHtlcPayment } from '../../types/entity/htlc-infra-context';
import { entity, getTestAccountForWrite, makeAccount, makeJurisdiction, makeState, openWritableEntityAccounts, putTestAccountDelta, secret } from '../helpers/cross-j';
import { accountOf, balance, deliver, local, openNet, pay, putAccount, settle, START } from '../helpers/consensus/entity-net';

const x25519Public = (privateKey: string): string => hexlify(x25519.getPublicKey(getBytes(privateKey)));
const envelopeStub = {
  version: 'xln:htlc-opaque:aes-gcm' as const,
  ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};

const makeFundedDelta = (tokenId: number, selfIsLeft: boolean, outCapacity: bigint, hold = 0n): Delta => {
  const delta = createDefaultDelta(tokenId);
  delta.collateral = outCapacity + hold;
  delta.leftCreditLimit = 0n;
  delta.rightCreditLimit = 0n;
  delta.offdelta = selfIsLeft ? outCapacity + hold : 0n;
  delta.leftHold = selfIsLeft ? hold : 0n;
  delta.rightHold = selfIsLeft ? 0n : hold;
  return delta;
};

const makePreparedOrigin = (
  tx: Extract<EntityTx, { type: 'htlcPayment' }>,
  hashlock: string,
  senderLockAmount: bigint,
  nextHopEntityId: string,
  timestamp: number,
): PreparedOriginatedHtlcPayment => ({
  txHash: hashRawHtlcPaymentTx(tx),
  targetEntityId: tx.data.targetEntityId.toLowerCase(),
  tokenId: tx.data.tokenId,
  recipientAmount: tx.data.amount,
  route: tx.data.route,
  description: tx.data.description ?? '',
  deliveryMode: tx.data.deliveryMode,
  startedAtMs: timestamp,
  hashlock,
  senderLockAmount,
  maxSenderDebit: tx.data.maxSenderDebit,
  totalFee: senderLockAmount - tx.data.amount,
  timelock: BigInt(timestamp + 200_000),
  revealBeforeHeight: 200,
  nextHopEntityId,
  envelope: envelopeStub,
});

const makeInfraContext = (
  entityId: string,
  signerId: string,
  height: number,
  originated: PreparedOriginatedHtlcPayment[],
  entries: EntityInfraContext['htlc']['entries'] = [],
  peerAssertions: EntityInfraContext['peerAssertions'] = [],
): EntityInfraContext => ({
  version: 1,
  proposerReplicaId: `${entityId}:${signerId}`,
  entityId,
  proposerSignerId: signerId,
  parentFrameHash: 'genesis',
  height,
  gossipProfiles: [],
  peerAssertions,
  htlc: { version: 1, entries, originated },
});

const makeInboundLockInput = async (input: {
  source: string;
  hub: string;
  target: string;
  hubState: ReturnType<typeof makeState>;
  domain: { chainId: number; depositoryAddress: string };
  preimage: string;
  inboundAmount: bigint;
  forwardAmount: bigint;
  frameHeight: number;
  frameHash: string;
  timelock?: bigint;
  revealBeforeHeight?: number;
}) => {
  const sourcePrivateKey = secret('71');
  const targetPrivateKey = secret('73');
  const publicKeys = new Map([
    [input.source, x25519Public(sourcePrivateKey)],
    [input.hub, input.hubState.entityEncryptionPublicKey],
    [input.target, x25519Public(targetPrivateKey)],
  ]);
  const hashlock = hashHtlcSecret(input.preimage);
  const timelock = input.timelock ?? BigInt(input.hubState.timestamp + 200_000);
  const revealBeforeHeight = input.revealBeforeHeight ?? 200;
  const envelope = await createOnionEnvelopes(
    [input.source, input.hub, input.target],
    input.preimage,
    publicKeys,
    [input.domain, input.domain],
    new Map([[input.hub, input.forwardAmount]]),
    undefined,
    input.hubState.timestamp,
    {
      hashlock,
      tokenId: 1,
      senderLockAmount: input.inboundAmount,
      timelock,
      revealBeforeHeight,
      blockTimeMs: 1_000,
    },
    () => sourcePrivateKey,
  );
  const lockTx: Extract<AccountTx, { type: 'htlc_lock' }> = {
    type: 'htlc_lock',
    data: {
      lockId: hashlock,
      hashlock,
      tokenId: 1,
      amount: input.inboundAmount,
      timelock,
      revealBeforeHeight,
      envelope,
    },
  };
  const frame: AccountFrame = {
    height: input.frameHeight,
    timestamp: input.hubState.timestamp,
    jHeight: 0,
    accountTxs: [lockTx],
    prevFrameHash: '',
    accountStateRoot: secret('91'),
    stateHash: input.frameHash,
  };
  const accountInput: EntityTx = {
    type: 'accountInput',
    data: {
      kind: 'ack_frame',
      fromEntityId: input.source,
      toEntityId: input.hub,
      domain: input.domain,
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      proposal: { frame, frameHanko: secret('93') },
    },
  };
  return { hashlock, accountInput };
};

const setupTwoHopState = (capacity: bigint) => {
  const source = entity('11');
  const hub = entity('22');
  const target = entity('33');
  const signerId = `0x${'66'.repeat(20)}`;
  const jurisdiction = makeJurisdiction('cap-test', 31_337, '44', '55');
  const domain = { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress };
  const state = makeState(source, signerId, jurisdiction, hub);
  const hubAccount = getTestAccountForWrite(state, hub);
  const selfIsLeft = hubAccount.state.leftEntity.toLowerCase() === source.toLowerCase();
  putTestAccountDelta(hubAccount, makeFundedDelta(1, selfIsLeft, capacity));
  return { source, hub, target, signerId, jurisdiction, domain, state, selfIsLeft };
};

describe('pending outbound payment capacity accounting', () => {
  test('committed state root and execution are invariant to local account.mempool and account.pendingFrame', async () => {
    const setupReplica = () => {
      const fixture = setupTwoHopState(100_000n);
      const bookIntents = createBookIntentProgram();
      return { ...fixture, bookIntents };
    };
    const replicaA = setupReplica();
    const replicaB = setupReplica();

    // Pollute replicaB's non-committed local queues with huge outbound debits.
    const accountB = getTestAccountForWrite(replicaB.state, replicaB.hub);
    const queuedDirect: AccountTx = {
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 95_000n,
        route: [replicaB.hub],
        description: 'local pending',
        fromEntityId: replicaB.source,
        toEntityId: replicaB.hub,
        deliveryMode: 'direct',
      },
    };
    accountB.mempool = [queuedDirect];
    accountB.pendingFrame = {
      height: 1,
      timestamp: replicaB.state.timestamp,
      jHeight: 0,
      accountTxs: [queuedDirect],
      prevFrameHash: '',
      accountStateRoot: secret('a1'),
      stateHash: secret('a2'),
    };

    const htlcTx: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: {
        targetEntityId: replicaA.target,
        tokenId: 1,
        amount: 60_000n,
        maxSenderDebit: 70_000n,
        route: [replicaA.source, replicaA.hub, replicaA.target],
        deliveryMode: 'instant',
        startedAtMs: replicaA.state.timestamp,
      },
    };
    const directTx: Extract<EntityTx, { type: 'directPayment' }> = {
      type: 'directPayment',
      data: {
        targetEntityId: replicaA.hub,
        tokenId: 1,
        amount: 20_000n,
        route: [replicaA.source, replicaA.hub],
        deliveryMode: 'direct',
      },
    };
    const prepared = makePreparedOrigin(htlcTx, hashHtlcSecret(secret('01')), 65_000n, replicaA.hub, replicaA.state.timestamp);
    const infra = makeInfraContext(replicaA.source, replicaA.signerId, 1, [prepared]);
    const env = { quietRuntimeLogs: true } as any;

    const runFrame = async (fixture: ReturnType<typeof setupReplica>) => {
      const r1 = await handleHtlcPayment(
        fixture.state,
        htlcTx,
        env,
        [],
        true,
        infra,
        fixture.bookIntents.openSlot(),
      );
      const r2 = await handleDirectPaymentEntityTx(
        env,
        r1.newState,
        directTx,
        [],
        true,
        fixture.bookIntents.openSlot(),
      );
      applyBookIntentProgram(r2.newState, fixture.bookIntents);
      return {
        root: computeCanonicalEntityConsensusStateHashCold(r2.newState),
        htlcAccountTxs: r1.accountTxs.length,
        directAccountTxs: r2.accountTxs?.length ?? 0,
      };
    };

    const outA = await runFrame(replicaA);
    const outB = await runFrame(replicaB);
    expect(outA.htlcAccountTxs).toBe(1);
    expect(outA.directAccountTxs).toBe(1);
    expect(outB).toEqual(outA);
    // Tier 2 local view reflects the un-ACKed local queue on replicaB only.
    expect(localAvailableOutboundCapacity(replicaB.state, replicaB.hub, 1)).toBe(0n);
    expect(localAvailableOutboundCapacity(replicaA.state, replicaA.hub, 1)).toBe(35_000n);
  });

  test('persists exact senderLockAmount with multi-hop routing fees and enforces remaining capacity before ACK', async () => {
    const { source, hub, target, signerId, state } = setupTwoHopState(100_000n);
    const env = { quietRuntimeLogs: true } as any;
    const bookIntents = createBookIntentProgram();

    const tx1: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target,
        tokenId: 1,
        amount: 60_000n,
        maxSenderDebit: 70_000n,
        route: [source, hub, target],
        deliveryMode: 'instant',
        startedAtMs: state.timestamp,
      },
    };
    const hashlock1 = hashHtlcSecret(secret('12'));
    const prepared1 = makePreparedOrigin(tx1, hashlock1, 65_000n, hub, state.timestamp);
    const res1 = await handleHtlcPayment(
      state,
      tx1,
      env,
      [],
      true,
      makeInfraContext(source, signerId, 1, [prepared1]),
      bookIntents.openSlot(),
    );
    applyBookIntentProgram(res1.newState, bookIntents);
    expect(res1.newState.paybook.entries.get(hashlock1)?.senderLockAmount).toBe(65_000n);
    expect(committedAvailableOutboundCapacity(res1.newState, hub, 1)).toBe(35_000n);

    const txTooLarge: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target,
        tokenId: 1,
        amount: 36_000n,
        maxSenderDebit: 36_000n,
        route: [source, hub, target],
        deliveryMode: 'instant',
        startedAtMs: res1.newState.timestamp,
      },
    };
    const preparedTooLarge = makePreparedOrigin(txTooLarge, hashHtlcSecret(secret('13')), 36_000n, hub, res1.newState.timestamp);
    expect(() =>
      validatePreparedHtlcPayment(
        res1.newState,
        txTooLarge,
        makeInfraContext(source, signerId, 2, [preparedTooLarge]),
      ),
    ).toThrow('HTLC_PAYMENT_OUTBOUND_CAPACITY_INSUFFICIENT');

    const txExact: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target,
        tokenId: 1,
        amount: 35_000n,
        maxSenderDebit: 35_000n,
        route: [source, hub, target],
        deliveryMode: 'instant',
        startedAtMs: res1.newState.timestamp,
      },
    };
    const hashlockExact = hashHtlcSecret(secret('14'));
    const preparedExact = makePreparedOrigin(txExact, hashlockExact, 35_000n, hub, res1.newState.timestamp);
    const bookIntents2 = createBookIntentProgram();
    const res2 = await handleHtlcPayment(
      res1.newState,
      txExact,
      env,
      [],
      true,
      makeInfraContext(source, signerId, 2, [preparedExact]),
      bookIntents2.openSlot(),
    );
    applyBookIntentProgram(res2.newState, bookIntents2);
    expect(res2.newState.paybook.entries.get(hashlockExact)?.senderLockAmount).toBeUndefined();
    expect(committedAvailableOutboundCapacity(res2.newState, hub, 1)).toBe(0n);
  });

  test('shares remaining capacity across same-batch originated HTLCs, direct payments, inbound forwards, and deduplicates retransmits', async () => {
    // Part A: Two htlcPayments + directPayment in one Entity frame.
    const { source, hub, target, signerId, state } = setupTwoHopState(100_000n);
    const env = { quietRuntimeLogs: true } as any;
    const bookIntents = createBookIntentProgram();
    const htlc1: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target, tokenId: 1, amount: 40_000n, maxSenderDebit: 45_000n,
        route: [source, hub, target], deliveryMode: 'instant', startedAtMs: state.timestamp,
      },
    };
    const htlc2: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target, tokenId: 1, amount: 30_000n, maxSenderDebit: 35_000n,
        route: [source, hub, target], deliveryMode: 'instant', startedAtMs: state.timestamp,
      },
    };
    const p1 = makePreparedOrigin(htlc1, hashHtlcSecret(secret('21')), 42_000n, hub, state.timestamp);
    const p2 = makePreparedOrigin(htlc2, hashHtlcSecret(secret('22')), 33_000n, hub, state.timestamp);
    const infra = makeInfraContext(source, signerId, 1, [p1, p2]);

    const afterHtlc1 = await handleHtlcPayment(state, htlc1, env, [], true, infra, bookIntents.openSlot());
    const directFit = await handleDirectPaymentEntityTx(
      env,
      afterHtlc1.newState,
      { type: 'directPayment', data: { targetEntityId: hub, tokenId: 1, amount: 30_000n, route: [source, hub], deliveryMode: 'direct' } },
      [],
      true,
      bookIntents.openSlot(),
    );
    expect(directFit.accountTxs).toHaveLength(1);
    expect(() =>
      validatePreparedHtlcPayment(
        directFit.newState,
        htlc2,
        infra,
        hashlock => bookIntents.openSlot().hasPaybookEntry(directFit.newState, hashlock),
        bookIntents.openSlot(),
      ),
    ).toThrow('HTLC_PAYMENT_OUTBOUND_CAPACITY_INSUFFICIENT');

    // Part B: Inbound forwards + directPayment + exact retransmit deduplication in materialize/assert context.
    const hubJurisdiction = makeJurisdiction('batch-fwd', 31_337, '44', '55');
    const hubDomain = { chainId: hubJurisdiction.chainId, depositoryAddress: hubJurisdiction.depositoryAddress };
    const hubState = makeState(hub, signerId, hubJurisdiction, source);
    const outAccount = makeAccount(hub, target, hubJurisdiction);
    const hubIsLeft = outAccount.state.leftEntity.toLowerCase() === hub.toLowerCase();
    putTestAccountDelta(outAccount, makeFundedDelta(1, hubIsLeft, 100_000n));
    openWritableEntityAccounts(hubState).set(target, outAccount);
    const hubPrivateKey = hexlify(deriveSignerKeySync(hub, 'entity-encryption'));

    const fwd1 = await makeInboundLockInput({
      source, hub, target, hubState, domain: hubDomain,
      preimage: secret('31'), inboundAmount: 65_000n, forwardAmount: 60_000n, frameHeight: 1, frameHash: secret('c1'),
    });
    const fwd2 = await makeInboundLockInput({
      source, hub, target, hubState, domain: hubDomain,
      preimage: secret('32'), inboundAmount: 50_000n, forwardAmount: 45_000n, frameHeight: 2, frameHash: secret('c2'),
    });
    const directReserve: EntityTx = {
      type: 'directPayment',
      data: { targetEntityId: target, tokenId: 1, amount: 50_000n, route: [hub, target], deliveryMode: 'direct' },
    };

    // Identical retransmit of fwd1 must NOT reserve 60_000n twice; fwd2 (45_000n) still exceeds remaining 40_000n.
    const matRetransmit = await materializeHtlcPreparedInfraContext({
      state: hubState,
      proposalTxs: [fwd1.accountInput, fwd1.accountInput, fwd2.accountInput],
      entityEncryptionPublicKey: hubState.entityEncryptionPublicKey,
      entityEncryptionPrivateKey: hubPrivateKey,
      isEntityOnline: () => true,
      profiles: [],
      parentFrameHash: hubState.prevFrameHash!,
      height: hubState.height + 1,
      resolveRoute: async () => { throw new Error('unexpected route resolve'); },
    });
    expect(matRetransmit.entries).toHaveLength(2);
    const byHash = new Map(matRetransmit.entries.map(entry => [entry.binding.hashlock, entry.outcome]));
    expect(byHash.get(fwd1.hashlock)?.kind).toBe('forward');
    expect(byHash.get(fwd2.hashlock)).toEqual({ kind: 'reject', reason: 'insufficient_capacity' });

    // directPayment (50_000n) + fwd1 (60_000n) => fwd1 rejected for insufficient_capacity, validator replay agrees.
    const matWithDirect = await materializeHtlcPreparedInfraContext({
      state: hubState,
      proposalTxs: [directReserve, fwd1.accountInput],
      entityEncryptionPublicKey: hubState.entityEncryptionPublicKey,
      entityEncryptionPrivateKey: hubPrivateKey,
      isEntityOnline: () => true,
      profiles: [],
      parentFrameHash: hubState.prevFrameHash!,
      height: hubState.height + 1,
      resolveRoute: async () => { throw new Error('unexpected route resolve'); },
    });
    expect(matWithDirect.entries[0]?.outcome).toEqual({ kind: 'reject', reason: 'insufficient_capacity' });
    await assertHtlcPreparedInfraContext({
      state: hubState,
      proposalTxs: [directReserve, fwd1.accountInput],
      context: makeInfraContext(hub, signerId, hubState.height + 1, [], matWithDirect.entries, [{ entityId: target, online: true }]),
      entityEncryptionPrivateKey: hubPrivateKey,
    });
  });

  test('does not double-count on ACK and restores capacity on resolve ACK or proposal reject', async () => {
    const { source, hub, target, signerId, state, selfIsLeft } = setupTwoHopState(100_000n);
    const env = { quietRuntimeLogs: true } as any;
    const bookIntents = createBookIntentProgram();
    const tx: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target, tokenId: 1, amount: 60_000n, maxSenderDebit: 70_000n,
        route: [source, hub, target], deliveryMode: 'instant', startedAtMs: state.timestamp,
      },
    };
    const hashlock = hashHtlcSecret(secret('41'));
    const prepared = makePreparedOrigin(tx, hashlock, 65_000n, hub, state.timestamp);
    const res = await handleHtlcPayment(
      state,
      tx,
      env,
      [],
      true,
      makeInfraContext(source, signerId, 1, [prepared]),
      bookIntents.openSlot(),
    );
    applyBookIntentProgram(res.newState, bookIntents);
    // Before ACK: paybook reserves 65_000n.
    expect(committedAvailableOutboundCapacity(res.newState, hub, 1)).toBe(35_000n);

    // After ACK: lock enters account.state.locks and delta hold increases by 65_000n.
    const account = getTestAccountForWrite(res.newState, hub);
    const lock: HtlcLock = {
      lockId: hashlock,
      hashlock,
      timelock: prepared.timelock,
      revealBeforeHeight: prepared.revealBeforeHeight,
      amount: 65_000n,
      tokenId: 1,
      senderIsLeft: selfIsLeft,
      createdHeight: 1,
      createdTimestamp: state.timestamp,
    };
    account.state.locks = PersistentAccountStateMap.fromEntries('locks', [[hashlock, lock]]);
    putTestAccountDelta(account, makeFundedDelta(1, selfIsLeft, 35_000n, 65_000n));
    expect(committedAvailableOutboundCapacity(res.newState, hub, 1)).toBe(35_000n);

    // After error/timeout resolve ACK: lock removed and hold released.
    account.state.locks = PersistentAccountStateMap.empty('locks');
    putTestAccountDelta(account, makeFundedDelta(1, selfIsLeft, 100_000n, 0n));
    terminatePayment(res.newState, hashlock);
    expect(committedAvailableOutboundCapacity(res.newState, hub, 1)).toBe(100_000n);

    // Proposal reject cleanup via failOriginatedPayment also releases un-ACKed reservation.
    const hashlockReject = hashHtlcSecret(secret('42'));
    const txReject: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target, tokenId: 1, amount: 60_000n, maxSenderDebit: 70_000n,
        route: [source, hub, target], deliveryMode: 'instant', startedAtMs: res.newState.timestamp,
      },
    };
    const bookIntentsReject = createBookIntentProgram();
    const afterRejectOrigin = await handleHtlcPayment(
      res.newState,
      txReject,
      env,
      [],
      true,
      makeInfraContext(source, signerId, 2, [makePreparedOrigin(txReject, hashlockReject, 65_000n, hub, res.newState.timestamp)]),
      bookIntentsReject.openSlot(),
    );
    applyBookIntentProgram(afterRejectOrigin.newState, bookIntentsReject);
    expect(committedAvailableOutboundCapacity(afterRejectOrigin.newState, hub, 1)).toBe(35_000n);
    const effects: any[] = [];
    expect(failOriginatedPayment(afterRejectOrigin.newState, effects, hashlockReject, 'rejected')).toBe(true);
    expect(committedAvailableOutboundCapacity(afterRejectOrigin.newState, hub, 1)).toBe(100_000n);
  });

  test('localAvailableOutboundCapacity deduplicates overlapping pendingFrame/mempool and paybook locks and defers transiently blocked proposals', async () => {
    const env = await createEmptyEnv();
    const { hub, target, signerId, state } = setupTwoHopState(100_000n);
    // Align entityId with its board hash so authority is ready without external registry state.
    const boardHash = await getEntityConfigBoardHash(env, state.config);
    state.entityId = boardHash;
    const account = getTestAccountForWrite(state, hub);
    const selfIsLeft = account.state.leftEntity.toLowerCase() === boardHash.toLowerCase();
    // Re-key left/right cleanly with entityId = boardHash if ordering flipped.
    const orderedLeft = boardHash.toLowerCase() < hub.toLowerCase() ? boardHash : hub;
    const orderedRight = orderedLeft === boardHash ? hub : boardHash;
    account.state.leftEntity = orderedLeft;
    account.state.rightEntity = orderedRight;
    const effectiveSelfIsLeft = orderedLeft.toLowerCase() === boardHash.toLowerCase();
    putTestAccountDelta(account, makeFundedDelta(1, effectiveSelfIsLeft, 100_000n));
    void selfIsLeft;

    const paybookHashlock = hashHtlcSecret(secret('51'));
    const paybookProgram = createBookIntentProgram();
    paybookProgram.openSlot().putPaybookEntry(state, paybookHashlock, {
      hashlock: paybookHashlock,
      tokenId: 1,
      amount: 20_000n,
      senderLockAmount: 25_000n,
      originated: true,
      outboundEntity: hub,
      createdTimestamp: state.timestamp,
    });
    applyBookIntentProgram(state, paybookProgram);
    const paybookLockTx: AccountTx = {
      type: 'htlc_lock',
      data: {
        lockId: paybookHashlock,
        hashlock: paybookHashlock,
        tokenId: 1,
        amount: 25_000n,
        timelock: BigInt(state.timestamp + 200_000),
        revealBeforeHeight: 200,
      },
    };
    const directPending: AccountTx = {
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 50_000n,
        route: [hub],
        description: 'inflight',
        fromEntityId: boardHash,
        toEntityId: hub,
        deliveryMode: 'direct',
      },
    };
    // Same object appears in both pendingFrame and mempool, plus paybook-covered htlc_lock.
    account.pendingFrame = {
      height: 1,
      timestamp: state.timestamp,
      jHeight: 0,
      accountTxs: [directPending, paybookLockTx],
      prevFrameHash: '',
      accountStateRoot: secret('b1'),
      stateHash: secret('b2'),
    };
    account.mempool = [directPending, paybookLockTx];

    // 100_000n - 25_000n (paybook, NOT doubled) - 50_000n (direct, NOT doubled) = 25_000n.
    expect(committedAvailableOutboundCapacity(state, hub, 1)).toBe(75_000n);
    expect(localAvailableOutboundCapacity(state, hub, 1)).toBe(25_000n);

    const txFits: EntityTx = {
      type: 'directPayment',
      data: { targetEntityId: hub, tokenId: 1, amount: 20_000n, route: [boardHash, hub], deliveryMode: 'direct' },
    };
    const txTransientlyBlocked: EntityTx = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target, tokenId: 1, amount: 15_000n, maxSenderDebit: 20_000n,
        route: [boardHash, hub, target], deliveryMode: 'instant',
      },
    };
    const txUnfundableEvenCommitted: EntityTx = {
      type: 'directPayment',
      data: { targetEntityId: hub, tokenId: 1, amount: 80_000n, route: [boardHash, hub], deliveryMode: 'direct' },
    };
    const selection = await selectProposableEntityTxs(env, state, [
      txFits,
      txTransientlyBlocked,
      txUnfundableEvenCommitted,
    ]);
    expect(selection.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
    // txFits selected (reserves 20_000n -> local 5_000n, committed 55_000n);
    // txTransientlyBlocked deferred (committed 55_000n >= 15_000n && local 5_000n < 15_000n);
    // txUnfundableEvenCommitted kept (committed 55_000n < 80_000n) so consensus rejects it instead of stalling.
    expect(selection.txs).toEqual([txFits, txUnfundableEvenCommitted]);
    void signerId;
  });

  test('selectProposableEntityTxs accounts for multi-hop routing fees with and without gossip profiles', async () => {
    const env = await createEmptyEnv();
    const { hub, target, domain, state } = setupTwoHopState(11n);
    const boardHash = await getEntityConfigBoardHash(env, state.config);
    state.entityId = boardHash;
    const account = getTestAccountForWrite(state, hub);
    const orderedLeft = boardHash.toLowerCase() < hub.toLowerCase() ? boardHash : hub;
    const orderedRight = orderedLeft === boardHash ? hub : boardHash;
    account.state.leftEntity = orderedLeft;
    account.state.rightEntity = orderedRight;
    const selfIsLeft = orderedLeft.toLowerCase() === boardHash.toLowerCase();
    putTestAccountDelta(account, makeFundedDelta(1, selfIsLeft, 11n));

    // Pending direct_payment of 1n leaves localAvail = 10n while committedAvail = 11n.
    account.mempool = [{
      type: 'direct_payment',
      data: {
        tokenId: 1, amount: 1n, route: [hub], description: 'pending fee-edge',
        fromEntityId: boardHash, toEntityId: hub, deliveryMode: 'direct',
      },
    }];

    // Case A: Without gossip profiles, authorized ceiling uses maxSenderDebit (11n) > localAvail (10n) -> deferred.
    const multiHopExactMax: EntityTx = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target, tokenId: 1, amount: 10n, maxSenderDebit: 11n,
        route: [boardHash, hub, target], deliveryMode: 'instant',
      },
    };
    const withoutProfiles = await selectProposableEntityTxs(env, state, [multiHopExactMax]);
    expect(withoutProfiles.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
    expect(withoutProfiles.txs).toEqual([]);

    // Wrapped entityCommand with two nested payments summing to 11n also defers atomically.
    const wrapped: EntityTx = {
      type: 'entityCommand',
      data: {
        commandId: secret('e1'),
        authorSignerId: state.config.validators[0]!,
        nonce: 1n,
        txs: [
          { type: 'directPayment', data: { targetEntityId: hub, tokenId: 1, amount: 4n, route: [boardHash, hub], deliveryMode: 'direct' } },
          { type: 'directPayment', data: { targetEntityId: hub, tokenId: 1, amount: 7n, route: [boardHash, hub], deliveryMode: 'direct' } },
        ],
      } as any,
    };
    const wrappedSelection = await selectProposableEntityTxs(env, state, [wrapped]);
    expect(wrappedSelection.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
    expect(wrappedSelection.txs).toEqual([]);

    // Case B: With live gossip profiles where quote.senderLockAmount === 10n (zero fee) and maxSenderDebit === 20n,
    // exact quoted fee governs deferral (10n <= localAvail 10n -> selected, NOT blocked by inflated maxSenderDebit).
    const makeProfile = (entityId: string, counterpartyId: string, baseFee: bigint): Profile => ({
      entityId,
      entityEncryptionPublicKey: state.entityEncryptionPublicKey,
      name: entityId.slice(-4),
      avatar: '',
      bio: '',
      website: '',
      lastUpdated: state.timestamp,
      runtimeId: state.config.validators[0]!,
      runtimeEncPubKey: state.entityEncryptionPublicKey,
      publicAccounts: [counterpartyId],
      wsUrl: null,
      relays: [],
      metadata: { isHub: entityId === hub, routingFeePPM: 0, baseFee },
      accounts: [{
        counterpartyId,
        domain,
        tokenCapacities: new Map([[1, { outCapacity: 100n, inCapacity: 100n }]]),
      }],
    } as unknown as Profile);
    const profiles = new Map<string, Profile>([
      [boardHash.toLowerCase(), makeProfile(boardHash, hub, 0n)],
      [hub.toLowerCase(), makeProfile(hub, target, 0n)],
      [target.toLowerCase(), makeProfile(target, hub, 0n)],
    ]);
    const envWithGossip = {
      ...env,
      gossip: {
        ...env.gossip,
        getProfile: (id: string) => profiles.get(id.toLowerCase()),
      },
    };
    const inflatedMaxZeroFee: EntityTx = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target, tokenId: 1, amount: 10n, maxSenderDebit: 20n,
        route: [boardHash, hub, target], deliveryMode: 'instant',
      },
    };
    const trailingOne: EntityTx = {
      type: 'directPayment',
      data: { targetEntityId: hub, tokenId: 1, amount: 1n, route: [boardHash, hub], deliveryMode: 'direct' },
    };
    const withZeroFeeProfile = await selectProposableEntityTxs(envWithGossip, state, [inflatedMaxZeroFee, trailingOne]);
    // Exact quote is 10n (not 20n): first fits localAvail 10n and reserves 10n, causing trailingOne to defer
    // (committedAvail = 1n >= 1n, localAvail = 0n < 1n) — proving quote succeeded rather than falling through.
    expect(withZeroFeeProfile.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
    expect(withZeroFeeProfile.txs).toEqual([inflatedMaxZeroFee]);

    // With baseFee = 1n -> quote.senderLockAmount === 11n > localAvail (10n) -> deferred.
    profiles.set(hub.toLowerCase(), makeProfile(hub, target, 1n));
    const withOneFeeProfile = await selectProposableEntityTxs(envWithGossip, state, [inflatedMaxZeroFee]);
    expect(withOneFeeProfile.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
    expect(withOneFeeProfile.txs).toEqual([]);

    // With baseFee = 5n -> quote.senderLockAmount === 15n > committedAvail (11n) -> kept so consensus rejects it.
    profiles.set(hub.toLowerCase(), makeProfile(hub, target, 5n));
    const unfundableQuote = await selectProposableEntityTxs(envWithGossip, state, [inflatedMaxZeroFee]);
    expect(unfundableQuote.reason).toBeUndefined();
    expect(unfundableQuote.txs).toEqual([inflatedMaxZeroFee]);
  });

  test.each([true, false])(
    'selectProposableEntityTxs preserves per-author nonce lane order across deferred wrapped htlcPayment (userIsLeft=%s)',
    async (userIsLeft) => {
      const net = await openNet(userIsLeft);
      const { env, hub, user } = net;
      const avail = committedAvailableOutboundCapacity(hub.replica.state, user.id, 1);
      expect(avail).toBeGreaterThan(1n);

      const htlcTx: EntityTx = {
        type: 'htlcPayment',
        data: {
          targetEntityId: user.id,
          tokenId: 1,
          amount: avail,
          maxSenderDebit: avail,
          route: [hub.id, user.id],
          deliveryMode: 'instant',
        },
      };
      const [cmd1] = prepareLocallyAuthoredEntityTxs(env, hub.replica.state, hub.signer, [htlcTx]);
      expect(cmd1?.type).toBe('entityCommand');
      if (!cmd1 || cmd1.type !== 'entityCommand') return;
      const afterCmd1 = advanceEntityCommandNonce(hub.replica.state, cmd1.data);
      const [cmd2] = prepareLocallyAuthoredEntityTxs(env, afterCmd1, hub.signer, [
        { type: 'chatMessage', data: { message: 'trailing-nonce', timestamp: START + 10 } },
      ]);
      expect(cmd2?.type).toBe('entityCommand');
      if (!cmd2 || cmd2.type !== 'entityCommand') return;

      // Empty local mempool: both nonce N and N+1 are selected in order.
      const openSelection = await selectProposableEntityTxs(env, hub.replica.state, [cmd1, cmd2]);
      expect(openSelection.reason).toBeUndefined();
      expect(openSelection.txs).toEqual([cmd1, cmd2]);

      // Queue 1n pending direct_payment: nonce N defers and nonce N+1 waits behind it.
      const existing = accountOf(hub, user);
      putAccount(hub, user, {
        ...existing,
        mempool: [{
          type: 'direct_payment',
          data: {
            tokenId: 1,
            amount: 1n,
            route: [user.id],
            description: 'local queue pressure',
            fromEntityId: hub.id,
            toEntityId: user.id,
            deliveryMode: 'direct',
          },
        }],
      });
      const deferredSelection = await selectProposableEntityTxs(env, hub.replica.state, [cmd1, cmd2]);
      expect(deferredSelection.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
      expect(deferredSelection.txs).toEqual([]);
    },
  );

  test('selectProposableEntityTxs does not defer 2/2 propose or vote(no), and defers threshold-crossing vote(yes)', async () => {
    const env = await createEmptyEnv('multisig-defer');
    const s1 = deriveSignerAddressSync(env.runtimeSeed!, '11').toLowerCase();
    const s2 = deriveSignerAddressSync(env.runtimeSeed!, '12').toLowerCase();
    registerSignerKey(env, s1, deriveSignerKeySync(env.runtimeSeed!, '11'));
    registerSignerKey(env, s2, deriveSignerKeySync(env.runtimeSeed!, '12'));

    const { hub, target, state } = setupTwoHopState(10n);
    state.config = {
      ...state.config,
      validators: [s1, s2],
      shares: { [s1]: 1n, [s2]: 1n },
      threshold: 2n,
    };
    const boardHash = await getEntityConfigBoardHash(env, state.config);
    state.entityId = boardHash;
    const account = getTestAccountForWrite(state, hub);
    const orderedLeft = boardHash.toLowerCase() < hub.toLowerCase() ? boardHash : hub;
    const orderedRight = orderedLeft === boardHash ? hub : boardHash;
    account.state.leftEntity = orderedLeft;
    account.state.rightEntity = orderedRight;
    const selfIsLeft = orderedLeft.toLowerCase() === boardHash.toLowerCase();
    putTestAccountDelta(account, makeFundedDelta(1, selfIsLeft, 10n));
    // Pending 1n leaves localAvail = 9n while committedAvail = 10n.
    account.mempool = [{
      type: 'direct_payment',
      data: {
        tokenId: 1, amount: 1n, route: [hub], description: 'pending',
        fromEntityId: boardHash, toEntityId: hub, deliveryMode: 'direct',
      },
    }];

    const htlcTx: EntityTx = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target, tokenId: 1, amount: 10n, maxSenderDebit: 10n,
        route: [boardHash, hub, target], deliveryMode: 'instant',
      },
    };
    const [proposedCmd] = prepareLocallyAuthoredEntityTxs(env, state, s1, [htlcTx]);
    expect(proposedCmd?.type).toBe('entityCommand');
    if (!proposedCmd) return;

    // 2/2 propose has proposerPower 1n < threshold 2n -> expands to 0 immediate debits -> NOT deferred.
    const proposeSelection = await selectProposableEntityTxs(env, state, [proposedCmd]);
    expect(proposeSelection.reason).toBeUndefined();
    expect(proposeSelection.txs).toEqual([proposedCmd]);

    const proposalId = secret('f1');
    state.proposals.set(proposalId, {
      id: proposalId,
      proposer: s1,
      boardHash,
      boardEpoch: 0,
      action: { type: 'entity_transaction', data: { txs: [htlcTx] } },
      actionHash: secret('f2'),
      votes: new Map([[s1, { choice: 'yes', comment: '' }]]),
      created: state.timestamp,
    });
    const voteNo: EntityTx = { type: 'vote', data: { proposalId, voter: s2, choice: 'no' } };
    const noSelection = await selectProposableEntityTxs(env, state, [voteNo]);
    expect(noSelection.reason).toBeUndefined();
    expect(noSelection.txs).toEqual([voteNo]);

    const voteYes: EntityTx = { type: 'vote', data: { proposalId, voter: s2, choice: 'yes' } };
    const yesSelection = await selectProposableEntityTxs(env, state, [voteYes]);
    expect(yesSelection.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
    expect(yesSelection.txs).toEqual([]);
  });

  test.each([
    { over: false, reversed: false },
    { over: false, reversed: true },
    { over: true, reversed: false },
    { over: true, reversed: true },
  ])(
    'selectProposableEntityTxs evaluates all mixed two-token atomic legs (over=%s, reversed=%s)',
    async ({ over, reversed }) => {
      const env = await createEmptyEnv();
      const { hub, state } = setupTwoHopState(10n);
      const boardHash = await getEntityConfigBoardHash(env, state.config);
      state.entityId = boardHash;
      const account = getTestAccountForWrite(state, hub);
      const orderedLeft = boardHash.toLowerCase() < hub.toLowerCase() ? boardHash : hub;
      const orderedRight = orderedLeft === boardHash ? hub : boardHash;
      account.state.leftEntity = orderedLeft;
      account.state.rightEntity = orderedRight;
      const selfIsLeft = orderedLeft.toLowerCase() === boardHash.toLowerCase();
      putTestAccountDelta(account, makeFundedDelta(1, selfIsLeft, 10n));
      putTestAccountDelta(account, makeFundedDelta(2, selfIsLeft, 10n));
      // Pending 1n on token 1 leaves token 1 localAvail = 9n (committed 10n); token 2 stays at 10n/10n.
      account.mempool = [{
        type: 'direct_payment',
        data: {
          tokenId: 1, amount: 1n, route: [hub], description: 'pending-t1',
          fromEntityId: boardHash, toEntityId: hub, deliveryMode: 'direct',
        },
      }];

      const locallyBlockedLeg: EntityTx = {
        type: 'directPayment',
        data: { targetEntityId: hub, tokenId: 1, amount: 10n, route: [boardHash, hub], deliveryMode: 'direct' },
      };
      const otherLeg: EntityTx = {
        type: 'directPayment',
        data: {
          targetEntityId: hub,
          tokenId: 2,
          amount: over ? 11n : 5n,
          route: [boardHash, hub],
          deliveryMode: 'direct',
        },
      };
      const wrapped: EntityTx = {
        type: 'entityCommand',
        data: {
          commandId: secret('e2'),
          authorSignerId: state.config.validators[0]!,
          nonce: 1n,
          txs: reversed ? [otherLeg, locallyBlockedLeg] : [locallyBlockedLeg, otherLeg],
        } as any,
      };
      const selection = await selectProposableEntityTxs(env, state, [wrapped]);
      if (over) {
        expect(selection.reason).toBeUndefined();
        expect(selection.txs).toEqual([wrapped]);
      } else {
        expect(selection.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
        expect(selection.txs).toEqual([]);
      }
    },
  );

  test('interleaved forward and directPayment order determines forward admission and validator replay', async () => {
    const { source, hub, target, signerId } = setupTwoHopState(100_000n);
    const hubJurisdiction = makeJurisdiction('interleaved-fwd', 31_337, '44', '55');
    const hubDomain = { chainId: hubJurisdiction.chainId, depositoryAddress: hubJurisdiction.depositoryAddress };
    const hubState = makeState(hub, signerId, hubJurisdiction, source);
    const outAccount = makeAccount(hub, target, hubJurisdiction);
    const hubIsLeft = outAccount.state.leftEntity.toLowerCase() === hub.toLowerCase();
    putTestAccountDelta(outAccount, makeFundedDelta(1, hubIsLeft, 100_000n));
    openWritableEntityAccounts(hubState).set(target, outAccount);
    const hubPrivateKey = hexlify(deriveSignerKeySync(hub, 'entity-encryption'));

    const fwd60 = await makeInboundLockInput({
      source, hub, target, hubState, domain: hubDomain,
      preimage: secret('61'), inboundAmount: 65_000n, forwardAmount: 60_000n, frameHeight: 1, frameHash: secret('d1'),
    });
    const fwd40 = await makeInboundLockInput({
      source, hub, target, hubState, domain: hubDomain,
      preimage: secret('62'), inboundAmount: 45_000n, forwardAmount: 40_000n, frameHeight: 2, frameHash: secret('d2'),
    });
    const fwd30 = await makeInboundLockInput({
      source, hub, target, hubState, domain: hubDomain,
      preimage: secret('63'), inboundAmount: 35_000n, forwardAmount: 30_000n, frameHeight: 3, frameHash: secret('d3'),
    });
    const direct50: EntityTx = {
      type: 'directPayment',
      data: { targetEntityId: target, tokenId: 1, amount: 50_000n, route: [hub, target], deliveryMode: 'direct' },
    };

    const runOrder = async (proposalTxs: EntityTx[]) => {
      const mat = await materializeHtlcPreparedInfraContext({
        state: hubState,
        proposalTxs,
        entityEncryptionPublicKey: hubState.entityEncryptionPublicKey,
        entityEncryptionPrivateKey: hubPrivateKey,
        isEntityOnline: () => true,
        profiles: [],
        parentFrameHash: hubState.prevFrameHash ?? '',
        height: hubState.height + 1,
        resolveRoute: async () => { throw new Error('unexpected route resolve'); },
      });
      await assertHtlcPreparedInfraContext({
        state: hubState,
        proposalTxs,
        context: makeInfraContext(hub, signerId, hubState.height + 1, [], mat.entries, [{ entityId: target, online: true }]),
        entityEncryptionPrivateKey: hubPrivateKey,
      });
      return new Map(mat.entries.map(entry => [entry.binding.hashlock, entry.outcome]));
    };

    const forwardFirst = await runOrder([fwd60.accountInput, direct50]);
    expect(forwardFirst.get(fwd60.hashlock)?.kind).toBe('forward');

    const directFirst = await runOrder([direct50, fwd60.accountInput]);
    expect(directFirst.get(fwd60.hashlock)).toEqual({ kind: 'reject', reason: 'insufficient_capacity' });

    const sandwiched = await runOrder([fwd40.accountInput, direct50, fwd30.accountInput]);
    expect(sandwiched.get(fwd40.hashlock)?.kind).toBe('forward');
    expect(sandwiched.get(fwd30.hashlock)).toEqual({ kind: 'reject', reason: 'insufficient_capacity' });

    // A retransmit restores only its own 60k, leaving exactly 40k for a new forward.
    const paybook = hubState.paybook.entries;
    paybook.set(fwd60.hashlock, {
      hashlock: fwd60.hashlock, tokenId: 1, outboundEntity: target,
      amount: 65_000n, pendingFee: 5_000n, createdTimestamp: hubState.timestamp,
    });
    const values = paybook.values.bind(paybook);
    let scans = 0;
    paybook.values = () => {
      scans++;
      return values();
    };
    const repeated = await runOrder([fwd60.accountInput, fwd40.accountInput, direct50, fwd30.accountInput]);
    expect(repeated.get(fwd60.hashlock)?.kind).toBe('forward');
    expect(repeated.get(fwd40.hashlock)?.kind).toBe('forward');
    expect(repeated.get(fwd30.hashlock)).toEqual({ kind: 'reject', reason: 'insufficient_capacity' });
    expect(scans).toBe(2); // One pass at proposal and one independent pass at validation.
  });

  test('cross_pull_lock in mempool does not reduce localAvailableOutboundCapacity while pendingFrame cross_pull_lock does', () => {
    const { hub, state, selfIsLeft } = setupTwoHopState(100_000n);
    const account = getTestAccountForWrite(state, hub);
    const crossPullTx = {
      type: 'cross_pull_lock',
      data: {
        pullId: 'pull-counterexample-b',
        tokenId: 1,
        amount: selfIsLeft ? -50_000n : 50_000n,
        fullHash: secret('74'),
        partialRoot: secret('75'),
        deadline: state.timestamp + 60_000,
        crossJurisdiction: { routeId: 'route-counterexample-b' },
        crossJurisdictionRoute: { routeId: 'route-counterexample-b' },
      },
    } as unknown as AccountTx;

    // Waiting un-proposed cross_pull_lock in mempool leaves fast-path room intact.
    account.mempool = [crossPullTx];
    delete account.pendingFrame;
    expect(localAvailableOutboundCapacity(state, hub, 1)).toBe(100_000n);

    // Once proposed in pendingFrame, the cross_pull_lock reserves outbound capacity locally.
    account.mempool = [];
    account.pendingFrame = {
      height: 1,
      timestamp: state.timestamp,
      jHeight: 0,
      accountTxs: [crossPullTx],
      prevFrameHash: '',
      accountStateRoot: secret('b3'),
      stateHash: secret('b4'),
    };
    expect(localAvailableOutboundCapacity(state, hub, 1)).toBe(50_000n);

    // Present in both pendingFrame and mempool counts exactly once.
    account.mempool = [crossPullTx];
    expect(localAvailableOutboundCapacity(state, hub, 1)).toBe(50_000n);
  });

  test.each([true, false])(
    'stalled pendingFrame stops deferring author payment at >= 5000ms threshold (userIsLeft=%s)',
    async (userIsLeft) => {
      const net = await openNet(userIsLeft);
      const { env, hub, user } = net;
      const avail = committedAvailableOutboundCapacity(hub.replica.state, user.id, 1);
      expect(avail).toBeGreaterThan(1n);

      const htlcTx: EntityTx = {
        type: 'htlcPayment',
        data: {
          targetEntityId: user.id,
          tokenId: 1,
          amount: avail,
          maxSenderDebit: avail,
          route: [hub.id, user.id],
          deliveryMode: 'instant',
        },
      };
      const [cmd1] = prepareLocallyAuthoredEntityTxs(env, hub.replica.state, hub.signer, [htlcTx]);
      expect(cmd1?.type).toBe('entityCommand');
      if (!cmd1 || cmd1.type !== 'entityCommand') return;
      const afterCmd1 = advanceEntityCommandNonce(hub.replica.state, cmd1.data);
      const [cmd2] = prepareLocallyAuthoredEntityTxs(env, afterCmd1, hub.signer, [
        { type: 'chatMessage', data: { message: 'after-stalled-pending', timestamp: START + 20 } },
      ]);
      expect(cmd2?.type).toBe('entityCommand');
      if (!cmd2 || cmd2.type !== 'entityCommand') return;

      const directPending: AccountTx = {
        type: 'direct_payment',
        data: {
          tokenId: 1,
          amount: 1n,
          route: [user.id],
          description: 'stalled pending frame',
          fromEntityId: hub.id,
          toEntityId: user.id,
          deliveryMode: 'direct',
        },
      };
      const existing = accountOf(hub, user);

      // At 4_999ms behind state.timestamp, deferral remains active.
      putAccount(hub, user, {
        ...existing,
        pendingFrame: {
          height: 1,
          timestamp: hub.replica.state.timestamp - 4_999,
          jHeight: 0,
          accountTxs: [directPending],
          prevFrameHash: '',
          accountStateRoot: secret('b5'),
          stateHash: secret('b6'),
        },
      });
      const stillDeferred = await selectProposableEntityTxs(env, hub.replica.state, [cmd1, cmd2]);
      expect(stillDeferred.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
      expect(stillDeferred.txs).toEqual([]);

      // At 5_000ms behind state.timestamp, liveness escape releases the author nonce lane.
      putAccount(hub, user, {
        ...existing,
        pendingFrame: {
          height: 1,
          timestamp: hub.replica.state.timestamp - 5_000,
          jHeight: 0,
          accountTxs: [directPending],
          prevFrameHash: '',
          accountStateRoot: secret('b5'),
          stateHash: secret('b6'),
        },
      });
      const escaped = await selectProposableEntityTxs(env, hub.replica.state, [cmd1, cmd2]);
      expect(escaped.reason).toBeUndefined();
      expect(escaped.txs).toEqual([cmd1, cmd2]);
    },
  );

  test.each(['prepareDispute', 'disputeStart'] as const)(
    'trailing %s command escapes local queue deferral for the same author nonce lane',
    async (disputeType) => {
      const net = await openNet(true);
      const { env, hub, user } = net;
      const avail = committedAvailableOutboundCapacity(hub.replica.state, user.id, 1);
      expect(avail).toBeGreaterThan(1n);

      const htlcTx: EntityTx = {
        type: 'htlcPayment',
        data: {
          targetEntityId: user.id,
          tokenId: 1,
          amount: avail,
          maxSenderDebit: avail,
          route: [hub.id, user.id],
          deliveryMode: 'instant',
        },
      };
      const [cmd1] = prepareLocallyAuthoredEntityTxs(env, hub.replica.state, hub.signer, [htlcTx]);
      expect(cmd1?.type).toBe('entityCommand');
      if (!cmd1 || cmd1.type !== 'entityCommand') return;
      const afterCmd1 = advanceEntityCommandNonce(hub.replica.state, cmd1.data);
      const disputeTx: EntityTx = disputeType === 'prepareDispute'
        ? { type: 'prepareDispute', data: { counterpartyEntityId: user.id } }
        : { type: 'disputeStart', data: { counterpartyEntityId: user.id } };
      const [cmd2] = prepareLocallyAuthoredEntityTxs(env, afterCmd1, hub.signer, [disputeTx]);
      expect(cmd2?.type).toBe('entityCommand');
      if (!cmd2 || cmd2.type !== 'entityCommand') return;

      const existing = accountOf(hub, user);
      putAccount(hub, user, {
        ...existing,
        mempool: [{
          type: 'direct_payment',
          data: {
            tokenId: 1,
            amount: 1n,
            route: [user.id],
            description: 'local queue pressure',
            fromEntityId: hub.id,
            toEntityId: user.id,
            deliveryMode: 'direct',
          },
        }],
      });

      const alone = await selectProposableEntityTxs(env, hub.replica.state, [cmd1]);
      expect(alone.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
      expect(alone.txs).toEqual([]);

      const withTrailingDispute = await selectProposableEntityTxs(env, hub.replica.state, [cmd1, cmd2]);
      expect(withTrailingDispute.reason).toBeUndefined();
      expect(withTrailingDispute.txs).toEqual([cmd1, cmd2]);
    },
  );

  test.each([false, true])(
    'over-ceiling unfundable multi-hop HTLC in mixed atomic command is not deferred (reversed=%s)',
    async (reversed) => {
      const env = await createEmptyEnv();
      const { hub, target, domain, state } = setupTwoHopState(11n);
      const boardHash = await getEntityConfigBoardHash(env, state.config);
      state.entityId = boardHash;
      const account = getTestAccountForWrite(state, hub);
      const orderedLeft = boardHash.toLowerCase() < hub.toLowerCase() ? boardHash : hub;
      const orderedRight = orderedLeft === boardHash ? hub : boardHash;
      account.state.leftEntity = orderedLeft;
      account.state.rightEntity = orderedRight;
      const selfIsLeft = orderedLeft.toLowerCase() === boardHash.toLowerCase();
      putTestAccountDelta(account, makeFundedDelta(1, selfIsLeft, 11n));
      // Pending 1n leaves localAvail = 10n while committedAvail = 11n.
      account.mempool = [{
        type: 'direct_payment',
        data: {
          tokenId: 1, amount: 1n, route: [hub], description: 'pending-over-ceiling',
          fromEntityId: boardHash, toEntityId: hub, deliveryMode: 'direct',
        },
      }];

      const authorSignerId = state.config.validators[0] ?? '';
      const makeProfile = (entityId: string, counterpartyId: string, baseFee: bigint): Profile => ({
        entityId,
        entityEncryptionPublicKey: state.entityEncryptionPublicKey,
        name: entityId.slice(-4),
        avatar: '',
        bio: '',
        website: '',
        lastUpdated: state.timestamp,
        runtimeId: authorSignerId,
        runtimeEncPubKey: state.entityEncryptionPublicKey,
        publicAccounts: [counterpartyId],
        wsUrl: null,
        relays: [],
        metadata: { isHub: entityId === hub, routingFeePPM: 0, baseFee },
        accounts: [{
          counterpartyId,
          domain,
          tokenCapacities: new Map([[1, { outCapacity: 100n, inCapacity: 100n }]]),
        }],
      } as unknown as Profile);
      const profiles = new Map<string, Profile>([
        [boardHash.toLowerCase(), makeProfile(boardHash, hub, 0n)],
        [hub.toLowerCase(), makeProfile(hub, target, 5n)],
        [target.toLowerCase(), makeProfile(target, hub, 0n)],
      ]);
      const envWithGossip = {
        ...env,
        gossip: {
          ...env.gossip,
          getProfile: (id: string) => profiles.get(id.toLowerCase()),
        },
      };

      // Live quote is 15n (amount 10n + baseFee 5n), exceeding maxSenderDebit = 11n.
      const htlcOverCeiling: EntityTx = {
        type: 'htlcPayment',
        data: {
          targetEntityId: target, tokenId: 1, amount: 10n, maxSenderDebit: 11n,
          route: [boardHash, hub, target], deliveryMode: 'instant',
        },
      };
      const directEleven: EntityTx = {
        type: 'directPayment',
        data: { targetEntityId: hub, tokenId: 1, amount: 11n, route: [boardHash, hub], deliveryMode: 'direct' },
      };
      const wrapped: EntityTx = {
        type: 'entityCommand',
        data: {
          commandId: secret('e3'),
          boardHash,
          boardEpoch: 0,
          authorSignerId,
          nonce: 1n,
          txs: reversed ? [directEleven, htlcOverCeiling] : [htlcOverCeiling, directEleven],
        } as unknown as Extract<EntityTx, { type: 'entityCommand' }>['data'],
      };
      const trailingCmd: EntityTx = {
        type: 'entityCommand',
        data: {
          commandId: secret('e4'),
          boardHash,
          boardEpoch: 0,
          authorSignerId,
          nonce: 2n,
          txs: [{ type: 'chatMessage', data: { message: 'lane-unwedged', timestamp: state.timestamp } }],
        } as unknown as Extract<EntityTx, { type: 'entityCommand' }>['data'],
      };

      const selection = await selectProposableEntityTxs(envWithGossip, state, [wrapped, trailingCmd]);
      expect(selection.reason).toBeUndefined();
      expect(selection.txs).toEqual([wrapped, trailingCmd]);
    },
  );

  test('idle Entity escapes pendingFrame deferral via proposer clock while committed state.timestamp stays frozen', async () => {
    const env = await createEmptyEnv('idle-proposer-clock-unit');
    const { hub, target, state } = setupTwoHopState(10n);
    const boardHash = await getEntityConfigBoardHash(env, state.config);
    state.entityId = boardHash;
    state.timestamp = 10_000;
    const account = getTestAccountForWrite(state, hub);
    const orderedLeft = boardHash.toLowerCase() < hub.toLowerCase() ? boardHash : hub;
    const orderedRight = orderedLeft === boardHash ? hub : boardHash;
    account.state.leftEntity = orderedLeft;
    account.state.rightEntity = orderedRight;
    const selfIsLeft = orderedLeft.toLowerCase() === boardHash.toLowerCase();
    putTestAccountDelta(account, makeFundedDelta(1, selfIsLeft, 10n));
    account.pendingFrame = {
      height: 1,
      timestamp: 10_000,
      jHeight: 0,
      accountTxs: [{
        type: 'direct_payment',
        data: {
          tokenId: 1,
          amount: 1n,
          route: [hub],
          description: 'idle pending frame',
          fromEntityId: boardHash,
          toEntityId: hub,
          deliveryMode: 'direct',
        },
      }],
      prevFrameHash: '',
      accountStateRoot: secret('c5'),
      stateHash: secret('c6'),
    };
    const htlcTx: EntityTx = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target,
        tokenId: 1,
        amount: 10n,
        maxSenderDebit: 10n,
        route: [boardHash, hub, target],
        deliveryMode: 'instant',
      },
    };

    env.state.timestamp = 14_999;
    const deferred = await selectProposableEntityTxs(env, state, [htlcTx]);
    expect(deferred.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
    expect(deferred.txs).toEqual([]);

    env.state.timestamp = 15_000;
    expect(state.timestamp).toBe(10_000);
    const escaped = await selectProposableEntityTxs(env, state, [htlcTx]);
    expect(escaped.reason).toBeUndefined();
    expect(escaped.txs).toEqual([htlcTx]);
  });

  test.each([true, false])(
    'idle Entity with frozen state.timestamp escapes pendingFrame deferral when env clock advances +20s (userIsLeft=%s)',
    async (userIsLeft) => {
      const net = await openNet(userIsLeft);
      const { env, hub, user } = net;
      const before = balance(hub, user);
      const capacity = committedAvailableOutboundCapacity(hub.replica.state, user.id, 1);
      expect(capacity).toBeGreaterThan(1n);

      const first = await pay(net, hub, user, 1n, START + 10);
      const ack = await deliver(net, first, START + 11);
      expect(accountOf(hub, user).pendingFrame?.timestamp).toBe(START + 10);
      const frozenTimestamp = hub.replica.state.timestamp;

      const next = await pay(net, hub, user, capacity, START + 20_010);
      expect(hub.replica.mempool.length).toBe(0);
      expect(frozenTimestamp).toBe(START + 10);

      const reply = await deliver(net, ack, START + 20_011);
      await settle(net, [...next, ...reply], START + 20_012);
      const paid = before - balance(hub, user);
      expect(paid).toBeGreaterThan(0n);
      expect(paid).toBeLessThanOrEqual(capacity);
      expect(balance(hub, user)).toBe(-balance(user, hub));
    },
  );

  test('position-sensitive trailing dispute escape handles 2/2 propose(disputeStart) without escaping earlier disputes', async () => {
    const env = await createEmptyEnv('multisig-trailing-dispute');
    const s1 = deriveSignerAddressSync(env.runtimeSeed ?? '', '21').toLowerCase();
    const s2 = deriveSignerAddressSync(env.runtimeSeed ?? '', '22').toLowerCase();
    registerSignerKey(env, s1, deriveSignerKeySync(env.runtimeSeed ?? '', '21'));
    registerSignerKey(env, s2, deriveSignerKeySync(env.runtimeSeed ?? '', '22'));

    const { hub, target, jurisdiction, state } = setupTwoHopState(10n);
    const peerB = entity('99');
    const peerBAccount = makeAccount(state.entityId, peerB, jurisdiction);
    const bIsLeft = peerBAccount.state.leftEntity.toLowerCase() === state.entityId.toLowerCase();
    putTestAccountDelta(peerBAccount, makeFundedDelta(1, bIsLeft, 10n));
    openWritableEntityAccounts(state).set(peerB, peerBAccount);

    state.config = {
      ...state.config,
      validators: [s1, s2],
      shares: { [s1]: 1n, [s2]: 1n },
      threshold: 2n,
    };
    const boardHash = await getEntityConfigBoardHash(env, state.config);
    state.entityId = boardHash;
    const account = getTestAccountForWrite(state, hub);
    const orderedLeft = boardHash.toLowerCase() < hub.toLowerCase() ? boardHash : hub;
    const orderedRight = orderedLeft === boardHash ? hub : boardHash;
    account.state.leftEntity = orderedLeft;
    account.state.rightEntity = orderedRight;
    const selfIsLeft = orderedLeft.toLowerCase() === boardHash.toLowerCase();
    putTestAccountDelta(account, makeFundedDelta(1, selfIsLeft, 10n));
    account.mempool = [{
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [hub],
        description: 'pending-dispute-escape',
        fromEntityId: boardHash,
        toEntityId: hub,
        deliveryMode: 'direct',
      },
    }];

    const htlcTx: EntityTx = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target,
        tokenId: 1,
        amount: 10n,
        maxSenderDebit: 10n,
        route: [boardHash, hub, target],
        deliveryMode: 'instant',
      },
    };
    const proposalId = secret('f3');
    state.proposals.set(proposalId, {
      id: proposalId,
      proposer: s1,
      boardHash,
      boardEpoch: 0,
      action: { type: 'entity_transaction', data: { txs: [htlcTx] } },
      actionHash: secret('f4'),
      votes: new Map([[s1, { choice: 'yes', comment: '' }]]),
      created: state.timestamp,
    });

    // 2/2 [vote('yes', paymentProposal) nonce 1, propose(disputeStart) nonce 2] does not defer nonce 1.
    const [voteYesCmd] = prepareLocallyAuthoredEntityTxs(env, state, s2, [
      { type: 'vote', data: { proposalId, voter: s2, choice: 'yes' } },
    ]);
    expect(voteYesCmd?.type).toBe('entityCommand');
    if (!voteYesCmd || voteYesCmd.type !== 'entityCommand') return;
    const afterVote = advanceEntityCommandNonce(state, voteYesCmd.data);
    const [proposeDisputeCmd] = prepareLocallyAuthoredEntityTxs(env, afterVote, s2, [
      { type: 'disputeStart', data: { counterpartyEntityId: hub } },
    ]);
    expect(proposeDisputeCmd?.type).toBe('entityCommand');
    if (!proposeDisputeCmd || proposeDisputeCmd.type !== 'entityCommand') return;

    const trailingEscape = await selectProposableEntityTxs(env, state, [voteYesCmd, proposeDisputeCmd]);
    expect(trailingEscape.reason).toBeUndefined();
    expect(trailingEscape.txs).toEqual([voteYesCmd, proposeDisputeCmd]);

    // Conversely, [prepareDispute(peerB) nonce 1, locallyBlockedPayment(peerA) nonce 2] keeps nonce 1 and still defers nonce 2.
    const [prepareDisputeCmd] = prepareLocallyAuthoredEntityTxs(env, state, s1, [
      { type: 'prepareDispute', data: { counterpartyEntityId: peerB } },
    ]);
    expect(prepareDisputeCmd?.type).toBe('entityCommand');
    if (!prepareDisputeCmd || prepareDisputeCmd.type !== 'entityCommand') return;
    const afterPrepare = advanceEntityCommandNonce(state, prepareDisputeCmd.data);
    const blockedPaymentCmd: EntityTx = {
      type: 'entityCommand',
      data: {
        commandId: secret('f5'),
        boardHash,
        boardEpoch: 0,
        authorSignerId: s1,
        nonce: (afterPrepare.entityCommandNonces?.bySigner.get(s1)?.nonce ?? 0n) + 1n,
        txs: [{
          type: 'directPayment',
          data: {
            targetEntityId: hub,
            tokenId: 1,
            amount: 10n,
            route: [boardHash, hub],
            deliveryMode: 'direct',
          },
        }],
      } as unknown as Extract<EntityTx, { type: 'entityCommand' }>['data'],
    };
    const leadingDispute = await selectProposableEntityTxs(env, state, [prepareDisputeCmd, blockedPaymentCmd]);
    expect(leadingDispute.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
    expect(leadingDispute.txs).toEqual([prepareDisputeCmd]);
  });

  test('2-hop and profile-less 3-hop maxSenderDebit < amount are classified unfundable in mixed atomic commands', async () => {
    const env = await createEmptyEnv('unfundable-max-sender-debit');
    const { hub, target, state } = setupTwoHopState(11n);
    const boardHash = await getEntityConfigBoardHash(env, state.config);
    state.entityId = boardHash;
    const account = getTestAccountForWrite(state, hub);
    const orderedLeft = boardHash.toLowerCase() < hub.toLowerCase() ? boardHash : hub;
    const orderedRight = orderedLeft === boardHash ? hub : boardHash;
    account.state.leftEntity = orderedLeft;
    account.state.rightEntity = orderedRight;
    const selfIsLeft = orderedLeft.toLowerCase() === boardHash.toLowerCase();
    putTestAccountDelta(account, makeFundedDelta(1, selfIsLeft, 11n));
    account.mempool = [{
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [hub],
        description: 'pending-debit-lt-amount',
        fromEntityId: boardHash,
        toEntityId: hub,
        deliveryMode: 'direct',
      },
    }];

    const authorSignerId = state.config.validators[0] ?? '';
    const locallyBlockedDirect: EntityTx = {
      type: 'directPayment',
      data: { targetEntityId: hub, tokenId: 1, amount: 11n, route: [boardHash, hub], deliveryMode: 'direct' },
    };
    const twoHopUnderfunded: EntityTx = {
      type: 'htlcPayment',
      data: {
        targetEntityId: hub,
        tokenId: 1,
        amount: 10n,
        maxSenderDebit: 9n,
        route: [boardHash, hub],
        deliveryMode: 'instant',
      },
    };
    const threeHopUnderfunded: EntityTx = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target,
        tokenId: 1,
        amount: 10n,
        maxSenderDebit: 9n,
        route: [boardHash, hub, target],
        deliveryMode: 'instant',
      },
    };

    const wrappedTwoHop: EntityTx = {
      type: 'entityCommand',
      data: {
        commandId: secret('e5'),
        boardHash,
        boardEpoch: 0,
        authorSignerId,
        nonce: 1n,
        txs: [locallyBlockedDirect, twoHopUnderfunded],
      } as unknown as Extract<EntityTx, { type: 'entityCommand' }>['data'],
    };
    const wrappedThreeHop: EntityTx = {
      type: 'entityCommand',
      data: {
        commandId: secret('e6'),
        boardHash,
        boardEpoch: 0,
        authorSignerId,
        nonce: 1n,
        txs: [locallyBlockedDirect, threeHopUnderfunded],
      } as unknown as Extract<EntityTx, { type: 'entityCommand' }>['data'],
    };

    const twoHopSelection = await selectProposableEntityTxs(env, state, [wrappedTwoHop]);
    expect(twoHopSelection.reason).toBeUndefined();
    expect(twoHopSelection.txs).toEqual([wrappedTwoHop]);

    const threeHopSelection = await selectProposableEntityTxs(env, state, [wrappedThreeHop]);
    expect(threeHopSelection.reason).toBeUndefined();
    expect(threeHopSelection.txs).toEqual([wrappedThreeHop]);
  });

  test('BookIntentProgram rollbackTo restores frame outbound debits and slots after unwound atomic command', async () => {
    const { source, hub, target, signerId, state } = setupTwoHopState(100_000n);
    const env = { quietRuntimeLogs: true } as any;
    const bookIntents = createBookIntentProgram();
    const cp = bookIntents.checkpoint();

    const leg1Direct: Extract<EntityTx, { type: 'directPayment' }> = {
      type: 'directPayment',
      data: {
        targetEntityId: hub,
        tokenId: 1,
        amount: 50_000n,
        route: [source, hub],
        deliveryMode: 'direct',
      },
    };
    const leg1Res = await handleDirectPaymentEntityTx(env, state, leg1Direct, [], true, bookIntents.openSlot());
    expect(leg1Res.accountTxs).toHaveLength(1);
    expect(committedAvailableOutboundCapacity(leg1Res.newState, hub, 1, {
      bookIntentSlot: bookIntents.openSlot(),
    })).toBe(50_000n);

    const leg2Htlc: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target,
        tokenId: 1,
        amount: 70_000n,
        maxSenderDebit: 70_000n,
        route: [source, hub, target],
        deliveryMode: 'instant',
        startedAtMs: leg1Res.newState.timestamp,
      },
    };
    const preparedLeg2 = makePreparedOrigin(
      leg2Htlc,
      hashHtlcSecret(secret('68')),
      70_000n,
      hub,
      leg1Res.newState.timestamp,
    );
    expect(() =>
      validatePreparedHtlcPayment(
        leg1Res.newState,
        leg2Htlc,
        makeInfraContext(source, signerId, 1, [preparedLeg2]),
        undefined,
        bookIntents.openSlot(),
      ),
    ).toThrow('HTLC_PAYMENT_OUTBOUND_CAPACITY_INSUFFICIENT');

    bookIntents.rollbackTo(cp);

    const retrySlot = bookIntents.openSlot();
    const retryDirect: Extract<EntityTx, { type: 'directPayment' }> = {
      type: 'directPayment',
      data: {
        targetEntityId: hub,
        tokenId: 1,
        amount: 60_000n,
        route: [source, hub],
        deliveryMode: 'direct',
      },
    };
    const retryRes = await handleDirectPaymentEntityTx(env, state, retryDirect, [], true, retrySlot);
    expect(retryRes.accountTxs).toHaveLength(1);
    expect(committedAvailableOutboundCapacity(retryRes.newState, hub, 1, {
      bookIntentSlot: retrySlot,
    })).toBe(40_000n);
    expect(bookIntents.slots()).toHaveLength(1);
  });

  test.each([true, false])(
    'late-ACK under 5000ms explicitly rejects stale signed command and commits fresh-nonce retry without renumbering (userIsLeft=%s)',
    async (userIsLeft) => {
      const net = await openNet(userIsLeft);
      const { env, hub, user } = net;
      for (const party of [hub, user]) {
        const partyState = party.replica.state;
        const accounts = new Map([...partyState.accounts].map(([id, account]) => [id, { ...account, publicPinned: true }]));
        const profile = buildLocalEntityProfile(env, {
          ...partyState,
          accounts,
          profile: { ...partyState.profile, name: 'route' },
        });
        const digest = computeProfileHash(profile);
        profile.metadata.profileHanko = await buildQuorumHanko(
          env,
          party.id,
          digest,
          [{ signerId: party.signer, signature: signAccountFrame(env, party.signer, digest) }],
          partyState.config,
        );
        env.gossip.announce(await signProfileRuntimeRoute(env, profile, party.signer));
      }
      const before = balance(hub, user);
      const capacity = committedAvailableOutboundCapacity(hub.replica.state, user.id, 1);
      expect(capacity).toBeGreaterThan(1n);

      const first = await pay(net, hub, user, 1n, START + 10);
      const ack = await deliver(net, first, START + 11);
      expect(accountOf(hub, user).pendingFrame?.timestamp).toBe(START + 10);

      // Keep clock + 1..3 strictly below 5000ms so resolveEntityProposalTimestamp keeps deferral active
      // until the late ACK clears pendingFrame.
      const clock = START + 10 + 4_996;
      const tick = await local(env, hub, [{ type: 'chatMessage', data: { message: 'tick', timestamp: clock } }], clock);
      const htlcTx = withDeterministicHtlcTestSecret({
        type: 'htlcPayment',
        data: {
          targetEntityId: user.id,
          route: [hub.id, user.id],
          tokenId: 1,
          amount: capacity,
          maxSenderDebit: capacity,
          deliveryMode: 'instant',
        },
      }, `0x${'6a'.repeat(32)}`);
      const next = await local(env, hub, [htlcTx], clock + 1);
      expect(hub.replica.mempool.length).toBe(1);

      const reply = await deliver(net, ack, clock + 2);
      await settle(net, [...tick, ...next, ...reply], clock + 3);
      expect(accountOf(hub, user).pendingFrame).toBeUndefined();
      expect(hub.replica.mempool.length).toBe(1);

      const nonceBeforeAfterAck = hub.replica.state.entityCommandNonces?.bySigner.get(hub.signer)?.nonce ?? 0n;
      env.scenarioMode = true;
      env.runtimeConfig = { ...env.runtimeConfig, storage: { enabled: false } };
      const replicaKey = `${hub.id}:${hub.signer}`;
      env.state.eReplicas.set(replicaKey, hub.replica);
      env.state.timestamp = clock + 7;
      for (const j of env.state.jReplicas.values()) {
        Object.assign(j, {
          blockNumber: 0n,
          stateRoot: null,
          mempool: [],
          blockDelayMs: 0,
          lastBlockTimestamp: 0,
          position: { x: 0, y: 0, z: 0 },
        });
      }

      const firstApply = await applyRuntimeInput(env, {
        runtimeTxs: [],
        entityInputs: [{
          entityId: hub.id,
          signerId: hub.signer,
          entityTxs: [{ type: 'chatMessage', data: { message: 'after-ack-1', timestamp: clock + 7 } }],
        }],
      });
      const updatedAfterFirst = env.state.eReplicas.get(replicaKey);
      if (!updatedAfterFirst) throw new Error('TEST_HUB_REPLICA_MISSING_AFTER_FIRST_APPLY');
      hub.replica = updatedAfterFirst;

      expect(firstApply.appliedRuntimeInput.failedEntityProposals?.length ?? 0).toBeGreaterThan(0);
      expect(hub.replica.mempool.length).toBe(0);
      expect(readEntityFrameEventMessages(hub.replica.state)).not.toContain('after-ack-1');
      expect(hub.replica.state.paybook.entries.size).toBe(0);
      expect(before - balance(hub, user)).toBe(1n);
      expect(hub.replica.state.entityCommandNonces?.bySigner.get(hub.signer)?.nonce ?? 0n).toBe(nonceBeforeAfterAck);

      env.state.timestamp = clock + 8;
      await applyRuntimeInput(env, {
        runtimeTxs: [],
        entityInputs: [{
          entityId: hub.id,
          signerId: hub.signer,
          entityTxs: [{ type: 'chatMessage', data: { message: 'after-ack-retry', timestamp: clock + 8 } }],
        }],
      });
      const updatedAfterRetry = env.state.eReplicas.get(replicaKey);
      if (!updatedAfterRetry) throw new Error('TEST_HUB_REPLICA_MISSING_AFTER_RETRY_APPLY');
      hub.replica = updatedAfterRetry;

      expect(hub.replica.state.entityCommandNonces?.bySigner.get(hub.signer)?.nonce ?? 0n).toBe(nonceBeforeAfterAck + 1n);
      expect(readEntityFrameEventMessages(hub.replica.state)).toContain('after-ack-retry');
      expect(hub.replica.mempool.length).toBe(0);
      expect(before - balance(hub, user)).toBe(1n);
      expect(balance(hub, user)).toBe(-balance(user, hub));
    },
  );

  test.each([false, true])(
    'multi-leg atomic directPayment rejects on insufficient capacity without partial staging or PaymentFailed (reversed=%s)',
    async (reversed) => {
      const net = await openNet(true);
      const { env, hub, user } = net;
      const existing = accountOf(hub, user);
      const selfIsLeft = existing.state.leftEntity.toLowerCase() === hub.id.toLowerCase();
      const pendingDirect: AccountTx = {
        type: 'direct_payment',
        data: {
          tokenId: 1,
          amount: 1n,
          route: [user.id],
          description: 'pending-t1',
          fromEntityId: hub.id,
          toEntityId: user.id,
          deliveryMode: 'direct',
        },
      };
      const funded = {
        ...existing,
        state: {
          ...existing.state,
          deltas: PersistentAccountStateMap.fromEntries('deltas', [
            [1, makeFundedDelta(1, selfIsLeft, 10n)],
            [2, makeFundedDelta(2, selfIsLeft, 10n)],
          ]),
        },
        mempool: [pendingDirect],
      };
      putAccount(hub, user, funded);

      const leg1: EntityTx = {
        type: 'directPayment',
        data: { targetEntityId: user.id, tokenId: 1, amount: 10n, route: [hub.id, user.id], deliveryMode: 'direct' },
      };
      const leg2: EntityTx = {
        type: 'directPayment',
        data: { targetEntityId: user.id, tokenId: 2, amount: 11n, route: [hub.id, user.id], deliveryMode: 'direct' },
      };
      const [wrapped] = prepareLocallyAuthoredEntityTxs(
        env,
        hub.replica.state,
        hub.signer,
        reversed ? [leg2, leg1] : [leg1, leg2],
      );
      expect(wrapped?.type).toBe('entityCommand');
      if (!wrapped || wrapped.type !== 'entityCommand') return;
      const proposed = wrapped.data.txs[0];
      expect(wrapped.data.txs).toHaveLength(1);
      expect(proposed?.type).toBe('propose');
      if (!proposed || proposed.type !== 'propose' || proposed.data.action.type !== 'entity_transaction') return;
      expect(proposed.data.action.data.txs).toHaveLength(2);

      // Proposer admits the wrapped command because leg2 is over committed capacity.
      const selection = await selectProposableEntityTxs(env, hub.replica.state, [wrapped]);
      expect(selection.reason).toBeUndefined();
      expect(selection.txs).toEqual([wrapped]);

      const nonceBefore = hub.replica.state.entityCommandNonces?.bySigner.get(hub.signer)?.nonce ?? 0n;
      const infra = {
        ...makeInfraContext(hub.id, hub.signer, hub.replica.state.height + 1, []),
        parentFrameHash: hub.replica.state.height === 0 ? 'genesis' : String(hub.replica.state.prevFrameHash || ''),
      };
      let caught: unknown;
      try {
        await applyEntityFrame(env, hub.replica.state, infra, [wrapped], START + 10, true);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MalformedEntityFrameInputError);
      const rejection = caught as MalformedEntityFrameInputError;
      expect(rejection.message).toContain('DIRECT_PAYMENT_OUTBOUND_CAPACITY_INSUFFICIENT');
      expect(rejection.frameTx).toBe(wrapped);

      // Original state is untouched: only the 1n pending tx remains, nonce did not advance.
      expect(accountOf(hub, user).mempool).toEqual([pendingDirect]);
      expect(accountOf(hub, user).state.deltas.get(1)?.offdelta).toBe(selfIsLeft ? 10n : 0n);
      expect(accountOf(hub, user).state.deltas.get(2)?.offdelta).toBe(selfIsLeft ? 10n : 0n);
      expect(hub.replica.state.entityCommandNonces?.bySigner.get(hub.signer)?.nonce ?? 0n).toBe(nonceBefore);

      // Fresh-nonce single-tx retry commits at the unadvanced nonce.
      const [retryCmd] = prepareLocallyAuthoredEntityTxs(env, hub.replica.state, hub.signer, [
        { type: 'directPayment', data: { targetEntityId: user.id, tokenId: 1, amount: 9n, route: [hub.id, user.id], deliveryMode: 'direct' } },
      ]);
      expect(retryCmd?.type).toBe('entityCommand');
      if (!retryCmd || retryCmd.type !== 'entityCommand') return;
      const retryResult = await applyEntityFrame(env, hub.replica.state, infra, [retryCmd], START + 11, true);
      expect(retryResult.newState.entityCommandNonces?.bySigner.get(hub.signer)?.nonce ?? 0n).toBe(nonceBefore + 1n);
      expect(
        retryResult.candidateEffects.some(
          effect => effect.kind === 'runtimeEvent' && effect.eventName === 'PaymentFailed',
        ),
      ).toBe(false);

      // Standalone single-tx directPayment(t2, 11n) still emits PaymentFailed without throwing.
      const [singleCmd] = prepareLocallyAuthoredEntityTxs(env, hub.replica.state, hub.signer, [leg2]);
      expect(singleCmd?.type).toBe('entityCommand');
      if (!singleCmd || singleCmd.type !== 'entityCommand') return;
      expect(singleCmd.data.txs).toHaveLength(1);
      const singleResult = await applyEntityFrame(env, hub.replica.state, infra, [singleCmd], START + 12, true);
      expect(singleResult.newState.entityCommandNonces?.bySigner.get(hub.signer)?.nonce ?? 0n).toBe(nonceBefore + 1n);
      expect(singleResult.candidateEffects).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'runtimeEvent',
            eventName: 'PaymentFailed',
            data: expect.objectContaining({
              entityId: hub.id,
              targetEntityId: user.id,
              tokenId: 2,
              amount: 11n,
              reason: 'insufficient_capacity',
            }),
          }),
        ]),
      );
    },
  );

  test('selectProposableEntityTxs expands 3/3 multisig vote(yes) prefix in order and defers only threshold-crossing vote', async () => {
    const env = await createEmptyEnv('multisig-3of3-prefix');
    const s1 = deriveSignerAddressSync(env.runtimeSeed ?? '', '31').toLowerCase();
    const s2 = deriveSignerAddressSync(env.runtimeSeed ?? '', '32').toLowerCase();
    const s3 = deriveSignerAddressSync(env.runtimeSeed ?? '', '33').toLowerCase();
    registerSignerKey(env, s1, deriveSignerKeySync(env.runtimeSeed ?? '', '31'));
    registerSignerKey(env, s2, deriveSignerKeySync(env.runtimeSeed ?? '', '32'));
    registerSignerKey(env, s3, deriveSignerKeySync(env.runtimeSeed ?? '', '33'));

    const { hub, state } = setupTwoHopState(10n);
    state.config = {
      ...state.config,
      validators: [s1, s2, s3],
      shares: { [s1]: 1n, [s2]: 1n, [s3]: 1n },
      threshold: 3n,
    };
    const boardHash = await getEntityConfigBoardHash(env, state.config);
    state.entityId = boardHash;
    const account = getTestAccountForWrite(state, hub);
    const orderedLeft = boardHash.toLowerCase() < hub.toLowerCase() ? boardHash : hub;
    const orderedRight = orderedLeft === boardHash ? hub : boardHash;
    account.state.leftEntity = orderedLeft;
    account.state.rightEntity = orderedRight;
    const selfIsLeft = orderedLeft.toLowerCase() === boardHash.toLowerCase();
    putTestAccountDelta(account, makeFundedDelta(1, selfIsLeft, 10n));
    // Pending 1n leaves localAvail = 9n while committedAvail = 10n.
    account.mempool = [{
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [hub],
        description: 'pending-3of3',
        fromEntityId: boardHash,
        toEntityId: hub,
        deliveryMode: 'direct',
      },
    }];

    const directTx: EntityTx = {
      type: 'directPayment',
      data: { targetEntityId: hub, tokenId: 1, amount: 10n, route: [boardHash, hub], deliveryMode: 'direct' },
    };
    const proposalId = secret('f6');
    state.proposals.set(proposalId, {
      id: proposalId,
      proposer: s1,
      boardHash,
      boardEpoch: 0,
      action: { type: 'entity_transaction', data: { txs: [directTx] } },
      actionHash: secret('f7'),
      votes: new Map([[s1, { choice: 'yes', comment: '' }]]),
      created: state.timestamp,
    });

    const voteS2: EntityTx = { type: 'vote', data: { proposalId, voter: s2, choice: 'yes' } };
    const voteS3: EntityTx = { type: 'vote', data: { proposalId, voter: s3, choice: 'yes' } };
    const selection = await selectProposableEntityTxs(env, state, [voteS2, voteS3]);
    expect(selection.txs).toEqual([voteS2]);
    expect(selection.reason).toBe('LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED');
  });
});
