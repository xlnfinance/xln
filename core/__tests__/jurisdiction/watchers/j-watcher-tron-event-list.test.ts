import { afterEach, expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { Depository__factory, EntityRegistry__factory } from '../../../../jurisdictions/typechain-types';
import { createRpcChainIo } from '../../../jurisdiction/adapter/rpc/rpc-chain-io';
import { createRpcWatcherController } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-controller';
import { receiptProfile } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-ingress';
import type { RpcWatcherServices } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-types';
import { isTransientRpcUnavailableError } from '../../../jurisdiction/adapter/rpc-public';
import type { JAdapterConfig } from '../../../jurisdiction/adapter/types';
import { buildLocalJPrefixAttestation } from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { recordValidatorJHistory } from '../../../jurisdiction/machine/local-history';
import { createJurisdictionConfig } from '../../../scenarios/harness/boot';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';
import { TRON_CHAIN_ID, TRON_DEPOSITORY, startCountingTronNode } from '../../helpers/jurisdiction/counting-tron-node';
import { createTestJReplica } from '../../helpers/j-replica';

const ENTITY_REGISTRY = `0x${'ee'.repeat(20)}`;
const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** The real watcher and the real TRON transport against a counting node, for one Entity that has read up to block 100. */
const startWatcher = async (events: number[], head: number, watcherReads?: 'every-block', signers = ['1']) => {
  const { env, replica } = createEntityProposalFixture('tron-event-list', BigInt(signers.length), signers).createValidator('1');
  const node = startCountingTronNode({ events, head, entityId: replica.entityId });
  env.scenarioMode = true;
  const watcher = createTestJReplica({ name: 'tron', chainId: TRON_CHAIN_ID, blockNumber: 100n, entityRegistryDeploymentBlock: 1,
    contracts: { depository: TRON_DEPOSITORY, entityRegistry: ENTITY_REGISTRY } });
  watcher.watcherReceiptCommitment = 'tron-rpc-attested';
  if (watcherReads) watcher.watcherReads = watcherReads;
  env.state.jReplicas.set(watcher.name, watcher);
  replica.state.config.jurisdiction = createJurisdictionConfig(watcher.name, TRON_DEPOSITORY, ENTITY_REGISTRY, node.host, TRON_CHAIN_ID);
  const jurisdictionRef = `stack:${TRON_CHAIN_ID}:${TRON_DEPOSITORY}`;
  replica.state.lastFinalizedJHeight = 100;
  replica.state.jHistoryFinality = { jurisdictionRef, baseHeight: 0, finalizedThroughHeight: 100, tipBlockHash: node.idOf(100),
    eventHistoryRoot: ethers.ZeroHash, proposerSignerId: replica.signerId, proposerSignature: '0x', entityHeight: 1 };
  env.state.eReplicas.set(`${replica.entityId}:${replica.signerId}`, replica);

  const config: JAdapterConfig = { mode: 'tron', chainId: TRON_CHAIN_ID, rpcUrl: `${node.host}/jsonrpc`, tronFullHost: node.host };
  const provider = new ethers.JsonRpcProvider(config.rpcUrl, TRON_CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 });
  const io = createRpcChainIo(config, provider, new ethers.VoidSigner(ethers.ZeroAddress, provider));
  const boot = () => createRpcWatcherController({
    provider, mode: 'tron', chainId: TRON_CHAIN_ID, rpcUrl: `${node.host}/jsonrpc`,
    depositoryAddress: TRON_DEPOSITORY, entityRegistryAddress: ENTITY_REGISTRY,
    getDepository: () => Depository__factory.connect(TRON_DEPOSITORY, provider),
    getEntityRegistry: () => EntityRegistry__factory.connect(ENTITY_REGISTRY, provider),
    getLiveDepositoryAddress: async () => TRON_DEPOSITORY, getLiveEntityRegistryAddress: async () => ENTITY_REGISTRY,
    assertStackBindingVerified() {}, readCurrentBlockNumber: io.readCurrentBlockNumber, readSafeBlockNumber: io.readSafeBlockNumber,
    readTokenRegistry: async () => [], readBlockHeaders: io.readBlockHeaders, sendAuthenticatedBatch: io.sendAuthenticatedBatch,
    logPageWidths: new Map(), resolveFinalityDepth: io.resolveFinalityDepth, isTransientRpcUnavailable: isTransientRpcUnavailableError,
  });
  let controller = boot();
  controller.startWatching(env);
  cleanups.push(() => controller.stopWatchingAndWait(), () => provider.destroy(), () => node.close());

  const heights: number[] = [];
  /** One poll, then what the Runtime does with its input: the seat records the observed ranges. Returns the read height. */
  const poll = async (): Promise<number> => {
    await controller.pollNow();
    for (const tx of env.runtimeMempool?.runtimeTxs ?? []) {
      if (tx.type !== 'observeJRange') continue;
      heights.push(...tx.data.blocks.map(block => block.jHeight));
      replica.jHistory = recordValidatorJHistory(replica.jHistory, tx.data, replica.state);
    }
    env.runtimeMempool = { runtimeTxs: [], entityInputs: [] };
    return replica.jHistory?.contiguousThroughHeight ?? 100;
  };
  const restart = async (): Promise<void> => {
    await controller.stopWatchingAndWait();
    controller = boot();
    controller.startWatching(env);
  };
  return { env, replica, node, poll, restart, heights };
};

const pollUntil = async (poll: () => Promise<number>, height: number): Promise<number> => {
  for (let polls = 1; polls <= 20; polls += 1) if (await poll() === height) return polls;
  throw new Error(`NOT_REACHED:${height}`);
};

test('a gap of 200,000 blocks with five events costs the pages of the list and the five blocks', async () => {
  const events = [150, 80_000, 80_001, 150_000, 200_050];
  const { node, poll, heights } = await startWatcher(events, 200_100);
  expect(await pollUntil(poll, 200_100)).toBeLessThanOrEqual(2);
  expect(heights).toEqual(events);
  expect(node.byMethod['eth_getBlockReceipts']).toBe(5);
  expect(node.requests).toBeLessThan(400);
});

test('many events arrive in bounded steps, each once and in order', async () => {
  const events = Array.from({ length: 600 }, (_, index) => 1_000 + index * 7);
  const { node, poll, heights } = await startWatcher(events, 20_000);
  expect(await poll()).toBe(events[256]! - 1);
  expect(await poll()).toBe(events[512]! - 1);
  await pollUntil(poll, 20_000);
  expect(heights).toEqual(events);
  expect(node.byMethod['eth_getBlockReceipts']).toBe(600);
});

test.each([5_000, Number.POSITIVE_INFINITY])('the logs listed for a crowded gap grow with the gap and not with its square, at a limit of %d blocks', async maxRange => {
  const events = Array.from({ length: 3_000 }, (_, index) => 1_000 + index * 7);
  const { node, poll, heights } = await startWatcher(events, 25_000);
  node.maxRange = maxRange;
  await pollUntil(poll, 25_000);
  expect(heights).toEqual(events);
  // Each step after a cut one asks for twice what the cut one covered. Listing the whole rest again would be 19,000.
  expect(node.listedLogs).toBeLessThanOrEqual(3 * events.length);
}, 30_000);

test.each([
  ['a throttle', 429],
  ['an outage', 502],
])('%s in the middle of a gap moves nothing, and the next reading loses nothing', async (_name, status) => {
  const events = [150, 9_000, 18_000];
  const { node, poll, heights } = await startWatcher(events, 20_000);
  node.intercept = ({ method, params }) =>
    method === 'eth_getLogs' && Number((params[0] as { fromBlock: string }).fromBlock) > 9_500 ? new Response('no', { status }) : null;
  expect(await poll()).toBe(100);
  expect(heights).toEqual([]);
  node.intercept = () => null;
  await pollUntil(poll, 20_000);
  expect(heights).toEqual(events);
});

test.each([
  ['receipts without a listed event', (receipts: { logs: unknown[] }[]) => receipts.map(receipt => ({ ...receipt, logs: [] }))],
  ['a block without its receipts', () => []],
])('%s are read again and never skipped', async (_name, cut) => {
  const { node, poll, heights } = await startWatcher([150, 9_000], 20_000);
  node.intercept = ({ id, method }, answer) => method === 'eth_getBlockReceipts'
    ? Response.json({ jsonrpc: '2.0', id, result: cut(answer as { logs: unknown[] }[]) }) : null;
  expect(await poll()).toBe(100);
  expect(heights).toEqual([]);
  node.intercept = () => null;
  await pollUntil(poll, 20_000);
  expect(heights).toEqual([150, 9_000]);
});

test('a restart in the middle of a gap goes on after the last covered block', async () => {
  const events = Array.from({ length: 300 }, (_, index) => 1_000 + index * 7);
  const { replica, poll, restart } = await startWatcher(events, 20_000);
  expect(await poll()).toBe(events[256]! - 1);
  await restart();
  await pollUntil(poll, 20_000);
  // Blocks above the certified height may be observed twice. The history of the seat holds each of them once.
  expect([...replica.jHistory!.eventBlocks.keys()]).toEqual(events);
});

test('a block that is replaced while the step is read fails the step', async () => {
  const { node, poll, heights } = await startWatcher([150, 9_000], 20_000);
  node.intercept = ({ method }) => {
    if (method === 'eth_getBlockReceipts') node.forkedFrom = 9_000;
    return null;
  };
  expect(await poll()).toBe(100);
  expect(heights).toEqual([]);
});

test('a watcher that reads every block asks for each of them and finds the same events', async () => {
  const events = [150, 400, 401, 1_500];
  const { node, poll, heights } = await startWatcher(events, 1_600, 'every-block');
  expect(await poll()).toBe(355);
  await pollUntil(poll, 1_600);
  expect(heights).toEqual(events);
  expect(node.byMethod['eth_getBlockReceipts']).toBe(1_500);
});

test('seats of one board sign the same prefix, whichever way each of them reads', async () => {
  const claims = await Promise.all(([undefined, 'every-block'] as const).map(async watcherReads => {
    const { env, replica, poll } = await startWatcher([150, 400, 401], 1_230, watcherReads, ['1', '2']);
    await pollUntil(poll, 1_230);
    return buildLocalJPrefixAttestation(env, replica, replica.jHistory!);
  }));
  expect(claims[0]).toMatchObject({ scannedThroughHeight: 1_230, firstHash: expect.any(String), successorHash: expect.any(String),
    heartbeatHash: expect.any(String), checkpointHash: expect.any(String) });
  expect(claims[1]).toEqual(claims[0]!);
});

test('an EVM jurisdiction has the same choice', () => {
  const watcher = createTestJReplica({ name: 'evm', chainId: 1 });
  const services = { chainId: 1, mode: 'rpc', rpcUrl: 'http://127.0.0.1:8545' } as RpcWatcherServices;
  const profile = () => receiptProfile(services, watcher, 200, undefined, { checkpoints: () => [], widths: new Map() });
  expect(profile().indexedEvents).toBeDefined();
  watcher.watcherReads = 'every-block';
  expect(profile()).toEqual({ chainId: 1, commitment: 'ethereum-trie' });
});
