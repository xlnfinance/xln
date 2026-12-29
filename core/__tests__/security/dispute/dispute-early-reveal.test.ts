import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { ethers } from 'ethers';

import { retireDisputedPaybookEntries } from '../../../books/pay/lifecycle';
import { applyBookIntentProgram, createBookIntentProgram } from '../../../entity/books/book-intents';
import { generateLazyEntityId } from '../../../entity/factory';
import { initCrontab } from '../../../entity/scheduler';
import { handleScheduledWakeEntityTx } from '../../../entity/tx/handlers/system/scheduled-wake';
import { createJAdapter, createXlnJsonRpcProvider } from '../../../jurisdiction/adapter';
import {
  attachRevealedSecrets, createRpcSecretRegistry, type SecretRegistryTip,
} from '../../../jurisdiction/adapter/events/dispute/revealed-secrets';
import { rawEventToJEvents } from '../../../jurisdiction/adapter/events/j-event-payloads';
import { decodeAuthenticatedWatcherEvents } from '../../../jurisdiction/adapter/rpc-watcher-events';
import { createProvenSecretReveals } from '../../../jurisdiction/adapter/rpc/state-anchor/rpc-secret-reveals';
import { createTronSecretReveals } from '../../../jurisdiction/adapter/rpc/wallet/tron-wallet-snapshot';
import { isTransientRpcUnavailableError } from '../../../jurisdiction/adapter/rpc-public';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import {
  canonicalDisputeFinalizationEvidenceHash, getJEventJurisdictionRef,
} from '../../../jurisdiction/machine/event-observation';
import type { ProofBodyStruct } from '../../../protocol/dispute/proof-body';
import { buildAccountProofBody, hashProofBodyStruct } from '../../../protocol/dispute/proof-builder';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { createEmptyEnv } from '../../../runtime';
import type { AccountReplica } from '../../../types/account';
import { startShortfallDispute } from '../../fixtures/jurisdiction/real-dispute-shortfall';
import {
  addReplica, entity, installJurisdictions, makeAccount, makeJurisdiction, makeState, markPeerSigned, openWritableEntityAccounts,
  registerTestSigner,
} from '../../helpers/cross-j';
import { applyJEventRange } from '../../helpers/j-history';
import { startLocalChain } from '../../helpers/jurisdiction/local-chain';

// A payer and a payee know the secret and publish it before the payment exists. The chain reports a secret once, so the Hub
// between them sees it too early, and the chain still pays the payee out of the dispute.
const CHAIN_ID = 31_337;
const PAYER = entity('77');
let chain: ChildProcess;
let adapter: JAdapter;
let provider: ethers.JsonRpcProvider;

beforeAll(async () => {
  const started = await startLocalChain(CHAIN_ID);
  chain = started.process;
  provider = createXlnJsonRpcProvider(started.rpcUrl);
  adapter = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: started.rpcUrl });
  await adapter.deployStack();
}, 60_000);

afterAll(async () => {
  await provider?.destroy();
  chain?.kill('SIGKILL');
});

const tipAt = async (height: number): Promise<SecretRegistryTip> => {
  const block = await provider.send('eth_getBlockByNumber', [ethers.toQuantity(height), false]);
  return { height, hash: block.hash, stateRoot: block.stateRoot };
};
const provenAt = (tip: SecretRegistryTip, node: Pick<ethers.JsonRpcProvider, 'send'> = provider, depository = adapter.addresses.depository) =>
  (hashes: readonly string[]) => createProvenSecretReveals(node, CHAIN_ID, () => depository)(hashes, tip);
const unread = async (): Promise<never> => { throw new Error('TEST_SECRET_READ_UNEXPECTED'); };

const lockOf = (hashlock: string, timelock: bigint, senderIsLeft: boolean) => ({
  lockId: hashlock, hashlock, timelock, revealBeforeHeight: 1_000_000, amount: 60n, tokenId: 1, senderIsLeft,
  createdHeight: 1, createdTimestamp: 1_000,
});

const paymentClause = (hashlock: string, deadline: bigint, seed: string) => buildAccountProofBody({
  mempool: [],
  state: {
    deltas: new Map([[1, {
      tokenId: 1, collateral: 0n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n,
      leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    }]]),
    locks: new Map([[hashlock, lockOf(hashlock, deadline, true)]]),
    swapOffers: new Map(), pulls: new Map(), subcontracts: new Map(),
    watchSeed: `0x${seed.repeat(32)}`, disputeConfig: { leftResponseSeconds: 15, rightResponseSeconds: 15 },
  },
} as unknown as AccountReplica, adapter.addresses.clauseEvaluator).proofBodyStruct.transformers;

/** The Hub is the left side and pays 60 to the payee if the secret is public before the deadline. */
const settleOnChain = async (revealed: 'before the payment' | 'after the deadline' | 'never', seed: string) => {
  const [hub, payee] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()]
    .map(wallet => ({ wallet, entityId: generateLazyEntityId([wallet.address], 1n).toLowerCase() }))
    .sort((a, b) => (a.entityId < b.entityId ? -1 : 1));
  if (!hub || !payee) throw new Error('TEST_PARTIES_MISSING');
  await adapter.debugFundReserves(hub.entityId, 1, 1_000n);
  const secret = ethers.hexlify(ethers.randomBytes(32));
  const hashlock = hashHtlcSecret(secret).toLowerCase();
  const reveal = async () => (await adapter.depository.revealSecret(secret)).wait();
  if (revealed === 'before the payment') await reveal();
  await provider.send('evm_mine', []);
  const deadline = BigInt((await provider.getBlock('latest'))!.timestamp + 2_000) * 1_000n;
  const fromBlock = await provider.getBlockNumber() + 1;
  const finalize = await startShortfallDispute(
    adapter, CHAIN_ID, hub, payee, 0n, seed, 1n, 1n, paymentClause(hashlock, deadline, seed),
  );
  await provider.send('evm_increaseTime', [4_000]);
  await provider.send('evm_mine', []);
  if (revealed === 'after the deadline') await reveal();
  await finalize();
  const logs = await provider.getLogs({ address: adapter.addresses.depository, fromBlock });
  return { hub, payee, secret, hashlock, logs };
};

/** What the watcher of the Hub reads after the chain settled the dispute. */
const observedDispute = async (revealed: Parameters<typeof settleOnChain>[0], seed: string) => {
  const { hub, payee, secret, hashlock, logs } = await settleOnChain(revealed, seed);
  const env = createEmptyEnv(`early-reveal-${seed}`);
  env.quietRuntimeLogs = true;
  const signer = registerTestSigner(env, `early-reveal-${seed}`, '1').toLowerCase();
  const jurisdiction = {
    ...makeJurisdiction('early-reveal', CHAIN_ID, '21', '22'),
    depositoryAddress: adapter.addresses.depository, entityRegistryAddress: adapter.addresses.entityRegistry,
  };
  installJurisdictions(env, jurisdiction);
  const watcherReplica = env.state.jReplicas.get(jurisdiction.name)!;
  watcherReplica.contracts!.clauseEvaluator = adapter.addresses.clauseEvaluator;
  watcherReplica.entityRegistryDeploymentBlock = 1;
  const state = makeState(hub.entityId, signer, jurisdiction, payee.entityId);
  addReplica(env, state, signer);
  const head = await provider.getBlock('latest');
  if (!head?.hash) throw new Error('TEST_HEAD_MISSING');
  const tip = await tipAt(head.number);
  const { events } = await decodeAuthenticatedWatcherEvents({
    env, watcherReplica, logs, depositoryAddress: adapter.addresses.depository.toLowerCase(),
    entityRegistryAddress: adapter.addresses.entityRegistry.toLowerCase(), tokenByAddress: new Map(), trackedOwners: new Map(),
    observedThroughHeight: head.number, observedTipBlockHash: head.hash, observedHeadHeight: head.number, confirmationDepth: 0,
    readDisputeReferenceLogs: async () => { throw new Error('TEST_REFERENCE_READ_UNEXPECTED'); },
    secretRegistry: finalizedAt => createRpcSecretRegistry(provider, provenAt(tip), adapter.addresses.depository, 1, finalizedAt),
  });
  const event = events.find(({ name }) => name === 'DisputeFinalized');
  if (!event?.disputeFinalizationEvidence) throw new Error('TEST_FINALIZATION_MISSING');
  return { env, state, signer, jurisdiction, event, evidence: event.disputeFinalizationEvidence, payee, secret, hashlock };
};

type Observed = Awaited<ReturnType<typeof observedDispute>>;

/** The Hub forwarded the payment of PAYER to the payee, and its dispute with the payee is open. */
const forward = ({ state, event, payee, hashlock, jurisdiction, signer }: Observed, payerDeadline: bigint): void => {
  const accounts = openWritableEntityAccounts(state);
  accounts.set(PAYER, makeAccount(state.entityId, PAYER, {
    chainId: CHAIN_ID, depositoryAddress: jurisdiction.depositoryAddress,
  }));
  const payer = accounts.getForWrite(PAYER)!;
  markPeerSigned(payer);
  payer.state.locks = payer.state.locks.updated(hashlock, lockOf(hashlock, payerDeadline, PAYER < state.entityId));
  const account = accounts.getForWrite(payee.entityId)!;
  const body = event.args['finalProofbody'] as ProofBodyStruct;
  account.state.watchSeed = String(body.watchSeed);
  account.state.disputeConfig = { leftResponseSeconds: 15, rightResponseSeconds: 15 };
  account.status = 'disputed';
  account.activeDispute = {
    startedByLeft: false, initialProposerIsLeft: true, disputeTimeout: 1_700_000_123, disputeStartTimestamp: 1_700_000_000,
    initialProofbodyHash: hashProofBodyStruct(body), initialNonce: 1, finalizeQueued: false,
  } as NonNullable<AccountReplica['activeDispute']>;
  state.timestamp = 120_000;
  state.crontabState = initCrontab();
  state.leaderState = { view: 0, activeValidatorId: signer, changedAtHeight: 0 };
  state.paybook.entries.set(hashlock, {
    hashlock, tokenId: 1, amount: 60n, inboundEntity: PAYER, inboundLockId: hashlock, outboundEntity: payee.entityId,
    pendingFee: 2n, createdTimestamp: 1_000,
  });
};

const applyFinalization = async ({ env, state, event, jurisdiction, signer }: Observed, evidence: Observed['evidence']) => {
  const [jEvent] = rawEventToJEvents(event, state.entityId);
  if (!jEvent) throw new Error('TEST_J_EVENT_MISSING');
  return applyJEventRange(state, {
    from: signer, observedAt: event.blockNumber, blockNumber: event.blockNumber, blockHash: event.blockHash,
    transactionHash: event.transactionHash, jurisdictionRef: getJEventJurisdictionRef(jurisdiction), event: jEvent,
    disputeFinalizationEvidence: [evidence],
    disputeFinalizationEvidenceHash: canonicalDisputeFinalizationEvidenceHash([evidence]),
  }, env);
};

test('the Hub collects from the payer when the chain paid by a secret that was public before the payment', async () => {
  const dispute = await observedDispute('before the payment', 'b1');
  const { evidence, payee, secret, hashlock } = dispute;
  expect(await adapter.depository._reserves(payee.entityId, 1)).toBe(60n);
  expect(evidence.revealedSecrets).toEqual([secret]);
  forward(dispute, 10_000_000n);
  const { newState, accountTxs } = await applyFinalization(dispute, evidence);
  expect(accountTxs).toEqual([
    { accountId: PAYER, tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret } } },
  ]);
  expect(newState.paybook.entries.get(hashlock)).toMatchObject({ secret, secretAckPending: true });
  expect(newState.paybook.feesEarned).toBe(2n);
}, 60_000);

test('the Hub disputes the payer when the lock of the payer ended before the chain paid', async () => {
  const dispute = await observedDispute('before the payment', 'b2');
  const { env, evidence, signer, secret, hashlock } = dispute;
  forward(dispute, 100_000n);
  const { newState } = await applyFinalization(dispute, evidence);
  expect(newState.paybook.entries.get(hashlock)).toMatchObject({ secret, secretAckPending: true });
  const wake = await handleScheduledWakeEntityTx(newState, {
    type: 'scheduledWake',
    data: {
      version: 1, proposerSignerId: signer, dueAt: 120_000,
      jobs: [{ kind: 'hook', id: `htlc-secret-ack:${hashlock}`, dueAt: 120_000 }],
    },
  }, env, { bookIntentSlot: createBookIntentProgram().openSlot(), manualBroadcastInInput: false });
  expect((wake.approvedEntityTxs ?? []).map(({ type }) => type)).toEqual(['prepareDispute', 'j_broadcast']);
}, 60_000);

test.each([
  ['after the deadline', 'b3'], ['never', 'b4'],
] as const)('a secret published %s pays nobody and the payer gets the money back', async (revealed, seed) => {
  const dispute = await observedDispute(revealed, seed);
  const { evidence, payee, hashlock } = dispute;
  expect(await adapter.depository._reserves(payee.entityId, 1)).toBe(0n);
  expect(evidence.revealedSecrets).toEqual([]);
  forward(dispute, 10_000_000n);
  const { newState, accountTxs } = await applyFinalization(dispute, evidence);
  expect(accountTxs).toEqual([
    { accountId: PAYER, tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: 'downstream_error' } } },
  ]);
  expect(newState.paybook.entries.has(hashlock)).toBe(false);
}, 60_000);

test('nothing is asked of the payer whose Account was settled first', async () => {
  const dispute = await observedDispute('before the payment', 'b5');
  const { state, evidence, hashlock } = dispute;
  forward(dispute, 10_000_000n);
  const payer = openWritableEntityAccounts(state).getForWrite(PAYER)!;
  payer.state.locks = payer.state.locks.removed(hashlock);
  const intents = createBookIntentProgram();
  retireDisputedPaybookEntries(state, PAYER, [], intents.openSlot());
  applyBookIntentProgram(state, intents);
  const { accountTxs } = await applyFinalization(dispute, evidence);
  expect(accountTxs).toEqual([]);
}, 60_000);

test('evidence without the list, or with the secret of another payment, is refused', async () => {
  const dispute = await observedDispute('never', 'b6');
  forward(dispute, 10_000_000n);
  const { revealedSecrets: _, ...unread } = dispute.evidence;
  await expect(applyFinalization(dispute, unread)).rejects.toThrow('J_DISPUTE_FINALIZATION_SECRETS_UNREAD');
  await expect(applyFinalization(dispute, { ...unread, revealedSecrets: [ethers.id('another')] }))
    .rejects.toThrow('J_EVENT_DISPUTE_SECRET_FOREIGN');
}, 60_000);

test('a node that cannot show a timely reveal, or that is behind, is asked again later', async () => {
  const { event, hashlock } = await observedDispute('before the payment', 'b7');
  const { depository, clauseEvaluator } = adapter.addresses;
  const tip = await tipAt(event.blockNumber);
  const registry = createRpcSecretRegistry(provider, provenAt(tip), depository, 1, event.blockNumber);
  await expect(attachRevealedSecrets(event, clauseEvaluator, { ...registry, revealLogs: async () => [] }))
    .rejects.toThrow('J_DISPUTE_EVENT_SECRET_LOG_MISSING');
  // One log that nobody can read stops nothing.
  const [log] = await registry.revealLogs(hashlock, (await registry.revealedAt([hashlock])).get(hashlock)!);
  const broken = { topics: log!.topics, data: '0x12' };
  const withBroken = (logs: Awaited<ReturnType<typeof registry.revealLogs>>) => attachRevealedSecrets(event, clauseEvaluator, { ...registry, revealLogs: async () => logs });
  await expect(withBroken([broken])).rejects.toThrow('J_DISPUTE_EVENT_SECRET_LOG_MISSING');
  expect((await withBroken([broken, log!])).disputeFinalizationEvidence?.revealedSecrets).toHaveLength(1);
  await expect(provenAt({ ...tip, height: event.blockNumber + 5 })([hashlock])).rejects.toThrow();
  // The words of a node are not trusted either: a refused read never stops the Hub.
  const revealedAt = async (): Promise<never> => {
    throw ethers.makeError('could not coalesce error', 'UNKNOWN_ERROR', { error: { code: 3, message: 'execution reverted' } });
  };
  const refused = await attachRevealedSecrets(event, clauseEvaluator, { ...registry, revealedAt }).then(() => null, (error: unknown) => error);
  expect(isTransientRpcUnavailableError(refused)).toBe(true);
}, 60_000);

test('only the state of the finalization or of its descendant says that a secret was never published', async () => {
  const { hashlock, logs } = await settleOnChain('before the payment', 'b9');
  const height = logs.at(-1)!.blockNumber;
  const tip = await tipAt(height);
  const known = await adapter.depository.secretReveals(hashlock);
  // A block of the same height without the reveal, as another branch has it.
  const other = await tipAt(1);
  const branch = { send: async (method: string, params: unknown[]) =>
    provider.send(method, method === 'eth_getProof' ? [params[0], params[1], '0x1'] : params) } as Pick<ethers.JsonRpcProvider, 'send'>;
  await expect(provenAt(tip, branch)([hashlock])).rejects.toThrow('STATE_PROOF_');
  await expect(provenAt(tip, provider, ethers.Wallet.createRandom().address)([hashlock])).rejects.toThrow('J_SECRET_REGISTRY_CONTRACT_MISSING');
  // A node that dropped the old state proves its newest one, if that state records the finalized block.
  const pruned = { send: async (method: string, params: unknown[]) => {
    if (method === 'eth_getProof' && params[2] === ethers.toQuantity(height)) throw new Error('missing trie node');
    return provider.send(method, params);
  } } as Pick<ethers.JsonRpcProvider, 'send'>;
  await expect(provenAt(tip, pruned)([hashlock])).rejects.toThrow('missing trie node');
  await provider.send('hardhat_mine', ['0x50']);
  expect(await provenAt(tip, pruned)([hashlock])).toEqual(new Map([[hashlock, known]]));
  await expect(provenAt({ ...tip, hash: other.hash }, pruned)([hashlock])).rejects.toThrow('HISTORY_HASH_MISMATCH');
  // A wrong proof is an answer, not a missing state, so nothing newer replaces it.
  await expect(provenAt(tip, branch)([hashlock])).rejects.toThrow('STATE_PROOF_');
}, 60_000);

test('the search covers every block of the second in which the secret was published', async () => {
  const times = [0, 10, 20, 50, 50, 50, 70, 90];
  const asked: number[][] = [];
  const registry = createRpcSecretRegistry({
    getBlock: async (height: number) => ({ timestamp: times[height] }),
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) => {
      asked.push([fromBlock, toBlock]);
      return [];
    },
  } as unknown as Parameters<typeof createRpcSecretRegistry>[0], unread, adapter.addresses.depository, 1, 7);
  for (const second of [10n, 50n, 90n, 60n]) await registry.revealLogs(ethers.ZeroHash, second);
  expect(asked).toEqual([[1, 1], [3, 5], [7, 7]]);
});

test('on TRON an answer counts only from a solidified block that the node knows, at or after the finalization', async () => {
  const { hashlock } = await settleOnChain('before the payment', 'b8');
  const known = await adapter.depository.secretReveals(hashlock);
  const head = 100_000;
  let answeredAt = head;
  const idOf = (height: number) => height.toString(16).padStart(16, '0') + ethers.id(`block ${height}`).slice(2, 50);
  const headerOf = (height: number) => Response.json(height > head ? {} : {
    blockID: idOf(height), block_header: { raw_data: { number: height, timestamp: 1_700_000_000_000 } },
  });
  const solidity = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/walletsolidity/getnowblock') return headerOf(head);
    const call = await request.json() as { num: number; contract_address: string; function_selector: string; parameter: string };
    if (path === '/walletsolidity/getblockbynum') return headerOf(call.num);
    const constant = await provider.call({
      to: `0x${call.contract_address.slice(2)}`, data: ethers.id(call.function_selector).slice(0, 10) + call.parameter,
    });
    return Response.json({
      result: { result: true }, constant_result: [constant.slice(2)],
      transaction: { raw_data: {
        ref_block_bytes: (answeredAt & 0xffff).toString(16).padStart(4, '0'), ref_block_hash: idOf(answeredAt).slice(16, 32),
      } },
    });
  } });
  try {
    const read = createTronSecretReveals({
      mode: 'tron', chainId: CHAIN_ID, tronSolidityHost: `http://127.0.0.1:${solidity.port}`,
    }, () => adapter.addresses.depository);
    const from = (finalizedAt: number) => read([hashlock], { height: finalizedAt, hash: `0x${idOf(finalizedAt)}`, stateRoot: null });
    const answer = new Map([[hashlock, known]]);
    expect(await from(head)).toEqual(answer);
    answeredAt = head - 1;
    expect(await from(head - 1)).toEqual(answer);
    await expect(from(head)).rejects.toThrow('J_SECRET_REGISTRY_BEHIND');
    // 16 bits of a height repeat after two days: without the hash this old block passes for one that is not made yet.
    answeredAt = 60_000;
    await expect(from(head)).rejects.toThrow('TRON_AUTHORITY');
    // And this one passes for a block that the node has.
    answeredAt = head - 0x10000;
    await expect(from(head)).rejects.toThrow('TRON_SECRET_REVEAL_BLOCK_UNKNOWN');
  } finally {
    await solidity.stop(true);
  }
}, 60_000);
