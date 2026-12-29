import { describe, expect, test } from 'bun:test';
import { applyCommittedHtlcLockFollowup, applyHtlcSecretFollowups, applyHtlcTimeoutFollowups, readLocksClosedByFrame, type HtlcFollowupContext } from '../../../entity/tx/handlers/account/committed-htlc-followups';
import { hashOpaqueHtlcCiphertext } from '../../../protocol/htlc/multi-recipient';
import { quoteHtlcPaymentRoute } from '../../../pathfinding/htlc-quote';
import { collectDerivedDeadlines } from '../../../entity/scheduler/derived-deadlines';
import { endInboundLeg, failOriginatedPayment, HTLC_SECRET_ACK_TIMEOUT_MS } from '../../../books/pay/lifecycle';
import { applyBookIntentProgram, createBookIntentProgram, type BookIntentProgram } from '../../../entity/books/book-intents';
import { applyCommittedAccountFrameFollowups } from '../../../entity/tx/handlers/account/committed-frame-followups';
import { failedProposalHtlcFollowup, failureNeedsUpstreamRoom } from '../../../entity/consensus/account/failed-proposal-followups';
import { installCommittedAccountFrameHead } from '../../../account/consensus/frame/committed-envelope';
import { processDueHooks } from '../../../entity/scheduler/due-hooks';
import { endWorkDroppedByFreeze } from '../../../entity/tx/processing/committed-outcomes';
import { createEmptyEnv } from '../../../runtime';
import { getPrevFrameHash } from '../../../entity/consensus/frame/lineage';
import type { AccountFrame, AccountInput, AccountTx } from '../../../types/account';
import type { EntityState, PaybookEntry } from '../../../entity/types';
import { handleHtlcResolve } from '../../../account/tx/handlers/htlc/resolve';
import { recordOwnLockEnd } from '../../../account/tx/apply-result';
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
  if (!result.ok || result.outcome !== 'htlc_error') throw new Error('RESOLVE_NOT_COMMITTED');
  const ends = { ownLocksEnded: [] as string[] };
  recordOwnLockEnd({ proofHeader: { fromEntity: hub, toEntity: peer } }, result, ends);
  return ends.ownLocksEnded.map(ended => ({ hashlock: ended, reason: result.reason ?? 'unknown' }));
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
        // A payment that is received and over needs no entry and no deadline, and the person still learns of it once.
        const entry = fixture.context.bookIntentSlot.getPaybookEntry(fixture.state, hashlock);
        expect(entry?.secretAckPending).toBe(kind === 'final' && !closed ? true : undefined);
        expect(Boolean(entry)).toBe(kind === 'final' && !closed);
        expect(fixture.context.candidateEffects.filter(effect => effect.kind === 'runtimeEvent' && effect.eventName === 'HtlcReceived'))
          .toHaveLength(kind === 'final' && closed ? 1 : 0);
      }
    }
  });

  test('a payment to ourselves whose last leg closes in one frame waits for its first leg without a deadline', () => {
    const state = paymentState([[hashlock, { hashlock, tokenId: 1, amount: 10n, originated: true, outboundEntity: id('9'), createdTimestamp: 1 }]]);
    const fixture = setup('final', { state });
    applyCommittedHtlcLockFollowup(fixture.context, fixture.tx, fixture.frame, fixture.proposerIsLeft, true, true);
    expect(fixture.accountTxs).toEqual([]);
    const entry = fixture.context.bookIntentSlot.getPaybookEntry(state, hashlock);
    expect(entry).toMatchObject({ originated: true, inboundSettled: true, inboundEntity: fixture.from, outboundEntity: id('9') });
    expect(entry?.secretAckPending).toBeUndefined();
  });

  test('a payment sent back to its payer keeps its entry until the leg back ends', () => {
    const fixture = setup('forward', { next: id('1') });
    applyCommittedHtlcLockFollowup(fixture.context, fixture.tx, fixture.frame, fixture.proposerIsLeft, true, true);
    applyHtlcSecretFollowups(fixture.context, [{ secret, hashlock }], []);
    expect(fixture.accountTxs).toHaveLength(1);
    expect(fixture.context.bookIntentSlot.getPaybookEntry(fixture.state, hashlock)).toMatchObject({ inboundSettled: true, secret });
  });

  const waitingIn = (place: 'mempool' | 'pendingFrame' | 'staged', fixture: ReturnType<typeof setup>, accountId: string, tx: AccountTx) => {
    const accounts = openWritableEntityAccounts(fixture.state);
    const account = accounts.get(accountId) ?? makeAccount(fixture.state.entityId, accountId, domain);
    if (place === 'mempool') account.mempool = [tx];
    if (place === 'pendingFrame') account.pendingFrame = { ...fixture.frame, accountTxs: [tx] };
    accounts.set(accountId, account);
    fixture.state.accounts = accounts;
    if (place === 'staged') {
      fixture.context.env.accountAuthorityEntityStage = {
        stagedAccountTxs: (id: string) => id === accountId ? [tx] : [],
      } as unknown as NonNullable<typeof fixture.context.env.accountAuthorityEntityStage>;
    }
  };
  const PLACES = ['mempool', 'pendingFrame', 'staged'] as const;
  const activeAlready = (accountId: string) => ({
    accountId, tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: 'hashlock_already_active' } },
  });

  // Our old end would close the new large lock and refund its payer, while the next hop still collects the forward.
  test('a payer cannot open a payment again while our end of the old one waits', () => {
    for (const kind of ['forward', 'final'] as const) for (const place of PLACES) for (const outcome of ['error', 'secret'] as const) {
      const fixture = setup(kind);
      waitingIn(place, fixture, fixture.from, { type: 'htlc_resolve', data: outcome === 'secret'
        ? { lockId: hashlock, outcome, secret } : { lockId: hashlock, outcome, reason: 'timeout' } });
      applyLock(fixture);
      expect(fixture.accountTxs).toEqual([activeAlready(fixture.from)]);
      expect(fixture.context.bookIntentSlot.getPaybookEntry(fixture.state, hashlock)).toBeUndefined();
      const later = setup(kind, { state: paymentState() });
      applyLock(later);
      expect(later.accountTxs).not.toEqual([activeAlready(later.from)]);
    }
  });

  // The payer closes a small payment with the secret while its forward still waits, and takes the hashlock for a large one.
  test('a payment stays in the Paybook while its forward still waits, so the hashlock stays taken', () => {
    for (const place of PLACES) {
      const first = setup('forward');
      applyLock(first);
      waitingIn(place, first, first.next, first.accountTxs[0]!.tx);
      const paid: AccountFrame = { ...first.frame, height: 3, accountTxs: [secretResolve(first.from).tx as AccountTx] };
      applyCommittedAccountFrameFollowups(first.state, first.from, paid, first.proposerIsLeft, [], first.context.env, [], first.context.bookIntentSlot);
      expect(first.context.bookIntentSlot.getPaybookEntry(first.state, hashlock)).toMatchObject({ inboundSettled: true, outboundEntity: first.next });
      const second = setup('forward', { next: id('b'), frameHash: id('d'), state: first.state, program: first.program });
      applyLock(second);
      expect(second.accountTxs).toEqual([activeAlready(second.from)]);
      const failure = { hashlock, reason: 'capacity' };
      const slot = first.context.bookIntentSlot;
      expect(failedProposalHtlcFollowup(first.state, first.next, failure, slot).kind).toBe('inbound_settled');
      expect(failedProposalHtlcFollowup(first.state, id('b'), failure, slot).kind).toBe('absent');
    }
  });

  test('a forward that fails takes back no payment of another next hop and none whose secret we hold', () => {
    const entry = { hashlock, tokenId: 1, amount: 10n, inboundEntity: id('1'), outboundEntity: id('3'), createdTimestamp: 1 };
    const state = paymentState([[hashlock, entry]]);
    state.accounts.set(id('1'), makeAccount(state.entityId, id('1'), domain));
    const failure = { hashlock, reason: 'capacity' };
    expect(failedProposalHtlcFollowup(state, id('3'), failure).kind).toBe('forwarded');
    expect(failedProposalHtlcFollowup(state, id('b'), failure).kind).toBe('absent');
    state.paybook.entries.set(hashlock, { ...entry, secret });
    expect(failedProposalHtlcFollowup(state, id('3'), failure).kind).toBe('secret_known');
  });

  // The next hop locks the same hashlock towards us and ends that lock while our forward to it still waits.
  test('the end of a lock that the next hop sent ends no forward of ours', () => {
    for (const inboundSettled of [false, true]) for (const outcome of ['secret', 'error'] as const) {
      const first = setup('forward');
      applyLock(first);
      const slot = first.context.bookIntentSlot;
      if (inboundSettled) endInboundLeg(first.state, hashlock, slot);
      const account = makeAccount(first.state.entityId, first.next, domain);
      const forward = first.accountTxs[0]!.tx;
      account.mempool = [forward];
      const ended: AccountFrame = { ...first.frame, height: 3, accountTxs: [outcome === 'secret'
        ? { type: 'htlc_resolve', data: { lockId: hashlock, outcome, secret } }
        : { type: 'htlc_resolve', data: { lockId: hashlock, outcome, reason: 'no_route' } }] };
      installCommittedAccountFrameHead(account, ended);
      expect(account.mempool).toEqual([forward]);
      const follow = (paid: readonly string[]): void => {
        applyCommittedAccountFrameFollowups(first.state, first.next, ended, false, [], first.context.env, [], slot, paid);
        if (outcome === 'secret') {
          applyHtlcSecretFollowups({ ...first.context, input: peerInput(first.next, ended) }, [{ secret, hashlock }], paid);
        }
      };
      follow([]);
      const entry = slot.getPaybookEntry(first.state, hashlock);
      expect(entry).toMatchObject({ outboundEntity: first.next });
      expect(entry?.outboundSettled).toBeUndefined();
      // The same secret on our own lock does end it.
      if (outcome === 'secret') {
        follow([hashlock]);
        const after = slot.getPaybookEntry(first.state, hashlock);
        if (inboundSettled) expect(after).toBeUndefined();
        else expect(after?.outboundSettled).toBe(true);
      }
    }
  });

  // The payer keeps its queue with us full, so our forward waits until the inbound lock has expired.
  test('a refund ends the inbound leg, and the forward that still waits needs no room at the payer', () => {
    const first = setup('forward');
    applyLock(first);
    const slot = first.context.bookIntentSlot;
    expect(failureNeedsUpstreamRoom(slot.getPaybookEntry(first.state, hashlock)!)).toBe(true);
    const refund: AccountFrame = { ...first.frame, height: 3, accountTxs: [
      { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: 'timeout' } },
    ] };
    const commit = (peer: string, own: readonly string[]) =>
      applyCommittedAccountFrameFollowups(first.state, peer, refund, true, [], first.context.env, [], slot, own);
    // Neither a lock of another peer nor our own lock is the inbound one.
    commit(id('b'), []);
    commit(first.from, [hashlock]);
    expect(slot.getPaybookEntry(first.state, hashlock)?.inboundSettled).toBeUndefined();
    commit(first.from, []);
    const entry = slot.getPaybookEntry(first.state, hashlock)!;
    expect(entry).toMatchObject({ inboundSettled: true, outboundEntity: first.next });
    expect(entry.pendingFee).toBeUndefined();
    expect(failureNeedsUpstreamRoom(entry)).toBe(false);
    // The late failure of the forward owes the payer nothing.
    expect(failedProposalHtlcFollowup(first.state, first.next, { hashlock, reason: 'timeout' }, slot).kind).toBe('inbound_settled');
  });

  test('a payment sent back to its payer ends one leg at a time and is received once', () => {
    const fixture = setup('forward', { next: id('1') });
    applyLock(fixture);
    const slot = fixture.context.bookIntentSlot;
    const paid: AccountFrame = { ...fixture.frame, height: 3, accountTxs: [
      { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret } },
    ] };
    const effects: HtlcFollowupContext['candidateEffects'] = [];
    const commit = (own: readonly string[]) =>
      applyCommittedAccountFrameFollowups(fixture.state, id('1'), paid, true, [], fixture.context.env, effects, slot, own);
    commit([]);
    const entry = slot.getPaybookEntry(fixture.state, hashlock);
    expect(entry).toMatchObject({ inboundSettled: true });
    expect(entry?.outboundSettled).toBeUndefined();
    commit([hashlock]);
    expect(slot.getPaybookEntry(fixture.state, hashlock)).toBeUndefined();
    expect(effects.filter(effect => effect.kind === 'runtimeEvent' && effect.eventName === 'HtlcReceived')).toHaveLength(1);
  });

  // Inline the forward of this Entity frame is in the queue, with workers it is only staged.
  test('a freeze after a rollback reports the same with and without workers', () => {
    // After a rollback only a row that the Account did not hold before this Entity frame has surely never left.
    for (const [rollbackCount, heldAs, ends] of [
      [0, 'mempool', true], [1, undefined, true], [1, 'mempool', false], [1, 'pendingFrame', false],
    ] as const) {
      const [inline, staged] = [true, false].map(queued => {
        const fixture = setup('forward');
        applyLock(fixture);
        const forward = fixture.accountTxs[0]!.tx;
        const account = makeAccount(fixture.state.entityId, fixture.next, domain);
        account.rollbackCount = rollbackCount;
        account.mempool = queued ? [forward] : [];
        const slot = fixture.context.bookIntentSlot;
        const beforeFrame = makeAccount(fixture.state.entityId, fixture.next, domain);
        if (heldAs === 'mempool') beforeFrame.mempool = [structuredClone(forward)];
        if (heldAs === 'pendingFrame') beforeFrame.pendingFrame = { ...fixture.frame, accountTxs: [structuredClone(forward)] };
        const dropped = endWorkDroppedByFreeze(
          fixture.state, fixture.next, account, { staged: queued ? [] : [forward], beforeFrame }, slot,
        );
        return { ends: dropped.accountTxs, entry: Boolean(slot.getPaybookEntry(fixture.state, hashlock)) };
      });
      expect(staged).toEqual(inline);
      expect(inline).toMatchObject({ entry: !ends });
      expect(inline!.ends).toHaveLength(ends ? 1 : 0);
    }
  });

  test('an Account that freezes ends only its own forwards', () => {
    const entry = { hashlock, tokenId: 1, amount: 10n, inboundEntity: id('1'), outboundEntity: id('3'), createdTimestamp: 1 };
    for (const [peer, marks, ends, stays] of [
      [id('3'), {}, 1, false],
      [id('3'), { inboundSettled: true as const, secret }, 0, false],
      [id('3'), { secret }, 0, true],
      [id('b'), {}, 0, true],
    ] as const) {
      const fixture = setup('forward', { state: paymentState([[hashlock, { ...entry, ...marks }]]) });
      const account = makeAccount(fixture.state.entityId, peer, domain);
      account.mempool = [fixture.tx];
      const slot = fixture.context.bookIntentSlot;
      expect(endWorkDroppedByFreeze(fixture.state, peer, account, { staged: [], beforeFrame: undefined }, slot).accountTxs).toHaveLength(ends);
      expect(Boolean(slot.getPaybookEntry(fixture.state, hashlock))).toBe(stays);
    }
  });

  test('a forwarded payment that its own frame closes is received, and only the next hop still ends', () => {
    for (const closed of [false, true]) {
      const fixture = setup('forward');
      applyCommittedHtlcLockFollowup(fixture.context, fixture.tx, fixture.frame, fixture.proposerIsLeft, true, closed);
      expect(fixture.accountTxs).toMatchObject([{ accountId: fixture.next, tx: { type: 'htlc_lock' } }]);
      // The same frame revealed the secret, so its followup runs next.
      applyHtlcSecretFollowups(fixture.context, [{ secret, hashlock }], []);
      expect(fixture.accountTxs.slice(1)).toEqual(closed ? [] : [secretResolve(fixture.from)]);
      expect(fixture.context.bookIntentSlot.getPaybookEntry(fixture.state, hashlock)).toMatchObject({ secret, outboundEntity: fixture.next });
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
    applyHtlcSecretFollowups({ ...first.context, input: peerInput(first.next, first.frame), bookIntentSlot: first.program.openSlot() }, [{ secret, hashlock }], [hashlock]);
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
    applyHtlcSecretFollowups({ ...context, bookIntentSlot: program.openSlot() }, [{ secret, hashlock }], [hashlock]);
    applyHtlcSecretFollowups({ ...context, bookIntentSlot: program.openSlot() }, [{ secret, hashlock }], [hashlock]);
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
    applyHtlcSecretFollowups({ ...context, bookIntentSlot: replay.openSlot() }, [{ secret, hashlock }], [hashlock]);
    applyBookIntentProgram(state, replay);
    expect(accountTxs).toHaveLength(1);
    expect(state.paybook.entries.get(hashlock)?.secretAckDeadlineAt).toBe(deadline);
  });

  // The payer took its lock back without an ACK, while our forward still waits for a silent hop.
  test('an ACK deadline without an inbound lock ends only the inbound leg', () => {
    for (const outboundSettled of [undefined, true] as const) {
      const state = paymentState([[hashlock, {
        hashlock, tokenId: 1, amount: 10n, inboundEntity: id('1'), outboundEntity: id('3'), createdTimestamp: 1, secret,
        secretAckPending: true, secretAckStartedAt: 1, secretAckDeadlineAt: 5, ...(outboundSettled ? { outboundSettled } : {}),
      }]]);
      state.timestamp = 10;
      const accounts = openWritableEntityAccounts(state);
      for (const peer of [id('1'), id('3')]) accounts.set(peer, makeAccount(state.entityId, peer, domain));
      state.accounts = accounts;
      const program = createBookIntentProgram();
      processDueHooks(createEmptyEnv('ack-deadline'), [{
        id: `htlc-secret-ack:${hashlock}`, triggerAt: 5, type: 'htlc_secret_ack_timeout', data: { hashlock, counterpartyEntityId: id('1') },
      }], { entityId: state.entityId, state } as never, { accountChanges: new Set(), bookIntentSlot: program.openSlot() } as never);
      applyBookIntentProgram(state, program);
      const entry = state.paybook.entries.get(hashlock);
      if (outboundSettled) expect(entry).toBeUndefined();
      else {
        expect(entry).toMatchObject({ inboundSettled: true, outboundEntity: id('3') });
        expect(entry?.secretAckPending).toBeUndefined();
      }
    }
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
      applyHtlcSecretFollowups({ ...first.context, input: peerInput(first.next, first.frame), accountTxs, candidateEffects, bookIntentSlot: secretProgram.openSlot() }, [{ secret, hashlock }], [hashlock]);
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
