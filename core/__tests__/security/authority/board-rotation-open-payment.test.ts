import { expect, test } from 'bun:test';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { applyEntityInput } from '../../../entity/consensus';
import { generateLazyEntityId } from '../../../entity/factory';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { commitEntityFrameCandidateState } from '../../../entity/state-clone';
import { BOARD_HANKO_REFRESH_HOOK_ID } from '../../../entity/tx/state-effects/board-rotation-hanko-refresh';
import type { EntityOutput, EntityReplica } from '../../../entity/types';
import { provisionTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';
import { createEmptyEnv } from '../../../runtime';
import type { RuntimeReplica } from '../../../runtime/types';
import type { AccountReplica } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import { installJurisdictions, makeAccount, makeState } from '../../helpers/cross-j';
import {
  blockHash,
  boardEvent,
  certifyEventPrefix,
  createCompany,
  installEvents,
  jurisdiction,
  registeredEntityId as companyId,
} from '../../helpers/jurisdiction/board-activation';

type Node = { env: RuntimeReplica; replica: EntityReplica };

const openHub = (seed: string): Node => {
  const env = createEmptyEnv(seed);
  env.state.timestamp = 1_001;
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
  registerSignerKey(env, signerId, deriveSignerKeySync(seed, '1'));
  const entityId = generateLazyEntityId([signerId], 1n).toLowerCase();
  const state = makeState(entityId, signerId, jurisdiction);
  state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
  return { env, replica: { entityId, signerId, state, mempool: [], isProposer: true } };
};

const openAccount = ({ env, replica: { entityId, state } }: Node, peerId: string): void => {
  installJurisdictions(env, jurisdiction);
  if (!(state.accounts instanceof PersistentEntityAccountMap)) throw new Error('TEST_ACCOUNTS_NOT_COMMITTED');
  state.accounts = state.accounts.updated(peerId, makeAccount(entityId, peerId, jurisdiction));
};

const accountOf = ({ replica }: Node, peerId: string): AccountReplica => {
  const account = replica.state.accounts.get(peerId);
  if (!account) throw new Error('TEST_ACCOUNT_MISSING');
  return account;
};

const carriesAccount = (output: EntityOutput): boolean =>
  output.entityTxs?.some(tx => tx.type === 'accountInput') ?? false;

const payment = (from: string, to: string, amount: bigint): EntityTx => ({ type: 'directPayment', data: {
  targetEntityId: to, tokenId: 1, amount, route: [from, to], deliveryMode: 'direct',
} });

test('a payment that the replaced board signed and the hub never received is signed again by the new board', async () => {
  const company = createCompany('rotation-open-payment', 2n, { A: 1n, B: 1n, C: 1n });
  const next = company.board(2n, { B: 1n, C: 1n });
  const activation = company.activate(company.firstBoard, next, { height: 5 });
  const a = company.open('A');
  const b = company.open('B');
  const c = company.open('C');
  const hub = openHub('rotation-open-payment:hub');
  const hubId = hub.replica.entityId;
  // The watcher of the hub is ahead: it knows the new board before the company does.
  const seen = [
    boardEvent('FoundationBootstrapped', blockHash('31')),
    boardEvent('EntityRegistered', company.boardHash(company.firstBoard)),
    activation,
  ];
  installEvents(hub.env, hub.replica.state, seen);
  certifyEventPrefix(hub.replica.state, seen);
  hub.replica.state = commitEntityFrameCandidateState(hub.replica.state);
  openAccount(hub, companyId);
  for (const node of [a, b, c]) openAccount(node, hubId);
  company.nodes.set(hub.replica.signerId, hub);
  // Every frame of a registered Entity names the chain prefix that its watcher has read.
  const read: EntityOutput[] = await company.observe(hub, [], 6);
  for (const node of [a, b, c]) read.push(...await company.observe(node, [], 4));
  await company.deliver(read);

  /** One input at one device and everything its own Entity needs to commit it. Returns the messages for the other side. */
  const send = async (node: Node, entityTxs: EntityTx[]): Promise<EntityOutput[]> => {
    const devices = [...company.nodes.values()];
    const now = Math.max(...devices.map(({ env }) => env.state.timestamp)) + 1_000;
    for (const { env, replica } of devices) {
      env.state.timestamp = now;
      env.state.eReplicas.set(`${replica.entityId}:${replica.signerId}`, replica);
    }
    const { entityId, signerId } = node.replica;
    const result = await applyEntityInput(node.env, node.replica, { entityId, signerId, entityTxs });
    node.replica = result.workingReplica;
    const { allOutputs } = await company.deliver(result.outputs, { lost: carriesAccount });
    return allOutputs.filter(carriesAccount);
  };
  /** Both sides answer each other until they are silent. */
  const exchange = async (leader: Node, sent: readonly EntityOutput[]): Promise<void> => {
    let wave = sent;
    for (let round = 0; wave.length > 0; round += 1) {
      if (round === 16) throw new Error('TEST_EXCHANGE_DID_NOT_SETTLE');
      const replies: EntityOutput[] = [];
      for (const { entityId, entityTxs } of wave) {
        replies.push(...await send(entityId === companyId ? leader : hub, entityTxs ?? []));
      }
      wave = replies;
    }
  };
  const refreshWake = (): EntityTx => {
    const hook = b.replica.state.crontabState?.hooks.get(BOARD_HANKO_REFRESH_HOOK_ID);
    if (!hook) throw new Error('TEST_REFRESH_HOOK_MISSING');
    return { type: 'scheduledWake', data: {
      version: 1, proposerSignerId: b.replica.signerId, dueAt: hook.triggerAt,
      jobs: [{ kind: 'hook', id: hook.id, dueAt: hook.triggerAt }],
    } };
  };

  // The company received 7, so the first board has signed an ACK that the Account retains.
  await exchange(a, await send(hub, [payment(hubId, companyId, 7n)]));
  expect([accountOf(hub, companyId).currentHeight, accountOf(b, hubId).currentHeight]).toEqual([1, 1]);

  // It pays 5. The payment never reaches the hub.
  await send(a, [payment(companyId, hubId, 5n)]);
  const [proposalId] = a.replica.state.proposals.keys();
  if (!proposalId) throw new Error('TEST_PROPOSAL_MISSING');
  await send(b, [{ type: 'vote', data: { proposalId, voter: b.replica.signerId, choice: 'yes' } }]);
  expect(accountOf(b, hubId).pendingFrame?.accountTxs.map(({ type }) => type)).toEqual(['direct_payment']);

  const views: EntityOutput[] = [];
  for (const node of [a, b, c]) views.push(...await company.observe(node, [activation]));
  await company.deliver(views);
  await company.askAll();
  for (const { replica } of [b, c]) expect(replica.state.config).toEqual(next);

  await exchange(b, await send(b, [refreshWake()]));
  for (const [node, peerId] of [[b, hubId], [c, hubId], [hub, companyId]] as const) {
    const account = accountOf(node, peerId);
    expect([account.status, account.currentHeight, account.pendingFrame, account.mempool.length])
      .toEqual(['active', 2, undefined, 0]);
    const { offdelta } = account.state.deltas.get(1)!;
    expect(account.state.leftEntity === companyId ? offdelta : -offdelta).toBe(2n);
  }

  // The frame that this payment created also gets the signatures of the new board, so the hub waits for nothing.
  await exchange(b, await send(b, [refreshWake()]));
  const account = accountOf(hub, companyId);
  expect(account.counterpartyBoardHankoRefresh)
    .toEqual({ boardEpoch: 1, frameHeight: 2, frameHash: account.currentFrame.stateHash });
  expect(b.replica.state.crontabState?.hooks.has(BOARD_HANKO_REFRESH_HOOK_ID)).toBe(false);
}, 30_000);
