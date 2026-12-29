import { describe, expect, test } from 'bun:test';
import { applyCommittedHtlcLockFollowup, applyHtlcSecretFollowups, applyHtlcTimeoutFollowups, readLocksClosedByFrame, type HtlcFollowupContext } from '../../../entity/tx/handlers/account/committed-htlc-followups';
import { hashOpaqueHtlcCiphertext } from '../../../protocol/htlc/multi-recipient';
import { quoteHtlcPaymentRoute } from '../../../pathfinding/htlc-quote';
import { collectDerivedDeadlines } from '../../../entity/scheduler/derived-deadlines';
import { failOriginatedPayment, HTLC_SECRET_ACK_TIMEOUT_MS } from '../../../books/pay/lifecycle';
import { applyBookIntentProgram, createBookIntentProgram, type BookIntentProgram } from '../../../entity/books/book-intents';
import { createEmptyEnv } from '../../../runtime';
import { getPrevFrameHash } from '../../../entity/consensus/frame/lineage';
import type { AccountFrame, AccountInput } from '../../../types/account';
import type { EntityState, PaybookEntry } from '../../../entity/types';
import { handleHtlcResolve } from '../../../account/tx/handlers/htlc/resolve';
import { isLocallySentHtlcFailure } from '../../../account/tx/apply-result';
import type { AccountFailedHtlcLock } from '../../../account/consensus/types';
import { isLeftEntity } from '../../../protocol/identity/entity-id';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { beginAccountCollectionOverlay } from '../../../account/state/account-overlay-map';
import { addr, makeAccount, makeJurisdiction, makeState, openWritableEntityAccounts } from '../../helpers/cross-j';

const id = (byte: string): string => `0x${byte.repeat(64)}`;
const domain = { chainId: 31337, depositoryAddress: `0x${'11'.repeat(20)}` };
const opaque = { version: 'xln:htlc-opaque:aes-gcm' as const, ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
const secret = id('7');
const hashlock = hashHtlcSecret(secret);
const paymentState = (entries: Array<[string, PaybookEntry]> = []): EntityState => {
  const state = makeState(id('2'), addr('22'), makeJurisdiction('Ethereum', 31337, '11', '12'));
  state.timestamp = 1;
  for (const [key, entry] of entries) state.paybook.entries.set(key, entry);
  return state;
};

const peerInput = (fromEntityId: string, frame: AccountFrame): AccountInput => ({
  kind: 'ack_frame', fromEntityId, toEntityId: id('2'), domain,
  disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
  proposal: { frame },
});

const setup = (kind: 'forward' | 'reject' | 'final', overrides: {
  from?: string; next?: string; frameHash?: string; state?: EntityState; program?: BookIntentProgram;
} = {}) => {
  const from = overrides.from ?? id('1');
  const to = id('2');
  const next = overrides.next ?? id('3');
  const frameHash = overrides.frameHash ?? id('6');
  const envelopeHash = hashOpaqueHtlcCiphertext(opaque);
  const lock = { hashlock, tokenId: 1, amount: 10n, timelock: 100_000n, revealBeforeHeight: 100 };
  const tx = { type: 'htlc_lock' as const, data: { ...lock, lockId: hashlock, envelope: opaque } };
  const frame: AccountFrame = { stateHash: frameHash, height: 2, timestamp: 1, jHeight: 0, prevFrameHash: id('4'), accountStateRoot: id('5'), accountTxs: [tx] };
  const binding = { fromEntityId: from, toEntityId: to, domain, accountFrameHash: frameHash, accountHeight: 2, envelopeHash, ...lock };
  const outcome = kind === 'forward'
    ? { kind: 'forward' as const, nextHopEntityId: next, forwardAmount: 9n, innerEnvelope: opaque }
    : kind === 'final' ? { kind: 'final' as const, secret }
      : { kind: 'reject' as const, reason: 'insufficient_capacity' as const };
  const preparedEntry = { binding, outcome };
  const state = overrides.state ?? paymentState();
  if (kind === 'forward' && !state.accounts.has(next)) {
    const accounts = openWritableEntityAccounts(state);
    accounts.set(next, makeAccount(to, next, domain));
    state.accounts = accounts;
  }
  const program = overrides.program ?? createBookIntentProgram();
  const accountTxs: HtlcFollowupContext['accountTxs'] = [];
  const proposerSignerId = state.config.validators[0]!;
  const context: HtlcFollowupContext = {
    env: createEmptyEnv('same-frame-htlc'), newState: state, input: peerInput(from, frame),
    accountTxs, candidateEffects: [], consumedPreparedHtlcBindings: new Set(),
    infraContext: {
      version: 1, entityId: to, proposerSignerId, proposerReplicaId: [to, proposerSignerId].join(':'),
      parentFrameHash: getPrevFrameHash(state), height: state.height + 1, gossipProfiles: [], peerAssertions: [],
      htlc: { version: 1, entries: [preparedEntry], originated: [] },
    },
    preparedHtlcEntriesByBinding: new Map([[frameHash + ':' + hashlock, preparedEntry]]),
    bookIntentSlot: program.openSlot(),
  };
  return { context, tx, frame, accountTxs, state, program, from, next, proposerIsLeft: from.toLowerCase() < to.toLowerCase() };
};

const applyLock = (fixture: ReturnType<typeof setup>, committedViaNewFrame = true) =>
  applyCommittedHtlcLockFollowup(fixture.context, fixture.tx, fixture.frame, fixture.proposerIsLeft, committedViaNewFrame);

/**
 * Commit the hub's queued collision rejection on the colliding peer's Account
 * through the real resolve handler, then report the committed failure exactly
 * as Account consensus does: only a lock the hub itself sent is a timeout.
 */
const commitHubRejection = async (hub: string, peer: string, rejection: unknown): Promise<AccountFailedHtlcLock[]> => {
  const hubIsLeft = isLeftEntity(hub, peer);
  const locks = PersistentAccountStateMap.fromEntries('locks', [[hashlock, {
    lockId: hashlock, hashlock, tokenId: 1, amount: 10n, timelock: 100_000n,
    revealBeforeHeight: 100, senderIsLeft: !hubIsLeft, createdHeight: 1, createdTimestamp: 1,
  }]]);
  const deltas = PersistentAccountStateMap.fromEntries('deltas', [[1, {
    tokenId: 1, collateral: 0n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n,
    leftHold: hubIsLeft ? 0n : 10n, rightHold: hubIsLeft ? 10n : 0n,
  }]]);
  const draft = { locks: beginAccountCollectionOverlay(locks), deltas: beginAccountCollectionOverlay(deltas) };
  const result = await handleHtlcResolve(draft as never, rejection as never, hubIsLeft, 1, 1);
  if (!result.ok || result.outcome !== 'htlc_error') throw new Error('HUB_REJECTION_DID_NOT_COMMIT');
  expect(result.senderIsLeft).toBe(!hubIsLeft);
  return isLocallySentHtlcFailure({ proofHeader: { fromEntity: hub, toEntity: peer } }, result)
    ? [{ hashlock: result.hashlock, reason: result.reason ?? 'unknown' }] : [];
};

const secretResolve = (accountId: string) => ({
  accountId, tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret } },
});

describe('same-frame incoming HTLC followup', () => {
  test('a payment that its own frame closes leaves no end in our queue', () => {
    for (const kind of ['reject', 'final'] as const) {
      for (const closed of [false, true]) {
        const fixture = setup(kind);
        const end = secretResolve(fixture.from).tx as AccountFrame['accountTxs'][number];
        // An end before the lock closed an older one with the same id: this lock stays open and needs its end.
        const accountTxs = closed ? [fixture.tx, end] : [end, fixture.tx];
        const at = accountTxs.indexOf(fixture.tx);
        applyCommittedHtlcLockFollowup(fixture.context, fixture.tx, fixture.frame, fixture.proposerIsLeft, true,
          readLocksClosedByFrame({ accountTxs })(at));
        expect(fixture.accountTxs).toHaveLength(closed ? 0 : 1);
      }
    }
  });

  test('Account accepts only the raw matching preimage', async () => {
    const locks = PersistentAccountStateMap.fromEntries('locks', [[hashlock, {
      lockId: hashlock, hashlock, tokenId: 1, amount: 10n, timelock: 100_000n,
      revealBeforeHeight: 100, senderIsLeft: true, createdHeight: 1, createdTimestamp: 1,
    }]]);
    const deltas = PersistentAccountStateMap.fromEntries('deltas', [[1, {
      tokenId: 1, collateral: 0n, ondelta: 0n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftHold: 10n, rightHold: 0n,
    }]]);
    const draft = () => ({ locks: beginAccountCollectionOverlay(locks), deltas: beginAccountCollectionOverlay(deltas) });
    const rejected = draft();
    const wrong = await handleHtlcResolve(rejected as never,
      { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret: id('8') } }, false, 1, 1);
    expect(wrong.ok).toBe(false);
    expect(rejected.locks.has(hashlock)).toBe(true);
    expect(rejected.deltas.get(1)?.leftHold).toBe(10n);
    const applied = draft();
    const valid = await handleHtlcResolve(applied as never,
      { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret } }, false, 1, 1);
    expect(valid.ok).toBe(true);
    expect(applied.locks.has(hashlock)).toBe(false);
    expect(applied.deltas.get(1)?.leftHold).toBe(0n);
    expect(applied.deltas.get(1)?.offdelta).toBe(-10n);
  });

  test('explicit route cannot quote an omitted token capacity', () => {
    const metadata = { routingFeePPM: 1, baseFee: 0n };
    const profiles = [
      {
        entityId: id('2'), entityEncryptionPublicKey: id('9'), metadata,
        accounts: [{ counterpartyId: id('3'), domain, tokenCapacities: { 1: { inCapacity: 100n, outCapacity: 100n } } }],
      },
      { entityId: id('3'), entityEncryptionPublicKey: id('8'), metadata, accounts: [] },
    ];
    const route = [id('1'), id('2'), id('3')];
    expect(quoteHtlcPaymentRoute(profiles, route, 1, 10n).hopForwardAmounts.get(id('2'))).toBe(10n);
    expect(() => quoteHtlcPaymentRoute(profiles, route, 7, 10n))
      .toThrow(`HTLC_PAYMENT_PROFILE_TOKEN_NOT_ADVERTISED:${id('2')}:${id('3')}:7`);
  });

  test('queues the outbound Account proposal without an onion-advance frame', async () => {
    const fixture = setup('forward');
    await applyLock(fixture);
    expect(fixture.accountTxs).toEqual([{
      accountId: fixture.next,
      tx: { type: 'htlc_lock', data: expect.objectContaining({ lockId: hashlock, hashlock, amount: 9n, envelope: opaque }) },
    }]);
    expect(fixture.state.paybook.entries.size).toBe(0);
    applyBookIntentProgram(fixture.state, fixture.program);
    expect(fixture.state.paybook.entries.size).toBe(1);
    expect(fixture.state.paybook.entries.get(hashlock)?.pendingFee).toBe(1n);
  });

  test('ACK replay commits the sender frame without consuming recipient onion context', async () => {
    const fixture = setup('forward');
    delete fixture.context.infraContext;
    await applyLock(fixture, false);
    applyBookIntentProgram(fixture.state, fixture.program);
    expect(fixture.accountTxs).toEqual([]);
    expect(fixture.state.paybook.entries.size).toBe(0);
    expect(fixture.context.consumedPreparedHtlcBindings.size).toBe(0);
  });

  test('same Entity frame rejects a second peer lock with an active hashlock without replacing its payment', async () => {
    const first = setup('forward');
    await applyLock(first);
    const original = first.context.bookIntentSlot.getPaybookEntry(first.state, hashlock);
    const collision = setup('forward', { from: id('a'), next: id('b'), frameHash: id('d'), state: first.state, program: first.program });
    await applyLock(collision);
    expect(collision.accountTxs).toEqual([{
      accountId: collision.from,
      tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: 'hashlock_already_active' } },
    }]);
    expect(collision.context.bookIntentSlot.getPaybookEntry(first.state, hashlock)).toBe(original);
    expect(original).toMatchObject({ inboundEntity: first.from, outboundEntity: first.next });
    first.accountTxs.length = 0;
    applyHtlcSecretFollowups({ ...first.context, input: peerInput(first.next, first.frame), bookIntentSlot: first.program.openSlot() }, [{ secret, hashlock }]);
    expect(first.accountTxs).toEqual([secretResolve(first.from)]);
    applyBookIntentProgram(first.state, first.program);
    expect(first.state.paybook.entries.size).toBe(1);
    expect(first.state.paybook.feesEarned).toBe(1n);
  });

  test('final self-cycle leg augments only its own originated payment', async () => {
    const state = paymentState([[hashlock, { hashlock, tokenId: 1, amount: 10n, originated: true, outboundEntity: id('9'), createdTimestamp: 1 }]]);
    const fixture = setup('final', { state });
    await applyLock(fixture);
    expect(fixture.accountTxs).toEqual([secretResolve(fixture.from)]);
    applyBookIntentProgram(state, fixture.program);
    expect(state.paybook.entries.get(hashlock)).toMatchObject({ originated: true, outboundEntity: id('9'), inboundEntity: fixture.from, amount: 10n });
  });

  test.each([{ tokenId: 1, amount: 1_000n }, { tokenId: 2, amount: 10n }])(
    'a payee sending $amount of token $tokenId back as 10 of token 1 proves no receipt of our payment',
    async sent => {
      const state = paymentState([[hashlock, { hashlock, ...sent, originated: true, outboundEntity: id('9'), createdTimestamp: 1 }]]);
      const fixture = setup('final', { state });
      await applyLock(fixture);
      expect(fixture.accountTxs).toEqual([{
        accountId: fixture.from,
        tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: 'hashlock_already_active' } },
      }]);
      applyBookIntentProgram(state, fixture.program);
      expect(state.paybook.entries.get(hashlock)?.inboundEntity).toBeUndefined();
    },
  );

  test('queues reject and refuses consuming one prepared binding twice', async () => {
    const fixture = setup('reject');
    await applyLock(fixture);
    expect(fixture.accountTxs).toEqual([{
      accountId: id('1'), tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: 'insufficient_capacity' } },
    }]);
    expect(() => applyLock(fixture)).toThrow('HTLC_PREPARED_CONTEXT_REUSED');
    expect(fixture.accountTxs).toHaveLength(1);
  });

  test('target queues the raw preimage in the same frame without an offer phase', async () => {
    const fixture = setup('final');
    await applyLock(fixture);
    expect(fixture.accountTxs).toEqual([secretResolve(fixture.from)]);
    applyBookIntentProgram(fixture.state, fixture.program);
    expect(fixture.state.paybook.entries.get(hashlock)).toMatchObject({ inboundEntity: fixture.from, amount: 10n, tokenId: 1 });
  });

  test('a second payer cannot replace an active secret wait', async () => {
    const first = setup('final');
    await applyLock(first);
    applyBookIntentProgram(first.state, first.program);
    const original = first.state.paybook.entries.get(hashlock);
    expect(original).toMatchObject({ inboundEntity: first.from, secret, secretAckPending: true });
    const second = setup('final', { from: id('a'), frameHash: id('b'), state: first.state });
    await applyLock(second);
    expect(second.accountTxs).toEqual([{
      accountId: second.from,
      tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: 'hashlock_already_active' } },
    }]);
    applyBookIntentProgram(second.state, second.program);
    expect(second.state.paybook.entries.get(hashlock)).toEqual(original);
  });

  test('committed downstream resolution queues upstream once across exact replay with a deterministic deadline', () => {
    const state = paymentState([[hashlock, { hashlock, tokenId: 1, amount: 10n, inboundEntity: id('1'), outboundEntity: id('3'), createdTimestamp: 1 }]]);
    state.timestamp = 10;
    // Only an active inbound Account can consume the secret-ACK deadline.
    state.accounts.set(id('1'), makeAccount(id('1'), state.entityId));
    const program = createBookIntentProgram();
    const accountTxs: HtlcFollowupContext['accountTxs'] = [];
    const peer = id('3');
    const context = {
      env: createEmptyEnv('committed-htlc-secret'), newState: state,
      input: peerInput(peer, makeAccount(peer, state.entityId, domain).currentFrame),
      accountTxs, candidateEffects: [], consumedPreparedHtlcBindings: new Set<string>(),
    };
    applyHtlcSecretFollowups({ ...context, bookIntentSlot: program.openSlot() }, [{ secret, hashlock }]);
    applyHtlcSecretFollowups({ ...context, bookIntentSlot: program.openSlot() }, [{ secret, hashlock }]);
    applyBookIntentProgram(state, program);
    const deadline = 10 + HTLC_SECRET_ACK_TIMEOUT_MS;
    expect(accountTxs).toEqual([secretResolve(id('1'))]);
    expect(state.paybook.entries.get(hashlock)).toMatchObject({ secret, secretAckPending: true, secretAckStartedAt: 10, secretAckDeadlineAt: deadline });
    expect(collectDerivedDeadlines(state, deadline - 1)).toEqual([]);
    expect(collectDerivedDeadlines(state, deadline)).toEqual([{
      id: `htlc-secret-ack:${hashlock}`, triggerAt: deadline, type: 'htlc_secret_ack_timeout', data: { hashlock, counterpartyEntityId: id('1') },
    }]);
    state.timestamp = 20;
    const replay = createBookIntentProgram();
    applyHtlcSecretFollowups({ ...context, bookIntentSlot: replay.openSlot() }, [{ secret, hashlock }]);
    applyBookIntentProgram(state, replay);
    expect(accountTxs).toHaveLength(1);
    expect(state.paybook.entries.get(hashlock)?.secretAckDeadlineAt).toBe(deadline);
  });

  test('originated lock rejection emits one terminal failure before removing its Paybook entry', () => {
    const state = paymentState([[hashlock, { hashlock, originated: true, outboundEntity: id('3'), createdTimestamp: 1 }]]);
    const candidateEffects: Parameters<typeof failOriginatedPayment>[1] = [];
    expect(failOriginatedPayment(state, candidateEffects, hashlock, 'insufficient_capacity')).toBe(true);
    expect(failOriginatedPayment(state, candidateEffects, hashlock, 'insufficient_capacity')).toBe(false);
    expect(candidateEffects).toEqual([{
      kind: 'runtimeEvent', eventName: 'HtlcFailed', data: { hashlock, lockId: hashlock, reason: 'insufficient_capacity', entityId: state.entityId },
    }]);
    expect(state.paybook.entries.has(hashlock)).toBe(false);
  });

  test('a released lock ends its payment once across replay and repeats only a known reason', () => {
    const release = (entry: PaybookEntry, reason: string) => {
      const state = paymentState([[hashlock, entry]]);
      const program = createBookIntentProgram();
      const context = { state, newState: state, input: { fromEntityId: id('3') }, accountTxs: [], candidateEffects: [] };
      applyHtlcTimeoutFollowups({ ...context, bookIntentSlot: program.openSlot() } as never, [{ hashlock, reason }]);
      applyHtlcTimeoutFollowups({ ...context, bookIntentSlot: program.openSlot() } as never, [{ hashlock, reason }]);
      applyBookIntentProgram(state, program);
      expect(state.paybook.entries.has(hashlock)).toBe(false);
      return [context.accountTxs, context.candidateEffects] as unknown[];
    };
    for (const [written, upstream, payer] of [
      ['next_hop_offline', 'next_hop_offline', 'next_hop_offline'],
      // The upstream lock lives longer and would refuse this word: "Lock not expired yet".
      ['timeout', 'downstream_error', 'timeout'],
      ['x'.repeat(100_000), 'downstream_error', 'downstream_error'],
    ] as const) {
      expect(release({ hashlock, inboundEntity: id('1'), outboundEntity: id('3'), createdTimestamp: 1 }, written)).toEqual([[{
        accountId: id('1'), tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: upstream } },
      }], []]);
      expect(release({ hashlock, originated: true, outboundEntity: id('3'), createdTimestamp: 1 }, written)).toEqual([[], [{
        kind: 'runtimeEvent', eventName: 'HtlcFailed', data: { hashlock, lockId: hashlock, reason: payer, entityId: id('2') },
      }]]);
    }
  });
  for (const [label, colliding] of [['third peer', id('a')], ['route inbound peer', id('1')]] as const) {
    test(`committed collision rejection from the ${label} never unwinds the existing route`, async () => {
      const first = setup('forward');
      await applyLock(first);
      applyBookIntentProgram(first.state, first.program);
      const route = first.state.paybook.entries.get(hashlock);
      expect(route).toMatchObject({ inboundEntity: first.from, outboundEntity: first.next });
      // The route's inbound peer can re-lock the hashlock only after its own
      // Account lock left (same lockId); any other peer can at once.
      const collision = setup('forward', { from: colliding, next: id('b'), frameHash: id('d'), state: first.state });
      await applyLock(collision);
      const [rejection] = collision.accountTxs;
      expect(rejection).toEqual({ accountId: colliding, tx: {
        type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: 'hashlock_already_active' },
      } });
      const timedOut = await commitHubRejection(first.state.entityId, colliding, rejection!.tx);
      expect(timedOut).toEqual([]);
      const program = createBookIntentProgram();
      const accountTxs: HtlcFollowupContext['accountTxs'] = [];
      const candidateEffects: HtlcFollowupContext['candidateEffects'] = [];
      const context = { state: first.state, newState: first.state, input: { fromEntityId: colliding }, accountTxs, candidateEffects };
      // Bound by counterparty too: even a reported hashlock from a non-outbound
      // Account must not touch the route.
      applyHtlcTimeoutFollowups({ ...context, bookIntentSlot: program.openSlot() } as never,
        [{ hashlock, reason: 'next_hop_offline' }]);
      applyBookIntentProgram(first.state, program);
      expect(accountTxs).toEqual([]);
      expect(candidateEffects).toEqual([]);
      expect(first.state.paybook.entries.get(hashlock)).toBe(route);
      // The colluding recipient's downstream reveal still pays the hub upstream.
      const secretProgram = createBookIntentProgram();
      applyHtlcSecretFollowups({ ...first.context, input: peerInput(first.next, first.frame), accountTxs, candidateEffects, bookIntentSlot: secretProgram.openSlot() }, [{ secret, hashlock }]);
      expect(accountTxs).toEqual([secretResolve(first.from)]);
    });
  }

  test('failure of an originated lock from a non-outbound Account keeps the payment live', () => {
    const state = paymentState([[hashlock, { hashlock, originated: true, outboundEntity: id('3'), createdTimestamp: 1 }]]);
    const program = createBookIntentProgram();
    const candidateEffects: unknown[] = [];
    const context = { state, newState: state, input: { fromEntityId: id('a') }, accountTxs: [], candidateEffects };
    applyHtlcTimeoutFollowups({ ...context, bookIntentSlot: program.openSlot() } as never,
      [{ hashlock, reason: 'next_hop_offline' }]);
    applyBookIntentProgram(state, program);
    expect(candidateEffects).toEqual([]);
    expect(state.paybook.entries.has(hashlock)).toBe(true);
  });
});


test('fixpay-3 final recipient persists recovery evidence before exposing secret to a withholding payer', async () => {
  const fixture = setup('final');
  fixture.state.accounts.set(fixture.from, makeAccount(fixture.state.entityId, fixture.from));
  await applyLock(fixture);
  applyBookIntentProgram(fixture.state, fixture.program);
  expect(fixture.state.paybook.entries.get(hashlock)).toMatchObject({
    secret, secretAckPending: true, secretAckStartedAt: 1,
    secretAckDeadlineAt: 1 + HTLC_SECRET_ACK_TIMEOUT_MS,
  });
  expect(collectDerivedDeadlines(fixture.state).some(d => d.type === 'htlc_secret_ack_timeout')).toBe(true);
});
