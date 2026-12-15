/**
 * A peer that returns from offline receives an Account frame signed earlier.
 * The frame is honest and byte-identical; only the receiver's clock moved.
 * Both Entities run their full signed consensus; nothing is delivered early.
 */
import { describe, expect, test } from 'bun:test';
import { hexlify } from 'ethers';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { lendingTermsKey } from '../../../books/lend/policy';
import { ensureLendingState, LENDING_TERM_MS } from '../../../books/lend/state';
import { HTLC, HTLC_ENFORCEMENT_RESERVE_MS } from '../../../config/constants';
import { prepareLocallyAuthoredEntityTxs } from '../../../entity/command';
import { applyEntityInput } from '../../../entity/consensus';
import { generateLazyEntityId } from '../../../entity/factory';
import { collectDerivedDeadlines } from '../../../entity/scheduler/derived-deadlines';
import { commitEntityFrameCandidateState } from '../../../entity/state-clone';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import type { EntityOutput, EntityReplica } from '../../../entity/types';
import { assertLendingCovenant, lendingCovenantHash } from '../../../protocol/dispute/lending-covenant';
import { createOnionEnvelopes } from '../../../protocol/htlc/codec/envelope';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { safeStringify } from '../../../protocol/serialization';
import { provisionTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';
import { createEmptyEnv } from '../../../runtime';
import type { RuntimeReplica } from '../../../runtime/types';
import type { AccountReplica, AccountTx } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import { installJurisdictions, makeAccount, makeJurisdiction, makeState, putTestAccountDelta } from '../../helpers/cross-j';

const START = 1_000_000;
const DAY = 24 * 60 * 60 * 1000;
const SECRET = `0x${'5e'.repeat(32)}`;
const HASHLOCK = hashHtlcSecret(SECRET);
const POSITION = 'lend-1111111111111111';
const HOP_MS = HTLC.MIN_TIMELOCK_DELTA_MS;

type Party = { id: string; signer: string; replica: EntityReplica; sent: string };
type Net = { env: RuntimeReplica; hub: Party; user: Party; payer: Party };
type Sent = { to: string; txs: EntityTx[] };

const jurisdiction = makeJurisdiction('LateFrame', 31_337, '91', '92');
const domain = { chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress! };

const createParty = (env: RuntimeReplica, slot: string): Party => {
  const seed = env.runtimeSeed;
  if (!seed) throw new Error('TEST_RUNTIME_SEED_REQUIRED');
  const signer = deriveSignerAddressSync(seed, slot).toLowerCase();
  registerSignerKey(env, signer, deriveSignerKeySync(seed, slot));
  const id = generateLazyEntityId([signer], 1n).toLowerCase();
  const state = makeState(id, signer, jurisdiction);
  state.timestamp = START;
  state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, id).publicKey;
  commitEntityFrameCandidateState(state);
  // Hydrate the live cache only; `announce` would also persist the profile.
  env.gossip.setProfiles?.([...env.gossip.getProfiles(), {
    entityId: id, entityEncryptionPublicKey: state.entityEncryptionPublicKey, name: `party-${slot}`, avatar: '', bio: '', website: '',
    lastUpdated: START, runtimeId: signer, runtimeEncPubKey: `0x${'12'.repeat(32)}`, publicAccounts: [], wsUrl: null, relays: [], metadata: { isHub: false, routingFeePPM: 1, baseFee: 0n }, accounts: [],
  }]);
  return { id, signer, sent: '', replica: { entityId: id, signerId: signer, state, mempool: [], isProposer: true } };
};

const accountOf = (owner: Party, peer: Party): AccountReplica => {
  const account = owner.replica.state.accounts.get(peer.id);
  if (!account) throw new Error('TEST_ACCOUNT_MISSING');
  return account;
};

const putAccount = (owner: Party, peer: Party, account: AccountReplica): void => {
  const accounts = owner.replica.state.accounts;
  if (!(accounts instanceof PersistentEntityAccountMap)) throw new Error('TEST_ACCOUNTS_NOT_COMMITTED');
  owner.replica.state.accounts = accounts.updated(peer.id, account);
};

/** One single-signer Entity step: proposal, own precommit, commit. */
const step = async (env: RuntimeReplica, party: Party, entityTxs: EntityTx[], timestamp: number): Promise<Sent[]> => {
  env.state.timestamp = timestamp;
  const outputs: EntityOutput[] = [];
  const queue: Parameters<typeof applyEntityInput>[2][] = [{ entityId: party.id, signerId: party.signer, entityTxs }];
  for (let input = queue.shift(); input; input = queue.shift()) {
    const result = await applyEntityInput(env, party.replica, input, timestamp);
    party.replica = result.workingReplica;
    outputs.push(...result.outputs);
    queue.push(...result.outputs.filter(output => output.signerId === party.signer && output.hashPrecommits));
  }
  const sent = outputs.flatMap(output => {
    const txs = (output.entityTxs ?? []).filter(tx => tx.type === 'accountInput');
    return output.entityId !== party.id && txs.length > 0 ? [{ to: output.entityId, txs }] : [];
  });
  party.sent += safeStringify(sent);
  return sent;
};

const local = (env: RuntimeReplica, party: Party, txs: EntityTx[], timestamp: number): Promise<Sent[]> =>
  step(env, party, prepareLocallyAuthoredEntityTxs(env, party.replica.state, party.signer, txs), timestamp);

const deliver = async (net: Net, sent: readonly Sent[], timestamp: number): Promise<Sent[]> => {
  const replies: Sent[] = [];
  for (const { to, txs } of sent) {
    const party = [net.hub, net.user, net.payer].find(candidate => candidate.id === to);
    if (!party) throw new Error(`TEST_RECIPIENT_UNKNOWN:${to}`);
    replies.push(...await step(net.env, party, txs, timestamp));
  }
  return replies;
};

/** Exchange every reply until all sides are silent. */
const settle = async (net: Net, sent: readonly Sent[], timestamp: number): Promise<void> => {
  let wave = [...sent];
  for (let round = 0; wave.length > 0; round += 1) {
    if (round > 16) throw new Error('TEST_EXCHANGE_DID_NOT_SETTLE');
    wave = await deliver(net, wave, timestamp);
  }
};

const openNet = async (userIsLeft: boolean): Promise<Net> => {
  const env = createEmptyEnv(`late-frame-${userIsLeft}`);
  env.state.timestamp = START;
  installJurisdictions(env, jurisdiction);
  env.infrastructure ??= {};
  env.infrastructure.observeOnlineEntityIds = ids => new Set(ids);
  const [left, right] = ['1', '2'].map(slot => createParty(env, slot)).sort((a, b) => a.id < b.id ? -1 : 1);
  if (!left || !right) throw new Error('TEST_PARTIES_MISSING');
  const net: Net = { env, hub: userIsLeft ? right : left, user: userIsLeft ? left : right, payer: createParty(env, '3') };
  const { hub, user, payer } = net;
  hub.replica.state.profile.isHub = true;
  const terms = {
    ...domain, tokenId: 1, termId: 'demand' as const,
    savingsInterestBps: 500, loanInterestBps: 0, loanLateMs: 0, expiresAt: START + LENDING_TERM_MS.demand,
  };
  ensureLendingState(hub.replica.state).terms = new Map([[lendingTermsKey(terms), terms]]);
  for (const [owner, peer] of [[hub, user], [user, hub], [hub, payer], [payer, hub]] as const) {
    const account = makeAccount(owner.id, peer.id, jurisdiction);
    putTestAccountDelta(account, { ...account.state.deltas.get(1)!, collateral: 40_000n, ondelta: 20_000n });
    putAccount(owner, peer, account);
  }
  // Height 1 is certified on both Accounts: a failed first frame is a different path.
  await settle(net, await pay(net, hub, user, 1n, START), START);
  await settle(net, await pay(net, payer, hub, 1n, START), START);
  expect(heights(net)).toEqual([1, 1]);
  return net;
};

const pay = ({ env }: Net, from: Party, to: Party, amount: bigint, timestamp: number): Promise<Sent[]> =>
  local(env, from, [{ type: 'directPayment', data: {
    targetEntityId: to.id, tokenId: 1, amount, route: [from.id, to.id], deliveryMode: 'direct',
  } }], timestamp);

const heights = ({ hub, user }: Net): [number, number] =>
  [accountOf(hub, user).currentHeight, accountOf(user, hub).currentHeight];

/** Token 1 balance of `owner` towards `peer`, as `owner`'s own replica sees it. */
const balance = (owner: Party, peer: Party): bigint => {
  const account = accountOf(owner, peer);
  const { offdelta } = account.state.deltas.get(1)!;
  return owner.id === account.state.leftEntity ? offdelta : -offdelta;
};

/** Queue exact Account work, then let an ordinary Entity frame propose it. */
const propose = (net: Net, from: Party, to: Party, txs: AccountTx[], timestamp: number): Promise<Sent[]> => {
  putAccount(from, to, { ...accountOf(from, to), mempool: txs });
  return local(net.env, from, [{ type: 'chatMessage', data: { message: 'wake', timestamp } }], timestamp);
};

const lockTx = async (route: Party[], timelock: number, amount: bigint, forward?: bigint): Promise<AccountTx> => {
  const data = { lockId: HASHLOCK, hashlock: HASHLOCK, tokenId: 1, amount, timelock: BigInt(timelock), revealBeforeHeight: 1_000 };
  const envelope = await createOnionEnvelopes(
    route.map(party => party.id), SECRET,
    new Map(route.map(party => [party.id, party.replica.state.entityEncryptionPublicKey])),
    route.slice(1).map(() => domain), new Map<string, bigint>(forward === undefined ? [] : [[route[1]!.id, forward]]), undefined, START,
    { hashlock: HASHLOCK, tokenId: 1, senderLockAmount: amount, timelock: data.timelock, revealBeforeHeight: 1_000, blockTimeMs: 1_000 },
    hop => hexlify(deriveSignerKeySync(route[0]!.id, `onion-${hop}`)),
  );
  return { type: 'htlc_lock', data: { ...data, envelope } };
};

const resend = ({ env, hub, user }: Net, timestamp: number): Promise<Sent[]> => step(env, hub, [{
  type: 'proposeAccountsNow', data: { version: 1, proposerSignerId: hub.signer, counterparties: [user.id] },
}], timestamp);

const hubPolicy = ({ env, hub }: Net, feeBps: bigint, timestamp: number): Promise<Sent[]> =>
  local(env, hub, [{ type: 'setHubConfig', data: { rebalanceLiquidityFeeBps: feeBps } }], timestamp);

const expectActive = ({ hub, user }: Net): void => {
  expect([accountOf(hub, user).status, accountOf(user, hub).status]).toEqual(['active', 'active']);
  for (const party of [hub, user]) expect(party.replica.state.jBatchState?.batch.disputeStarts ?? []).toEqual([]);
};

/** The Account is free again: one more payment commits on both sides in each direction. */
const expectBothDirectionsPay = async (net: Net, timestamp: number): Promise<void> => {
  const { hub, user } = net;
  const before = balance(user, hub);
  await settle(net, await pay(net, user, hub, 5n, timestamp), timestamp);
  await settle(net, await pay(net, hub, user, 7n, timestamp + 1), timestamp + 1);
  expect([balance(user, hub), balance(hub, user)]).toEqual([before + 2n, -before - 2n]);
  for (const account of [accountOf(hub, user), accountOf(user, hub)]) {
    expect([account.pendingFrame, account.mempool.length]).toEqual([undefined, 0]);
  }
  expectActive(net);
};

const expectLockReleased = ({ hub, user, payer }: Net): void => {
  for (const [owner, peer] of [[hub, user], [user, hub], [hub, payer], [payer, hub]] as const) {
    const { locks, deltas } = accountOf(owner, peer).state;
    expect([locks.size, deltas.get(1)!.leftHold ?? 0n, deltas.get(1)!.rightHold ?? 0n]).toEqual([0, 0n, 0n]);
  }
};

const expectSecretKept = ({ user }: Net): void => {
  expect(user.sent).not.toContain(SECRET.slice(2));
  expect(user.replica.state.paybook.entries.size).toBe(0);
};

describe.each([
  { side: 'RIGHT', userIsLeft: false }, { side: 'LEFT', userIsLeft: true },
])('htlc_lock delivered late to a $side user', ({ userIsLeft }) => {
  const TIMELOCK = START + 70_000;

  // 45 s: inside the enforcement reserve. 71 s and a day: past the timelock itself.
  test.each([{ delay: 45_000 }, { delay: 71_000 }, { delay: DAY }])('after $delay ms the user ACKs it, cancels unrevealed and the Account keeps paying', async ({ delay }) => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const sent = await propose(net, hub, user, [await lockTx([hub, user], TIMELOCK, 100n)], START);
    const before = balance(user, hub);
    await settle(net, sent, START + delay);
    expect(heights(net)[0]).toBe(heights(net)[1]);
    expect([balance(user, hub), balance(hub, user)]).toEqual([before, -before]);
    expectLockReleased(net);
    expectSecretKept(net);
    await expectBothDirectionsPay(net, START + delay + 1);
  });

  test('a payment signed while the late lock waited still commits', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const lock = await propose(net, hub, user, [await lockTx([hub, user], TIMELOCK, 100n)], START);
    const before = balance(user, hub);
    const payment = await pay(net, user, hub, 5n, START + 45_000);
    await settle(net, [...lock, ...payment], START + 45_001);
    expect([balance(user, hub), balance(hub, user)]).toEqual([before - 5n, 5n - before]);
    expectLockReleased(net);
    expectSecretKept(net);
    await expectBothDirectionsPay(net, START + 45_002);
  });

  test('the reveal margin leaves one hop for the secret: no accepted lock can end in a dispute', async () => {
    const lastSafe = TIMELOCK - HTLC_ENFORCEMENT_RESERVE_MS - HOP_MS - 1;
    const paid = await openNet(userIsLeft);
    const reveal = await deliver(paid, await propose(paid, paid.hub, paid.user,
      [await lockTx([paid.hub, paid.user], TIMELOCK, 100n)], START), lastSafe);
    expect(paid.user.sent).toContain(SECRET.slice(2));
    // The secret needs a whole hop delta to travel and still lands before the payer's reserve.
    await settle(paid, reveal, lastSafe + HOP_MS);
    expect([balance(paid.hub, paid.user), balance(paid.user, paid.hub)].map(value => value < 0n ? -value : value)).toEqual([101n, 101n]);
    await expectBothDirectionsPay(paid, lastSafe + HOP_MS + 1);

    // One millisecond later the payer must enforce it, so a smaller margin is unsafe.
    const raced = await openNet(userIsLeft);
    const tooLate = await deliver(raced, await propose(raced, raced.hub, raced.user,
      [await lockTx([raced.hub, raced.user], TIMELOCK, 100n)], START), lastSafe);
    await deliver(raced, tooLate, lastSafe + HOP_MS + 1);
    expect(accountOf(raced.hub, raced.user).status).not.toBe('active');

    const refused = await openNet(userIsLeft);
    await settle(refused, await propose(refused, refused.hub, refused.user,
      [await lockTx([refused.hub, refused.user], TIMELOCK, 100n)], START), lastSafe + 1);
    expectLockReleased(refused);
    expectSecretKept(refused);
  });

  test('a lock whose reveal height already passed at the user is cancelled unrevealed', async () => {
    const net = await openNet(userIsLeft);
    net.user.replica.state.lastFinalizedJHeight = 1_000;
    await settle(net, await propose(net, net.hub, net.user, [await lockTx([net.hub, net.user], TIMELOCK, 100n)], START), START + 1);
    expectLockReleased(net);
    expectSecretKept(net);
    await expectBothDirectionsPay(net, START + 2);
  });

  test('a route whose last hop arrives late refunds the payer', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user, payer } = net;
    const before = balance(payer, hub);
    const toHub = await propose(net, payer, hub, [await lockTx([payer, hub, user], TIMELOCK + HOP_MS, 110n, 100n)], START);
    const forwarded = await deliver(net, toHub, START + 1);
    expect(accountOf(hub, payer).state.locks.size).toBe(1);
    const toUser = forwarded.filter(message => message.to === user.id);
    expect(toUser).toHaveLength(1);
    await settle(net, forwarded.filter(message => message.to !== user.id), START + 2);
    await settle(net, toUser, START + 45_000);
    expectLockReleased(net);
    expectSecretKept(net);
    expect([balance(payer, hub), balance(hub, payer)]).toEqual([before, -before]);
    expect(hub.replica.state.paybook.entries.size).toBe(0);
    await expectBothDirectionsPay(net, START + 45_001);
  });

  test('a payer that backdates a frame around an expired lock learns nothing and moves nothing', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const now = START + DAY;
    // Hub signs an old clock on purpose: valid at frame time, dead for the user.
    const sent = await propose(net, hub, user, [await lockTx([hub, user], START + 2, 100n)], START + 1);
    const before = balance(user, hub);
    const replies = await deliver(net, sent, now);
    // Lock counted in the user's state: the hold sits on the payer side only.
    const locked = accountOf(user, hub).state;
    const lock = locked.locks.get(HASHLOCK)!;
    expect(lock.senderIsLeft).toBe(!userIsLeft);
    expect(locked.deltas.get(1)!).toMatchObject(userIsLeft ? { leftHold: 0n, rightHold: 100n } : { leftHold: 100n, rightHold: 0n });
    expectSecretKept(net);
    await settle(net, replies, now + 1);
    expect([balance(user, hub), balance(hub, user)]).toEqual([before, -before]);
    expectLockReleased(net);
    expectSecretKept(net);
    await expectBothDirectionsPay(net, now + 2);
  });
});

// RIGHT (Hub) signs F with a forwarded lock; LEFT (user) wins the same height
// with L, which takes away the credit F needed. The Hub then refunds upstream.
describe('RIGHT rollback of a signed lock', () => {
  const cross = async () => {
    const net = await openNet(true);
    const { hub, user, payer } = net;
    const toHub = await propose(net, payer, hub, [await lockTx([payer, hub, user], START + 80_000, 25_100n, 25_000n)], START);
    const forwarded = await deliver(net, toHub, START + 1);
    await settle(net, forwarded.filter(message => message.to !== user.id), START + 2);
    const signedF = accountOf(hub, user);
    expect(signedF.pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['htlc_lock']);
    const proofF = { nonce: signedF.currentDisputeProofNonce!, proposerIsLeft: signedF.currentDisputeProofProposerIsLeft };
    const winning = await local(net.env, user, [{ type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: 1, amount: 0n } }], START + 2);
    return { net, proofF, winning, lateF: forwarded.filter(message => message.to === user.id) };
  };

  test('the refund leaves only after LEFT signed a proof that beats F on chain', async () => {
    const { net, proofF, winning, lateF } = await cross();
    const { hub, user, payer } = net;
    const before = balance(payer, hub);
    const replies = await deliver(net, winning, START + 3);
    expect(replies.some(message => message.to === payer.id && safeStringify(message.txs).includes('forward_failed'))).toBe(true);
    // Court accepts LEFT over RIGHT at an equal nonce, so F can be countered.
    const held = accountOf(hub, user);
    expect(proofF.proposerIsLeft).toBe(false);
    expect([held.counterpartyDisputeProofNonce, held.counterpartyDisputeProofProposerIsLeft]).toEqual([proofF.nonce, true]);
    expect(held.counterpartyDisputeProofHanko).toBeDefined();
    await settle(net, [...lateF, ...replies], START + 4);
    expectLockReleased(net);
    expectSecretKept(net);
    expect([balance(payer, hub), balance(hub, payer)]).toEqual([before, -before]);
  });

  test('a winning frame without that proof opens a dispute and refunds nobody', async () => {
    const { net, winning } = await cross();
    const { hub, user, payer } = net;
    const tx = winning[0]!.txs[0]!;
    if (tx.type !== 'accountInput' || !('proposal' in tx.data)) throw new Error('TEST_PROPOSAL_MISSING');
    const { disputeHanko, ...proposal } = tx.data.proposal;
    expect(disputeHanko).toBeDefined();
    const stripped = { ...tx, data: { ...tx.data, proposal } } as EntityTx;
    const before = accountOf(hub, user);
    await deliver(net, [{ to: hub.id, txs: [stripped] }], START + 3);
    // The Hub disputes instead: F stays the newest proof LEFT can use, so the
    // forwarded lock still counts and the payer gets no refund.
    expect(accountOf(hub, user).status).toBe('disputed');
    expect(accountOf(hub, user).counterpartyDisputeProofNonce).toBe(before.counterpartyDisputeProofNonce);
    const upstream = accountOf(hub, payer);
    expect([upstream.state.locks.size, upstream.mempool.length, upstream.pendingFrame]).toEqual([1, 0, undefined]);
  });
});

type ClockPriced = { name: string; signedAt: number; prepare(net: Net): Promise<void>; queue(net: Net): Promise<Sent[]> };

const rateTx = ({ hub, user }: Net): AccountTx => {
  const claim = accountOf(hub, user).state.subcontracts?.get(POSITION);
  assertLendingCovenant(claim);
  return { type: 'lending_rate', data: {
    positionId: POSITION, hubEntityId: hub.id, lenderEntityId: user.id, tokenId: 1, claimHash: lendingCovenantHash(claim), interestBps: 100,
  } };
};

const CLOCK_PRICED: ClockPriced[] = [{
  name: 'lending_rate', signedAt: START + 1,
  prepare: async net => settle(net, await propose(net, net.user, net.hub, [{ type: 'lending_fund', data: {
    positionId: POSITION, lenderEntityId: net.user.id, hubEntityId: net.hub.id, tokenId: 1, amount: 100n, termId: 'demand', interestBps: 500,
  } }], START), START),
  queue: net => propose(net, net.hub, net.user, [rateTx(net)], START + 1),
}, {
  name: 'rebalance_policy', signedAt: START + 1,
  prepare: async net => settle(net, await hubPolicy(net, 1n, START), START),
  // The Hub announces to every Account; only the offline user's frame is late.
  queue: async net => (await hubPolicy(net, 9n, START + 1)).filter(message => message.to === net.user.id),
}];

// Records the open defect: the receiver refuses these frames by its own clock,
// sends no ACK, and the proposer can never withdraw its one pending frame.
describe.each(CLOCK_PRICED)('$name delivered 31 s late', ({ signedAt, prepare, queue }) => {
  const late = signedAt + 31_000;

  const refuse = async (net: Net, sent: readonly Sent[], timestamp: number): Promise<void> => {
    const before = heights(net);
    await expect(settle(net, sent, timestamp)).rejects.toThrow('ACCOUNT_INPUT_FRAME_DEADLINE_INVALID');
    expect(heights(net)).toEqual(before);
  };

  test('a RIGHT user freezes both directions and no local mechanism recovers', async () => {
    const net = await openNet(false);
    const { hub, user } = net;
    await prepare(net);
    const sent = await queue(net);
    const before = { heights: heights(net), user: balance(user, hub), hub: balance(hub, user) };
    await refuse(net, sent, late);
    await settle(net, await pay(net, user, hub, 5n, late + 1), late + 1);
    await settle(net, await pay(net, hub, user, 7n, late + 2), late + 2);
    await refuse(net, await resend(net, late + 3), late + 3);
    expect({ heights: heights(net), user: balance(user, hub), hub: balance(hub, user) }).toEqual(before);
    expect(accountOf(user, hub).pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['direct_payment']);
    expect(accountOf(hub, user).mempool.map(tx => tx.type)).toEqual(['direct_payment']);
    expect(collectDerivedDeadlines(hub.replica.state, late + DAY)).toEqual([]);
    expect(collectDerivedDeadlines(user.replica.state, late + DAY)).toEqual([]);
    expectActive(net);
  });

  test('a LEFT user is freed by its own next payment, never by the Hub', async () => {
    const net = await openNet(true);
    const { hub, user } = net;
    await prepare(net);
    const sent = await queue(net);
    await refuse(net, sent, late);
    await settle(net, await pay(net, hub, user, 7n, late + 1), late + 1);
    expect(accountOf(hub, user).mempool.map(tx => tx.type)).toEqual(['direct_payment']);
    await settle(net, await pay(net, user, hub, 5n, late + 2), late + 2);
    expect(accountOf(hub, user).pendingFrame).toBeUndefined();
    await expectBothDirectionsPay(net, late + 3);
  });

  test('a LEFT user freezes too when the late frame carries the ACK of its own payment', async () => {
    const net = await openNet(true);
    const { hub, user } = net;
    await prepare(net);
    await queue(net); // F itself never arrives.
    // The user pays while F is in flight: LEFT wins, the Hub re-proposes F with the ACK.
    const reply = await deliver(net, await pay(net, user, hub, 5n, signedAt + 1), signedAt + 1);
    const before = heights(net);
    expect(before[0]).toBe(before[1] + 1);
    await refuse(net, reply, late + 1);
    await refuse(net, await resend(net, late + 2), late + 2);
    await settle(net, await pay(net, user, hub, 5n, late + 3), late + 3);
    expect(heights(net)).toEqual(before);
    // The Hub already holds the 5; the user's replica still shows them as its own.
    expect(balance(user, hub)).toBe(5n - balance(hub, user));
  });
});
