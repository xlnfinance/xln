/**
 * Single-signer Entities that run full signed consensus against
 * each other. A test owns delivery: it decides which output arrives, and when.
 */
import { signEntityHashes } from '../../../hanko/signing';
import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { expect } from 'bun:test';
import { hexlify } from 'ethers';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { lendingTermsKey } from '../../../books/lend/policy';
import { ensureLendingState, LENDING_TERM_MS } from '../../../books/lend/state';
import { prepareLocallyAuthoredEntityTxs } from '../../../entity/command';
import { applyEntityInput } from '../../../entity/consensus';
import { generateLazyEntityId } from '../../../entity/factory';
import { commitEntityFrameCandidateState } from '../../../entity/state-clone';
import { collectDerivedDeadlines } from '../../../entity/scheduler/derived-deadlines';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import type { EntityOutput, EntityReplica } from '../../../entity/types';
import { decodeBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import { hydrateAccountDocFromStorage, projectPortableAccountDoc } from '../../../node/storage/read/projections';
import { validateStorageAccountDocValue } from '../../../node/storage/schema/schema-state-docs';
import { createOnionEnvelopes } from '../../../protocol/htlc/codec/envelope';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { safeStringify } from '../../../protocol/serialization';
import { provisionTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';
import { createEmptyEnv } from '../../../runtime';
import type { RuntimeReplica } from '../../../runtime/types';
import type { AccountReplica, AccountTx } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import { installJurisdictions, makeAccount, makeAnchoredJurisdiction, makeState, putTestAccountDelta } from '../cross-j';

export const START = 1_000_000;
export const SECRET = `0x${'5e'.repeat(32)}`;
export const HASHLOCK = hashHtlcSecret(SECRET);

export type Party = { id: string; signer: string; replica: EntityReplica; sent: string; events: { eventName: string; data: Record<string, unknown> }[] };
export type Net = { env: RuntimeReplica; hub: Party; user: Party; payer: Party; joined: Party[] };
export type Sent = { to: string; txs: EntityTx[] };

const jurisdiction = makeAnchoredJurisdiction('LateFrame', 31_337, '91', '92');
const domain = { chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress! };

/** `others` hold one share each of a board whose first seat can still sign alone: two of them are another quorum. */
export const createParty = (env: RuntimeReplica, slot: string, others: readonly string[] = []): Party => {
  const seed = env.runtimeSeed;
  if (!seed) throw new Error('TEST_RUNTIME_SEED_REQUIRED');
  const signer = deriveSignerAddressSync(seed, slot).toLowerCase();
  registerSignerKey(env, signer, deriveSignerKeySync(seed, slot));
  const board = [{ name: signer, weight: others.length > 0 ? 2 : 1 }, ...others.map(other => {
    const name = deriveSignerAddressSync(seed, other).toLowerCase();
    registerSignerKey(env, name, deriveSignerKeySync(seed, other));
    return { name, weight: 1 };
  })];
  const threshold = BigInt(board[0]!.weight);
  const id = generateLazyEntityId(board, threshold).toLowerCase();
  const state = makeState(id, signer, jurisdiction);
  state.config = { ...state.config, threshold, validators: board.map(({ name }) => name), shares: Object.fromEntries(board.map(({ name, weight }) => [name, BigInt(weight)])) };
  state.timestamp = START;
  state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, id).publicKey;
  commitEntityFrameCandidateState(state);
  // Hydrate the live cache only; `announce` would also persist the profile.
  env.gossip.setProfiles?.([...env.gossip.getProfiles(), {
    entityId: id, entityEncryptionPublicKey: state.entityEncryptionPublicKey, name: `party-${slot}`, avatar: '', bio: '', website: '',
    lastUpdated: START, runtimeId: signer, runtimeEncPubKey: `0x${'12'.repeat(32)}`, publicAccounts: [], wsUrl: null, relays: [], metadata: { isHub: false, routingFeePPM: 1, baseFee: 0n }, accounts: [],
  }]);
  return { id, signer, sent: '', events: [], replica: { entityId: id, signerId: signer, state, mempool: [], isProposer: true } };
};

export const accountOf = (owner: Party, peer: Party): AccountReplica => {
  const account = owner.replica.state.accounts.get(peer.id);
  if (!account) throw new Error('TEST_ACCOUNT_MISSING');
  return account;
};

export const putAccount = (owner: Party, peer: Party, account: AccountReplica): void => {
  const accounts = owner.replica.state.accounts;
  if (!(accounts instanceof PersistentEntityAccountMap)) throw new Error('TEST_ACCOUNTS_NOT_COMMITTED');
  owner.replica.state.accounts = accounts.updated(peer.id, account);
};

/** Exactly what a restarted Runtime reads back from storage, as a copy of its own. */
export const storedAccount = (owner: Party, peer: Party): AccountReplica => hydrateAccountDocFromStorage(
  validateStorageAccountDocValue(decodeBuffer(encodeBuffer(projectPortableAccountDoc(accountOf(owner, peer))))),
);

export const restart = (owner: Party, peer: Party): void => putAccount(owner, peer, storedAccount(owner, peer));

/** One single-signer Entity step: proposal, own precommit, commit. */
const step = async (env: RuntimeReplica, party: Party, entityTxs: EntityTx[], timestamp: number): Promise<Sent[]> => {
  env.state.timestamp = timestamp;
  const outputs: EntityOutput[] = [];
  const queue: Parameters<typeof applyEntityInput>[2][] = [{ entityId: party.id, signerId: party.signer, entityTxs }];
  for (let input = queue.shift(); input; input = queue.shift()) {
    const result = await applyEntityInput(env, party.replica, input, timestamp);
    party.replica = result.workingReplica;
    outputs.push(...result.outputs);
    party.events.push(...result.candidateEffects.flatMap(effect => effect.kind === 'runtimeEvent' ? [effect] : []));
    queue.push(...result.outputs.filter(output => output.signerId === party.signer && output.hashPrecommits));
  }
  const sent = outputs.flatMap(output => {
    const txs = (output.entityTxs ?? []).filter(tx => tx.type === 'accountInput');
    return output.entityId !== party.id && txs.length > 0 ? [{ to: output.entityId, txs }] : [];
  });
  party.sent += safeStringify(sent);
  return sent;
};

export const local = (env: RuntimeReplica, party: Party, txs: EntityTx[], timestamp: number): Promise<Sent[]> =>
  step(env, party, prepareLocallyAuthoredEntityTxs(env, party.replica.state, party.signer, txs), timestamp);

export const deliver = async (net: Net, sent: readonly Sent[], timestamp: number): Promise<Sent[]> => {
  const replies: Sent[] = [];
  for (const { to, txs } of sent) {
    const party = [net.hub, net.user, net.payer, ...net.joined].find(candidate => candidate.id === to);
    if (!party) throw new Error(`TEST_RECIPIENT_UNKNOWN:${to}`);
    replies.push(...await step(net.env, party, txs, timestamp));
  }
  return replies;
};

/** Exchange every reply until all sides are silent. */
export const settle = async (net: Net, sent: readonly Sent[], timestamp: number): Promise<void> => {
  let wave = [...sent];
  for (let round = 0; wave.length > 0; round += 1) {
    if (round > 16) throw new Error('TEST_EXCHANGE_DID_NOT_SETTLE');
    wave = await deliver(net, wave, timestamp);
  }
};

const openPair = (one: Party, other: Party, collateral = 40_000n): void => {
  for (const [owner, peer] of [[one, other], [other, one]] as const) {
    const account = makeAccount(owner.id, peer.id, jurisdiction);
    putTestAccountDelta(account, { ...account.state.deltas.get(1)!, collateral, ondelta: collateral / 2n });
    putAccount(owner, peer, account);
  }
};

/** One more Entity, with an Account to `peer` alone. */
export const join = async (net: Net, slot: string, peer: Party): Promise<Party> => {
  const party = createParty(net.env, slot);
  net.joined.push(party);
  openPair(party, peer);
  await settle(net, await pay(net, party, peer, 1n, START), START);
  return party;
};

export const openNet = async (userIsLeft: boolean, collateral?: bigint, sharedHub = false): Promise<Net> => {
  const env = createEmptyEnv(`late-frame-${userIsLeft}`);
  env.state.timestamp = START;
  installJurisdictions(env, jurisdiction);
  env.infrastructure ??= {};
  env.infrastructure.observeOnlineEntityIds = ids => new Set(ids);
  const pair = ['1', '2'].map(slot => createParty(env, slot));
  if (sharedHub) {
    const hub = createParty(env, '4', ['5', '6']);
    const user = [...pair, ...['7', '8', '9', '10', '11', '12'].map(slot => createParty(env, slot))].find(({ id }) => id < hub.id === userIsLeft);
    pair.splice(0, 2, hub, ...(user ? [user] : []));
  }
  const [left, right] = pair.sort((a, b) => a.id < b.id ? -1 : 1);
  if (!left || !right) throw new Error('TEST_PARTIES_MISSING');
  const net: Net = { env, hub: userIsLeft ? right : left, user: userIsLeft ? left : right, payer: createParty(env, '3'), joined: [] };
  const { hub, user, payer } = net;
  hub.replica.state.profile.isHub = true;
  const terms = {
    ...domain, tokenId: 1, termId: 'demand' as const,
    savingsInterestBps: 500, loanInterestBps: 0, loanLateMs: 0, expiresAt: START + LENDING_TERM_MS.demand,
  };
  ensureLendingState(hub.replica.state).terms = new Map([[lendingTermsKey(terms), terms]]);
  openPair(hub, user, collateral);
  openPair(hub, payer, collateral);
  // Height 1 is certified on both Accounts: a failed first frame is a different path.
  await settle(net, await pay(net, hub, user, 1n, START), START);
  await settle(net, await pay(net, payer, hub, 1n, START), START);
  expect(heights(net)).toEqual([1, 1]);
  return net;
};

export const pay = ({ env }: Net, from: Party, to: Party, amount: bigint, timestamp: number): Promise<Sent[]> =>
  local(env, from, [{ type: 'directPayment', data: {
    targetEntityId: to.id, tokenId: 1, amount, route: [from.id, to.id], deliveryMode: 'direct',
  } }], timestamp);

export const heights = ({ hub, user }: Net): [number, number] =>
  [accountOf(hub, user).currentHeight, accountOf(user, hub).currentHeight];

/** Token 1 balance of `owner` towards `peer`, as `owner`'s own replica sees it. */
export const balance = (owner: Party, peer: Party): bigint => {
  const account = accountOf(owner, peer);
  const { offdelta } = account.state.deltas.get(1)!;
  return owner.id === account.state.leftEntity ? offdelta : -offdelta;
};

/** Queue exact Account work, then let an ordinary Entity frame propose it. */
export const propose = (net: Net, from: Party, to: Party, txs: AccountTx[], timestamp: number): Promise<Sent[]> => {
  putAccount(from, to, { ...accountOf(from, to), mempool: txs });
  return local(net.env, from, [{ type: 'chatMessage', data: { message: 'wake', timestamp } }], timestamp);
};

/** `forwards` is what each hub on the way sends on. */
/** The same message with other work in its frame, signed by its sender: what a changed wallet can send. */
export const forged = async ({ env }: Net, from: Party, sent: readonly Sent[], change: (txs: AccountTx[]) => AccountTx[]): Promise<Sent[]> =>
  Promise.all(sent.map(async message => ({ ...message, txs: await Promise.all(message.txs.map(async tx => {
    if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') return tx;
    const { proposal } = tx.data;
    const frame = { ...proposal.frame, accountTxs: change(proposal.frame.accountTxs) };
    frame.stateHash = computeFrameHash(frame);
    const [frameHanko] = await signEntityHashes(env, from.id, from.signer, [frame.stateHash]);
    return { ...tx, data: { ...tx.data, proposal: { ...proposal, frame, frameHanko: frameHanko! } } };
  })) })));

export const lockTx = async (route: Party[], timelock: number, amount: bigint, ...forwards: bigint[]): Promise<AccountTx> => {
  const data = { lockId: HASHLOCK, hashlock: HASHLOCK, tokenId: 1, amount, timelock: BigInt(timelock), revealBeforeHeight: 1_000 };
  const envelope = await createOnionEnvelopes(
    route.map(party => party.id), SECRET,
    new Map(route.map(party => [party.id, party.replica.state.entityEncryptionPublicKey])),
    route.slice(1).map(() => domain), new Map(forwards.map((forward, index) => [route[index + 1]!.id, forward])), undefined, START,
    { hashlock: HASHLOCK, tokenId: 1, senderLockAmount: amount, timelock: data.timelock, revealBeforeHeight: 1_000, blockTimeMs: 1_000 },
    hop => hexlify(deriveSignerKeySync(route[0]!.id, `onion-${hop}`)),
  );
  return { type: 'htlc_lock', data: { ...data, envelope } };
};

export const resend = ({ env, hub, user }: Net, timestamp: number): Promise<Sent[]> => step(env, hub, [{
  type: 'proposeAccountsNow', data: { version: 1, proposerSignerId: hub.signer, counterparties: [user.id] },
}], timestamp);

/** The wake that Runtime builds from committed state. Silent when nothing is due. */
export const wake = async ({ env }: Net, party: Party, timestamp: number): Promise<Sent[]> => {
  const jobs = collectDerivedDeadlines(party.replica.state, timestamp)
    .map(({ id, triggerAt }) => ({ kind: 'hook' as const, id, dueAt: triggerAt }));
  const [first] = jobs;
  return first
    ? step(env, party, [{ type: 'scheduledWake', data: { version: 1, proposerSignerId: party.signer, dueAt: first.dueAt, jobs } }], timestamp)
    : [];
};

export const hubPolicy = ({ env, hub }: Net, feeBps: bigint, timestamp: number): Promise<Sent[]> =>
  local(env, hub, [{ type: 'setHubConfig', data: { rebalanceLiquidityFeeBps: feeBps } }], timestamp);

export const expectActive = ({ hub, user }: Net): void => {
  expect([accountOf(hub, user).status, accountOf(user, hub).status]).toEqual(['active', 'active']);
  for (const party of [hub, user]) expect(party.replica.state.jBatchState?.batch.disputeStarts ?? []).toEqual([]);
};

/** The Account is free again: one more payment commits on both sides in each direction. */
export const expectBothDirectionsPay = async (net: Net, timestamp: number): Promise<void> => {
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
