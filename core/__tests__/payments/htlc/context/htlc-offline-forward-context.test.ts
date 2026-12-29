import { describe, expect, test } from 'bun:test';
import { getBytes, hexlify } from 'ethers';
import { x25519 } from '@noble/curves/ed25519.js';

import { deriveSignerKeySync } from '../../../../account/crypto';
import { applyCommittedHtlcLockFollowup } from '../../../../entity/tx/handlers/account/committed-htlc-followups';
import {
  assertHtlcPreparedInfraContext,
  materializeHtlcPreparedInfraContext,
} from '../../../../books/pay/materialize-context';
import { openWritableEntityAccounts, entity, makeAccount, makeJurisdiction, makeState, secret } from '../../../helpers/cross-j';
import { createOnionEnvelopes } from '../../../../protocol/htlc/codec/envelope';
import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import { maxInstantWindowMs } from '../../../../account/htlc-deadline';
import { ASYNC_PAYMENT_EXPIRY_MS } from '../../../../types/finance/payment';
import type { EntityTx } from '../../../../types/entity-tx';
import { LIMITS } from '../../../../config/constants';
import { MalformedEntityFrameInputError } from '../../../../entity/tx/processing/invariant-errors';
import {
  applyBookIntentProgram,
  createBookIntentProgram,
} from '../../../../entity/books/book-intents';

const x25519Public = (privateKey: string): string => hexlify(x25519.getPublicKey(getBytes(privateKey)));

describe('offline HTLC forwarding from committed Entity context', () => {
  test('refuses an Instant payment to a closed wallet in the same Entity frame and lets a 24 hour payment wait', async () => {
    const source = entity('11');
    const hub = entity('22');
    const target = entity('33');
    const jurisdiction = makeJurisdiction('offline-forward', 31_337, '44', '55');
    const signerId = entity('66');
    const state = makeState(hub, signerId, jurisdiction, source);
    openWritableEntityAccounts(state).set(
      target,
      makeAccount(hub, target, jurisdiction),
    );
    const hubPrivateKey = hexlify(deriveSignerKeySync(hub, 'entity-encryption'));
    const sourcePrivateKey = secret('71');
    const targetPrivateKey = secret('73');
    const publicKeys = new Map([
      [source, x25519Public(sourcePrivateKey)],
      [hub, state.entityEncryptionPublicKey],
      [target, x25519Public(targetPrivateKey)],
    ]);
    const preimage = secret('81');
    const hashlock = hashHtlcSecret(preimage);
    const domain = { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress };
    const amount = 10n;
    const forwardAmount = 9n;
    const revealBeforeHeight = 100;
    // One hub frame decides about a lock with this much time left; the validator repeats it from the committed facts.
    const decide = async (timeLeftMs: number, targetOnline: boolean | undefined) => {
      const timelock = BigInt(state.timestamp + timeLeftMs);
      const envelope = await createOnionEnvelopes(
        [source, hub, target],
        preimage,
        publicKeys,
        [domain, domain],
        new Map([[hub, forwardAmount]]),
        undefined,
        state.timestamp,
        { hashlock, tokenId: 1, senderLockAmount: amount, timelock, revealBeforeHeight, blockTimeMs: 1_000 },
        () => sourcePrivateKey,
      );
      const lock = {
        type: 'htlc_lock' as const,
        data: {
          lockId: hashlock,
          hashlock,
          tokenId: 1,
          amount,
          timelock,
          revealBeforeHeight,
          envelope,
        },
      };
      const frame = {
        height: 1,
        timestamp: state.timestamp,
        jHeight: 0,
        accountTxs: [lock],
        prevFrameHash: '',
        accountStateRoot: secret('91'),
        stateHash: secret('92'),
      };
      const accountInput = {
        type: 'accountInput',
        data: {
          kind: 'ack_frame',
          fromEntityId: source,
          toEntityId: hub,
          domain,
          disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
          proposal: { frame, frameHanko: secret('93') },
        },
      } satisfies EntityTx;
      const prepared = await materializeHtlcPreparedInfraContext({
        state,
        proposalTxs: [accountInput],
        entityEncryptionPublicKey: state.entityEncryptionPublicKey,
        entityEncryptionPrivateKey: hubPrivateKey,
        isEntityOnline: entityId => entityId === target ? targetOnline : true,
        profiles: [],
        assertRouteAuthority: async () => { throw new Error('Inbound preparation never checks an origin route'); },
        standingVotes: new Set(),
        resolveRoute: async () => { throw new Error('test route resolver must not run'); },
      });
      expect(prepared.entries).toHaveLength(1);
      const committedContext = {
        version: 1 as const,
        proposerReplicaId: `${hub}:${signerId}`,
        entityId: hub,
        proposerSignerId: signerId,
        parentFrameHash: state.prevFrameHash,
        height: state.height + 1,
        gossipProfiles: [],
        peerAssertions: targetOnline === undefined ? [] : [{ entityId: target, online: targetOnline }],
        htlc: prepared,
      };
      await expect(assertHtlcPreparedInfraContext({
        state,
        proposalTxs: [accountInput],
        context: committedContext,
        entityEncryptionPrivateKey: hubPrivateKey,
      })).resolves.toBeUndefined();
      return { lock, frame, accountInput, prepared, committedContext };
    };

    // A 24 hour payment waits for the closed wallet, but never for a peer without a known route.
    const longestInstantMs = maxInstantWindowMs(jurisdiction.chainId);
    expect((await decide(longestInstantMs, true)).prepared.entries[0]?.outcome.kind).toBe('forward');
    expect((await decide(longestInstantMs + 1, false)).prepared.entries[0]?.outcome.kind).toBe('forward');
    expect((await decide(ASYNC_PAYMENT_EXPIRY_MS, false)).prepared.entries[0]?.outcome.kind).toBe('forward');
    expect((await decide(ASYNC_PAYMENT_EXPIRY_MS, undefined)).prepared.entries[0]?.outcome)
      .toEqual({ kind: 'reject', reason: 'next_hop_offline' });

    const { lock, frame, accountInput, prepared, committedContext } = await decide(longestInstantMs, false);
    expect(prepared.entries[0]?.outcome).toEqual({ kind: 'reject', reason: 'next_hop_offline' });

    const accountTxs: Array<{ accountId: string; tx: unknown }> = [];
    const preparedEntry = prepared.entries[0];
    if (!preparedEntry) throw new Error('prepared HTLC entry missing');
    const sourceAccount = state.accounts.get(source);
    if (!sourceAccount) throw new Error('source Account missing');
    const bookIntents = createBookIntentProgram();
    await applyCommittedHtlcLockFollowup({
      env: {},
      state,
      newState: state,
      input: accountInput.data,
      account: sourceAccount,
      outputs: [],
      accountTxs,
      candidateEffects: [],
      bookIntentSlot: bookIntents.openSlot(),
      infraContext: committedContext,
      preparedHtlcEntriesByBinding: new Map([[`${frame.stateHash}:${hashlock}`, preparedEntry]]),
      consumedPreparedHtlcBindings: new Set(),
    } as never, lock, frame, source < hub, true);
    applyBookIntentProgram(state, bookIntents);
    expect(accountTxs).toEqual([{
      accountId: source,
      tx: {
        type: 'htlc_resolve',
        data: { lockId: hashlock, outcome: 'error', reason: 'next_hop_offline' },
      },
    }]);
  });

  test('a peer frame with two different locks for one hashlock rejects that accountInput', async () => {
    // Nothing before materialization rejects a duplicate hashlock inside one
    // Account frame (the duplicate-lockId check runs in Account apply). Two
    // different bindings used to throw a plain HTLC_PREPARED_BINDING_CONFLICT
    // and halt the proposer before Account validation could run.
    const source = entity('11');
    const hub = entity('22');
    const target = entity('33');
    const jurisdiction = makeJurisdiction('binding-conflict', 31_337, '44', '55');
    const state = makeState(hub, entity('66'), jurisdiction, source);
    openWritableEntityAccounts(state).set(target, makeAccount(hub, target, jurisdiction));
    const hubPrivateKey = hexlify(deriveSignerKeySync(hub, 'entity-encryption'));
    const sourcePrivateKey = secret('71');
    const publicKeys = new Map([
      [source, x25519Public(sourcePrivateKey)],
      [hub, state.entityEncryptionPublicKey],
      [target, x25519Public(secret('73'))],
    ]);
    const preimage = secret('81');
    const hashlock = hashHtlcSecret(preimage);
    const domain = { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress };
    const envelope = await createOnionEnvelopes(
      [source, hub, target], preimage, publicKeys, [domain, domain],
      new Map([[hub, 9n]]), undefined, state.timestamp,
      { hashlock, tokenId: 1, senderLockAmount: 10n, timelock: 100_000n, revealBeforeHeight: 100, blockTimeMs: 1_000 },
      () => sourcePrivateKey,
    );
    const lockOf = (amount: bigint) => ({
      type: 'htlc_lock' as const,
      data: { lockId: hashlock, hashlock, tokenId: 1, amount, timelock: 100_000n, revealBeforeHeight: 100, envelope },
    });
    const accountInput = {
      type: 'accountInput',
      data: {
        kind: 'ack_frame',
        fromEntityId: source,
        toEntityId: hub,
        domain,
        disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
        proposal: {
          frame: {
            height: 1, timestamp: state.timestamp, jHeight: 0,
            accountTxs: [lockOf(10n), lockOf(11n)],
            prevFrameHash: '', accountStateRoot: secret('91'), stateHash: secret('92'),
          },
          frameHanko: secret('93'),
        },
      },
    } satisfies EntityTx;
    const error = await materializeHtlcPreparedInfraContext({
      state,
      proposalTxs: [accountInput],
      entityEncryptionPublicKey: state.entityEncryptionPublicKey,
      entityEncryptionPrivateKey: hubPrivateKey,
      isEntityOnline: () => true,
      profiles: [],
      assertRouteAuthority: async () => { throw new Error('Inbound preparation never checks an origin route'); },
      standingVotes: new Set(),
      resolveRoute: async () => { throw new Error('test route resolver must not run'); },
    }).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(MalformedEntityFrameInputError);
    expect((error as MalformedEntityFrameInputError).disposition).toBe('reject');
    expect((error as MalformedEntityFrameInputError).rejection).toBe(
      `HTLC_PREPARED_BINDING_CONFLICT:${secret('92')}:${hashlock}`,
    );
    expect((error as MalformedEntityFrameInputError).frameTx).toBe(accountInput);
  });
});

test('fixpay-3 final recovery evidence must hash to the committed lock before it is persisted', async () => {
  const source = entity('11'); const target = entity('22');
  const jurisdiction = makeJurisdiction('verified-final', 31337, '44', '55');
  const state = makeState(target, entity('66'), jurisdiction, source);
  const privateKey = hexlify(deriveSignerKeySync(target, 'entity-encryption'));
  const sourceKey = secret('71');
  const hashlock = hashHtlcSecret(secret('81'));
  const domain = { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress };
  const envelope = await createOnionEnvelopes([source, target], secret('82'),
    new Map([[source, x25519Public(sourceKey)], [target, state.entityEncryptionPublicKey]]),
    [domain], new Map(), undefined, state.timestamp,
    { hashlock, tokenId: 1, senderLockAmount: 10n, timelock: 100_000n, revealBeforeHeight: 100, blockTimeMs: 1000 },
    () => sourceKey);
  const proposal = { type: 'accountInput', data: {
    kind: 'ack_frame', fromEntityId: source, toEntityId: target, domain,
    disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    proposal: { frame: { height: 1, timestamp: state.timestamp, jHeight: 0,
      prevFrameHash: '', accountStateRoot: secret('91'), stateHash: secret('92'), accountTxs: [{
        type: 'htlc_lock', data: { lockId: hashlock, hashlock, tokenId: 1, amount: 10n,
          timelock: 100_000n, revealBeforeHeight: 100, envelope },
      }] }, frameHanko: secret('93') },
  } } satisfies EntityTx;
  const prepared = await materializeHtlcPreparedInfraContext({ state, proposalTxs: [proposal],
    entityEncryptionPublicKey: state.entityEncryptionPublicKey, entityEncryptionPrivateKey: privateKey,
    isEntityOnline: () => true, profiles: [],
    assertRouteAuthority: async () => { throw new Error('Inbound preparation never checks an origin route'); },
    standingVotes: new Set(),
    resolveRoute: async () => { throw new Error('unused'); },
  });
  expect(prepared.entries[0]?.outcome).toEqual({ kind: 'reject', reason: 'ciphertext_invalid' });

  // Leader-supplied prepared HTLC mismatch must reject the proposal via
  // MalformedEntityFrameInputError instead of halting validating Runtimes.
  const mismatch = await assertHtlcPreparedInfraContext({
    state,
    proposalTxs: [proposal],
    entityEncryptionPrivateKey: privateKey,
    context: {
      version: 1,
      parentFrameHash: state.prevFrameHash,
      height: state.height + 1,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1, entries: [], originated: [] },
    },
  }).then(() => null, (caught: unknown) => caught);
  expect(mismatch).toBeInstanceOf(MalformedEntityFrameInputError);
  expect((mismatch as MalformedEntityFrameInputError).rejection).toContain('HTLC_PREPARED_INBOUND_REPLAY_MISMATCH');
});

// `staged` locks of the same Account frame are not in the next-hop mempool yet; they take its last slots.
test.each([0, 1])('htlc forwarding rejects with next_hop_busy before Paybook mutation when next-hop mempool is full, and at once when the next hop is in a dispute, staged=%i', async staged => {
  const source = entity('11');
  const hub = entity('22');
  const target = entity('33');
  const jurisdiction = makeJurisdiction('next-hop-busy', 31_337, '44', '55');
  const state = makeState(hub, entity('66'), jurisdiction, source);
  const targetAccount = makeAccount(hub, target, jurisdiction);
  targetAccount.mempool = Array.from(
    { length: LIMITS.ACCOUNT_MEMPOOL_SIZE - staged },
    (_, index) => ({ type: 'add_delta', data: { tokenId: index + 1 } }),
  );
  openWritableEntityAccounts(state).set(target, targetAccount);

  const hubPrivateKey = hexlify(deriveSignerKeySync(hub, 'entity-encryption'));
  const sourcePrivateKey = secret('71');
  const targetPrivateKey = secret('73');
  const publicKeys = new Map([
    [source, x25519Public(sourcePrivateKey)],
    [hub, state.entityEncryptionPublicKey],
    [target, x25519Public(targetPrivateKey)],
  ]);
  const preimage = secret('81');
  const hashlock = hashHtlcSecret(preimage);
  const domain = { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress };
  const envelope = await createOnionEnvelopes(
    [source, hub, target],
    preimage,
    publicKeys,
    [domain, domain],
    new Map([[hub, 9n]]),
    undefined,
    state.timestamp,
    { hashlock, tokenId: 1, senderLockAmount: 10n, timelock: 100_000n, revealBeforeHeight: 100, blockTimeMs: 1_000 },
    () => sourcePrivateKey,
  );
  const lock = {
    type: 'htlc_lock' as const,
    data: { lockId: hashlock, hashlock, tokenId: 1, amount: 10n, timelock: 100_000n, revealBeforeHeight: 100, envelope },
  };
  const frame = {
    height: 1, timestamp: state.timestamp, jHeight: 0, accountTxs: [lock],
    prevFrameHash: '', accountStateRoot: secret('91'), stateHash: secret('92'),
  };
  const accountInput = {
    type: 'accountInput',
    data: {
      kind: 'ack_frame', fromEntityId: source, toEntityId: hub, domain,
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      proposal: { frame, frameHanko: secret('93') },
    },
  } satisfies EntityTx;
  const materialize = () => materializeHtlcPreparedInfraContext({
    state,
    proposalTxs: [accountInput],
    entityEncryptionPublicKey: state.entityEncryptionPublicKey,
    entityEncryptionPrivateKey: hubPrivateKey,
    isEntityOnline: () => true,
    profiles: [],
    assertRouteAuthority: async () => { throw new Error('Inbound preparation never checks an origin route'); },
    standingVotes: new Set(),
    resolveRoute: async () => { throw new Error('test route resolver must not run'); },
  });
  // A dispute drops every new lock, so a forward would leave the payer waiting for the deadline.
  openWritableEntityAccounts(state).set(target, { ...targetAccount, status: 'disputed' });
  expect((await materialize()).entries.map(entry => entry.outcome)).toEqual([
    { kind: 'reject', reason: 'next_hop_account_missing' },
  ]);
  openWritableEntityAccounts(state).set(target, targetAccount);
  const prepared = await materialize();
  expect(prepared.entries).toHaveLength(1);
  expect(prepared.entries[0]?.outcome.kind).toBe('forward');

  const accountTxs: Array<{ accountId: string; tx: unknown }> = Array.from({ length: staged }, () => ({ accountId: target, tx: lock }));
  const bookIntents = createBookIntentProgram();
  await applyCommittedHtlcLockFollowup({
    env: {},
    state,
    newState: state,
    input: accountInput.data,
    account: state.accounts.get(source)!,
    outputs: [],
    accountTxs,
    candidateEffects: [],
    bookIntentSlot: bookIntents.openSlot(),
    infraContext: {
      version: 1,
      parentFrameHash: state.prevFrameHash,
      height: state.height + 1,
      gossipProfiles: [],
      peerAssertions: [{ entityId: target, online: true }],
      htlc: prepared,
    },
    preparedHtlcEntriesByBinding: new Map([[`${frame.stateHash}:${hashlock}`, prepared.entries[0]!]]),
    consumedPreparedHtlcBindings: new Set(),
  } as never, lock, frame, source < hub, true);
  applyBookIntentProgram(state, bookIntents);

  expect(accountTxs.slice(staged)).toEqual([{
    accountId: source,
    tx: {
      type: 'htlc_resolve',
      data: { lockId: hashlock, outcome: 'error', reason: 'next_hop_busy' },
    },
  }]);
  expect(state.paybook.entries.size).toBe(0);
});
