/**
 * Random honest traffic between a Hub and its user: late, lost, repeated,
 * reordered and merged messages, restarts, clock-priced frames, and one payment
 * routed through the Hub. After every step neither side may stand on a state
 * that loses on chain to an older state it signed. At the end both sides agree,
 * no lock is left, and the Hub earned its fee or nothing.
 */
import { expect, test } from 'bun:test';

import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { beatsDisputeProof } from '../../../account/consensus/dispute/hanko';
import { accountInputAck, accountInputDisputeHanko, accountInputProposal } from '../../../account/consensus/flush';
import { classifyEntityInputApplyFailure } from '../../../entity/tx/processing/invariant-errors';
import type { AccountDisputeHanko, AccountTx } from '../../../types/account';
import {
  accountOf, balance, deliver, hubPolicy, lockTx, openNet, type Party, pay, propose, restart, type Sent, settle, START, wake,
} from '../../helpers/consensus/entity-net';

const RUNS = Number(process.env['XLN_EXCHANGE_FUZZ_RUNS'] ?? 60);
const ENFORCEMENT_RESERVE_MS = 45_000;

/** mulberry32: a failing seed repeats exactly. */
const randomOf = (seed: number) => (): number => {
  seed = seed + 0x6D2B79F5 | 0;
  let mixed = Math.imul(seed ^ seed >>> 15, 1 | seed);
  mixed = mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed) ^ mixed;
  return ((mixed ^ mixed >>> 14) >>> 0) / 4_294_967_296;
};

const run = async (seed: number): Promise<'settled' | 'deadline'> => {
  const random = randomOf(seed);
  const below = (limit: number): number => Math.floor(random() * limit);
  const net = await openNet(random() < 0.5);
  const { hub, user, payer } = net;
  await settle(net, await hubPolicy(net, 1n, START), START);
  const opened = balance(hub, user) + balance(hub, payer);
  const userClockAhead = below(10_000);
  const wire: Sent[] = [];
  const signed = new Map<Party, AccountDisputeHanko[]>([[hub, []], [user, []]]);
  let [now, timelock, feeBps, funded, hubPaid] = [START + 10, Infinity, 10n, 0, 0n];
  const at = (party: Party): number => party === user ? now + userClockAhead : now;
  const peerOf = (party: Party): Party => party === hub ? user : hub;

  const assertDefended = (party: Party): void => {
    const account = accountOf(party, peerOf(party));
    if (account.status !== 'active') return;
    const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(net.env.state, account);
    const pending = account.pendingAccountInput && accountInputProposal(account.pendingAccountInput)?.disputeHanko?.hash;
    const held = { nonce: account.counterpartyDisputeProofNonce ?? 0, proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft === true };
    for (const own of signed.get(party)!) {
      if (own.proofBodyHash === proofBodyHash || own.hash === pending) continue;
      expect(account.counterpartyDisputeProofBodyHash).toBe(proofBodyHash);
      expect(beatsDisputeProof(held, { nonce: own.proofNonce, proposerIsLeft: own.proposerIsLeft })).toBe(true);
    }
  };
  /** One step of one party. The Runtime drops a typed rejection and goes on. */
  const act = async (party: Party, work: Promise<Sent[]>): Promise<void> => {
    const sent = await work.catch((error: unknown) => {
      if (classifyEntityInputApplyFailure(error) !== 'malformed-ingress') throw error;
      return [];
    });
    wire.push(...sent);
    for (const tx of sent.flatMap(({ to, txs }) => party !== payer && to !== payer.id ? txs : [])) {
      if (tx.type !== 'accountInput') continue;
      const proofs = [accountInputAck(tx.data)?.disputeHanko, accountInputProposal(tx.data)?.disputeHanko, accountInputDisputeHanko(tx.data)];
      signed.get(party)!.push(...proofs.filter(proof => proof !== undefined));
    }
    assertDefended(hub);
    assertDefended(user);
  };
  const receive = async (first: number, limit: number, keep: boolean): Promise<void> => {
    const to = wire[first]!.to;
    const taken = [wire[first]!, ...wire.filter((message, index) => index !== first && message.to === to)].slice(0, limit);
    if (!keep) wire.splice(0, wire.length, ...wire.filter(message => !taken.includes(message)));
    const party = [hub, user, payer].find(candidate => candidate.id === to)!;
    await act(party, deliver(net, [{ to, txs: taken.flatMap(({ txs }) => txs) }], at(party)));
  };
  const reconnect = (party: Party, peer: Party): Promise<void> => act(party, deliver(net, [{ to: party.id, txs: [{
    type: 'proposeAccountsNow', data: { version: 1, proposerSignerId: party.signer, counterparties: [peer.id] },
  }] }], at(party)));
  const fundTx = (): AccountTx => ({ type: 'lending_fund', data: {
    positionId: `lend-${String(funded += 1).padStart(16, '1')}`, lenderEntityId: user.id, hubEntityId: hub.id, tokenId: 1, amount: 100n, termId: 'demand', interestBps: 500,
  } });
  const queue = (from: Party, to: Party, tx: AccountTx): Promise<Sent[]> => propose(net, from, to, [...accountOf(from, to).mempool, tx], at(from));

  const LANES = [[hub, user], [user, hub], [hub, payer], [payer, hub]] as const;
  /** A reveal that comes too late for its timelock is a dispute by design. */
  const disputedAtDeadline = (): boolean => {
    if (LANES.every(([owner, peer]) => accountOf(owner, peer).status === 'active')) return false;
    expect(now + userClockAhead).toBeGreaterThan(timelock - ENFORCEMENT_RESERVE_MS);
    return true;
  };
  const settled = (): boolean => wire.length === 0 && LANES.every(([owner, peer]) => {
    const [account, other] = [accountOf(owner, peer), accountOf(peer, owner)];
    return !account.pendingFrame && account.mempool.length === 0 && account.state.locks.size === 0
      && account.currentFrame.stateHash === other.currentFrame.stateHash;
  });

  const lockAt = below(40);
  for (let step = 0; step < 40; step += 1) {
    now += random() < 0.15 ? 31_000 + below(5_000) : below(800);
    if (step === lockAt) {
      timelock = now + 65_000 + below(60_000);
      await act(payer, queue(payer, hub, await lockTx([payer, hub, user], timelock, 110n, 100n)));
    }
    const party = random() < 0.5 ? hub : user;
    const roll = random();
    if (roll < 0.5 && wire.length > 0) await receive(random() < 0.6 ? 0 : below(wire.length), random() < 0.4 ? 3 : 1, random() < 0.15);
    else if (roll < 0.56 && wire.length > 0) wire.splice(below(wire.length), 1);
    else if (roll < 0.64) await reconnect(party, peerOf(party));
    else if (roll < 0.69) restart(party, peerOf(party));
    else if (roll < 0.80) await act(hub, hubPolicy(net, feeBps += random() < 0.7 ? 1n : -1n, now));
    else if (roll < 0.86) await act(user, queue(user, hub, fundTx()));
    else {
      const amount = BigInt(1 + below(5));
      hubPaid += party === hub ? amount : -amount;
      await act(party, pay(net, party, peerOf(party), amount, at(party)));
    }
    for (const sleeper of [hub, user, payer]) await act(sleeper, wake(net, sleeper, at(sleeper)));
    if (disputedAtDeadline()) return 'deadline';
  }
  for (let round = 0; !settled(); round += 1) {
    expect(round).toBeLessThan(200);
    now += 200;
    if (wire.length > 0) await receive(0, 1, false);
    else {
      now += 11_000;
      for (const [owner, peer] of LANES) await reconnect(owner, peer);
    }
    for (const sleeper of [hub, user, payer]) await act(sleeper, wake(net, sleeper, at(sleeper)));
    if (disputedAtDeadline()) return 'deadline';
  }
  const deposits = BigInt(accountOf(hub, user).state.subcontracts?.size ?? 0) * 100n;
  expect([0n, 10n]).toContain(balance(hub, user) + balance(hub, payer) - opened + hubPaid - deposits);
  expect(hub.replica.state.paybook.entries.size).toBe(0);
  return 'settled';
};

test(`${RUNS} random exchanges end in one defended state`, async () => {
  const ends = { settled: 0, deadline: 0 };
  for (let seed = 1; seed <= RUNS; seed += 1) {
    ends[await run(seed).catch((cause: unknown) => { throw new Error(`EXCHANGE_FUZZ_SEED:${seed}`, { cause }); })] += 1;
  }
  expect(ends.settled).toBeGreaterThan(RUNS * 0.8);
}, 600_000);
