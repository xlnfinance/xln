import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';

import { JURISDICTION } from '../../../../config/constants';
import { createEmptyEnv, processRuntime } from '../../../../runtime';
import { safeStringify } from '../../../../protocol/serialization';
import { deriveSignerAddressSync, getSignerPrivateKey } from '../../../../account/crypto';
import { encodeSingleSignerBoard, generateLazyEntityId, hashBoard } from '../../../../entity/factory';
import { createJAdapter, createXlnJsonRpcProvider, type JAdapter } from '../../../../jurisdiction/adapter';
import { getJWatcherDrainStatus } from '../../../../jurisdiction/adapter/operations/backlog-drain-status';
import { getWatcherStartBlock } from '../../../../jurisdiction/adapter/watcher';
import { bindScenarioJReplica, createJReplica, createJurisdictionConfig } from '../../../../scenarios/harness/boot';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardHash,
} from '../../../../jurisdiction/machine/board-registry';
import { getJHistoryRegistrationBaseHeight } from '../../../../jurisdiction/machine/history-consensus';
import {
  commitRuntimeInput,
  ensureSignerKeysFromSeed,
  processJEvents,
  setScenarioStorageEnabled,
} from '../../../../scenarios/harness/helpers';
import {
  buildCanonicalEntityReplicaSnapshot,
  buildDurableRuntimeMachineSnapshot,
  restoreDurableRuntimeSnapshot,
} from '../../../../node/storage/wal/snapshot';
import { attachLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import { createTestEntityImportRuntimeTx } from '../../../../qa/entity-creation-fixture';
import { cleanupTestProcesses, spawnTestProcess } from '../../../helpers/process/test-process';
import { reservePort } from '../../../helpers/process/free-port';

const CHAIN_ID = 31_337;
const RUNTIME_SEED = 'j-watcher-backlog-drain';
const SIGNER_ID = deriveSignerAddressSync(RUNTIME_SEED, '2').toLowerCase();
const LATE_SIGNER_ID = deriveSignerAddressSync(RUNTIME_SEED, '3').toLowerCase();
const TOKEN_ID = 1;
const RESERVE_AMOUNT = 123_456n;

const singleSignerEncodedBoard = (privateKey: Uint8Array): string =>
  encodeSingleSignerBoard(new ethers.Wallet(ethers.hexlify(privateKey)).address);

type ManagedAnvil = {
  rpcUrl: string;
  output: string;
};

type RpcGateControl = {
  entered: Promise<void>;
  release(): void;
};

type RpcGateProxy = {
  rpcUrl: string;
  armBlockNumberGate(): RpcGateControl;
  armHeaderBatchGate(status?: 429 | 'missing-header'): RpcGateControl;
  takeHeaderBlocks(): number[];
  takeReadCounts(): { headers: number; ranges: number; receipts: number };
  waitForHeaderBlockCount(count: number): Promise<void>;
  /** Heights every sparse canonical audit batch must contain; such batches stay out of range gates and counts. */
  setAuthorityAuditHeights(heights: readonly number[] | null): void;
  takeAuthorityAuditBatchCount(): number;
  close(): Promise<void>;
};

let managedAnvil: ManagedAnvil | null = null;
let anvilTmpRoot: string | null = null;
let adapter: JAdapter | null = null;
let rpcProxy: RpcGateProxy | null = null;

const waitForRpc = async (managed: ManagedAnvil): Promise<void> => {
  const provider = createXlnJsonRpcProvider(managed.rpcUrl);
  let lastError = 'not ready';
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const network = await provider.getNetwork();
      if (network.chainId === BigInt(CHAIN_ID)) {
        await provider.destroy();
        return;
      }
      lastError = `chainId=${network.chainId.toString()}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await Bun.sleep(50);
  }
  await provider.destroy();
  throw new Error(`J_WATCHER_BACKLOG_RPC_NOT_READY:${lastError}\nanvil=${managed.output}`);
};

const startAnvil = async (): Promise<ManagedAnvil> => {
  const port = await reservePort();
  const tmpRoot = await mkdtemp(join(tmpdir(), 'xln-j-watcher-backlog-'));
  anvilTmpRoot = tmpRoot;
  const child = spawnTestProcess(
    'anvil',
    [
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--chain-id',
      String(CHAIN_ID),
      '--block-gas-limit',
      '60000000',
      '--prune-history',
      '1024',
      '--silent',
      '--state',
      join(tmpRoot, 'state.json'),
      '--cache-path',
      tmpRoot,
    ],
    { env: { ...process.env, TMPDIR: tmpRoot } },
  );
  const managed: ManagedAnvil = {
    rpcUrl: `http://127.0.0.1:${port}`,
    output: '',
  };
  // Anvil emits RPC/mining logs even with --silent. An unread stdout pipe
  // fills during the long backlog and blocks the actual mining RPC forever.
  const captureOutput = (chunk: Buffer): void => {
    managed.output += chunk.toString();
  };
  child.stderr.on('data', captureOutput);
  child.stdout.on('data', captureOutput);
  await waitForRpc(managed);
  return managed;
};

const startRpcGateProxy = (upstreamUrl: string): RpcGateProxy => {
  let armedGate: { target: 'block-number' | 'headers'; status?: 429 | 'missing-header' } | null = null;
  let enteredResolve: (() => void) | null = null;
  let releasePromise: Promise<void> | null = null;
  let releaseResolve: (() => void) | null = null;
  const headerBlocks: number[] = [];
  let counts = { headers: 0, ranges: 0, receipts: 0 };
  let authorityAuditHeights: ReadonlySet<number> | null = null;
  let authorityAuditBatchCount = 0;
  const armGate =(target: 'block-number' | 'headers', status?: 429 | 'missing-header'): RpcGateControl => {
    if (armedGate || releasePromise) throw new Error('J_WATCHER_RPC_GATE_ALREADY_ARMED');
    armedGate = { target, ...(status === undefined ? {} : { status }) };
    const entered = new Promise<void>(resolve => {
      enteredResolve = resolve;
    });
    releasePromise = new Promise<void>(resolve => {
      releaseResolve = resolve;
    });
    return {
      entered,
      release() {
        const resolve = releaseResolve;
        if (!resolve) throw new Error('J_WATCHER_RPC_GATE_NOT_ARMED');
        armedGate = null;
        releaseResolve = null;
        releasePromise = null;
        enteredResolve = null;
        resolve();
      },
    };
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      type RpcCall = { id: number; method?: string; params?: unknown[] };
      const payload = JSON.parse(body) as RpcCall | RpcCall[];
      const methods = Array.isArray(payload) ? payload.map(entry => entry.method) : [payload.method];
      for (const method of methods) {
        if (method === 'eth_getBlockByNumber') counts.headers++;
        if (method === 'eth_getLogs') counts.ranges++;
        if (method === 'eth_getBlockReceipts') counts.receipts++;
      }
      let headerBatch =
        Array.isArray(payload) && payload.length > 1 && payload.every(entry => entry.method === 'eth_getBlockByNumber');
      if (headerBatch && Array.isArray(payload)) {
        const heights = payload.map(entry => {
          const height = entry.params?.[0];
          if (typeof height !== 'string' || !/^0x[0-9a-f]+$/i.test(height)) {
            throw new Error('J_WATCHER_RPC_HEADER_HEIGHT_INVALID');
          }
          return Number(BigInt(height));
        });
        const required = authorityAuditHeights;
        const distinct = [...new Set(heights)].sort((left, right) => left - right);
        const contiguous = (distinct.at(-1) ?? 0) - (distinct[0] ?? 0) === distinct.length - 1;
        if (required && !contiguous && [...required].every(height => distinct.includes(height))) {
          // The canonical audit reads the head, every authority evidence height
          // and the local committed tips in one sparse batch before the range
          // scan, whose pages are contiguous. Forward it unchanged and count it
          // apart from the scanned range.
          authorityAuditBatchCount += 1;
          headerBatch = false;
        } else {
          headerBlocks.push(...heights);
        }
      }
      const gate = armedGate;
      if (gate && (gate.target === 'headers' ? headerBatch : methods.includes('eth_blockNumber'))) {
        armedGate = null;
        enteredResolve?.();
        if (!releasePromise) throw new Error('J_WATCHER_RPC_GATE_RELEASE_MISSING');
        await releasePromise;
        if (gate.status === 429) return new Response('Too Many Requests', { status: 429 });
        if (gate.status === 'missing-header' && Array.isArray(payload)) {
          return Response.json(
            payload.map(entry => ({
              jsonrpc: '2.0',
              id: entry.id,
              error: { code: -32000, message: `block not found with number ${entry.params?.[0]}` },
            })),
          );
        }
      }
      return await fetch(upstreamUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    },
  });
  return {
    rpcUrl: `http://127.0.0.1:${server.port}`,
    armBlockNumberGate: () => armGate('block-number'),
    armHeaderBatchGate: status => armGate('headers', status),
    takeHeaderBlocks: () => headerBlocks.splice(0),
    takeReadCounts() {
      const observed = counts;
      counts = { headers: 0, ranges: 0, receipts: 0 };
      return observed;
    },
    async waitForHeaderBlockCount(count: number): Promise<void> {
      const deadline = performance.now() + 5_000;
      while (headerBlocks.length < count) {
        if (performance.now() > deadline) {
          throw new Error(
            `J_WATCHER_RPC_HEADER_COUNT_NOT_REACHED:${headerBlocks.length}/${count}:${headerBlocks.slice(0, 16).join(',')}`,
          );
        }
        await Bun.sleep(5);
      }
    },
    setAuthorityAuditHeights(heights) {
      authorityAuditHeights = heights ? new Set(heights) : null;
    },
    takeAuthorityAuditBatchCount() {
      const count = authorityAuditBatchCount;
      authorityAuditBatchCount = 0;
      return count;
    },
    async close(): Promise<void> {
      await server.stop(true);
    },
  };
};

afterEach(async () => {
  const cleanupErrors: unknown[] = [];
  try {
    if (adapter) await adapter.close();
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    if (rpcProxy) await rpcProxy.close();
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    await cleanupTestProcesses();
    if (anvilTmpRoot) await rm(anvilTmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    cleanupErrors.push(error);
  }
  adapter = null;
  rpcProxy = null;
  managedAnvil = null;
  anvilTmpRoot = null;
  if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'J_WATCHER_BACKLOG_CLEANUP_FAILED');
});

describe('RPC J-watcher backlog drain', () => {
  test.each([
    {
      name: 'delivers an authenticated event beyond 4096 historical blocks before returning',
      backlogBlocks: 4700,
      pressure: false,
    },
    {
      name: 'retains RPC pressure and recovers authenticated progress below the checkpoint interval',
      backlogBlocks: 1200,
      pressure: true,
    },
  ])(
    '$name',
    async ({ backlogBlocks, pressure }) => {
      managedAnvil = await startAnvil();
      rpcProxy = startRpcGateProxy(managedAnvil.rpcUrl);
      adapter = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: rpcProxy.rpcUrl, watchPollMs: 100 });
      await adapter.deployStack();

      const env = createEmptyEnv(RUNTIME_SEED);
      env.scenarioMode = true;
      env.state.timestamp = 1;
      setScenarioStorageEnabled(env, false);
      ensureSignerKeysFromSeed(env, ['2', '3'], RUNTIME_SEED);

      const jurisdictionName = 'Backlog Drain';
      const jReplica = createJReplica(env, jurisdictionName, adapter.addresses.depository);
      jReplica.contracts = { ...jReplica.contracts, depository: adapter.addresses.depository };
      jReplica.contracts = { ...jReplica.contracts, entityRegistry: adapter.addresses.entityRegistry };
      jReplica.chainId = CHAIN_ID;
      jReplica.watcherConfirmationDepth = 0;
      // Compare two independently transported indexes against one real chain.
      jReplica.rpcs = pressure ? [managedAnvil.rpcUrl] : [rpcProxy.rpcUrl, managedAnvil.rpcUrl];
      if (!pressure) jReplica.watcherLogQuorum = 2;
      jReplica.contracts = { ...adapter.addresses };
      attachLiveJAdapter(env, jurisdictionName, adapter);
      adapter.startWatching(env);

      const jurisdiction = createJurisdictionConfig(
        jurisdictionName,
        adapter.addresses.depository,
        adapter.addresses.entityRegistry,
        managedAnvil.rpcUrl,
        CHAIN_ID,
      );
      const signerPrivateKey = getSignerPrivateKey(env, SIGNER_ID);
      const registeredEncodedBoard = singleSignerEncodedBoard(signerPrivateKey);
      const registeredBoardHash = hashBoard(registeredEncodedBoard);
      const nextEntityNumber = await adapter.entityRegistry.nextNumber();
      const registerReceipt = await (
        await adapter.entityRegistry.registerNumberedEntitiesBatch([registeredEncodedBoard])
      ).wait();
      if (!registerReceipt || registerReceipt.status !== 1) {
        throw new Error('J_WATCHER_BACKLOG_ENTITY_REGISTRATION_FAILED');
      }
      const registeredEntityId = ethers.zeroPadValue(ethers.toBeHex(nextEntityNumber), 32).toLowerCase();
      // A fresh lazy import starts from a storage anchor at the tip, so this
      // backlog uses the full-history path of a registered numbered Entity:
      // the watcher authenticates its EntityRegistered receipt, then the
      // replica is imported with that receipt block, as the numbered intent does.
      await processJEvents(env);
      const entityId = registeredEntityId;
      await commitRuntimeInput(env, {
        runtimeTxs: [
          createTestEntityImportRuntimeTx(env, {
            entityId,
            signerId: SIGNER_ID,
            data: {
              isProposer: true,
              config: {
                mode: 'proposer-based',
                threshold: 1n,
                validators: [SIGNER_ID],
                shares: { [SIGNER_ID]: 1n },
                jurisdiction: { ...jurisdiction, registrationBlock: registerReceipt.blockNumber },
              },
            },
          }),
        ],
        entityInputs: [],
      });

      const provider = adapter.provider as ethers.JsonRpcProvider;
      await provider.send('anvil_mine', [ethers.toQuantity(backlogBlocks)]);
      const inbox = adapter.followEntity?.(entityId);
      const otherInbox = adapter.followEntity?.(`0x${'ac'.repeat(32)}`);
      const receiptEvents = await adapter.debugFundReserves(entityId, TOKEN_ID, RESERVE_AMOUNT);
      const reserveEvent = receiptEvents.find(event => event.name === 'ReserveUpdated');
      expect(Number(reserveEvent?.blockNumber ?? 0)).toBeGreaterThan(backlogBlocks);

      rpcProxy.takeReadCounts();
      const pollWatcher = adapter.pollNow?.bind(adapter);
      const readScanProgress = adapter.getWatcherScanProgress?.bind(adapter);
      if (!pollWatcher || !readScanProgress) throw new Error('J_WATCHER_BACKLOG_POLL_API_MISSING');
      const isWatching = adapter.isWatching.bind(adapter);
      const takeHeaderBlocks = rpcProxy.takeHeaderBlocks;
      const waitForGate = async (stage: string, gate: RpcGateControl, poll?: Promise<void>): Promise<void> => {
        let timer: ReturnType<typeof setTimeout>;
        const deadline = new Promise<{ status: 'timed-out' }>(resolve => {
          timer = setTimeout(() => resolve({ status: 'timed-out' }), 5_000);
        });
        const result = await Promise.race([
          gate.entered.then(() => ({ status: 'entered' }) as const),
          ...(poll
            ? [
                poll.then(
                  () => ({ status: 'resolved' }) as const,
                  (error: unknown) => ({ status: 'rejected', error }) as const,
                ),
              ]
            : []),
          deadline,
        ]).finally(() => clearTimeout(timer));
        if (result.status === 'entered') return;
        gate.release();
        throw new Error(
          `J_WATCHER_BACKLOG_GATE_NOT_REACHED:${stage}:${safeStringify({
            poll: result.status,
            scan: readScanProgress(),
            isWatching: isWatching(),
            headerBlocks: takeHeaderBlocks(),
          })}`,
          result.status === 'rejected' ? { cause: result.error } : undefined,
        );
      };
      if (pressure) {
        const fromBlock = getWatcherStartBlock(env, adapter.addresses.depository, CHAIN_ID);
        const failureState = () =>
          structuredClone({
            scan: readScanProgress(),
            jurisdictionHeight: env.state.jReplicas.get(jurisdictionName)?.blockNumber,
            finalizedHeight: env.state.eReplicas.get(`${entityId}:${SIGNER_ID}`)?.state.lastFinalizedJHeight,
            reserve: env.state.eReplicas.get(`${entityId}:${SIGNER_ID}`)?.state.reserves.get(TOKEN_ID),
            mempool: env.runtimeMempool,
          });
        const beforeFailures = failureState();
        const safeTip = await provider.getBlockNumber();
        // The registered Entity's watcher-authenticated registration evidence
        // is re-audited with the head before the range scan. Account for that
        // exact sparse batch apart from the gated, exactly counted range.
        const authorityEvidence = [...(env.infrastructure?.certifiedRegistrationEvidence?.values() ?? [])].filter(
          candidate => candidate.entityId === entityId,
        );
        expect(authorityEvidence).toHaveLength(1);
        rpcProxy.setAuthorityAuditHeights([
          safeTip,
          ...authorityEvidence.flatMap(candidate => [candidate.activationHeight, candidate.observedThroughHeight]),
        ]);
        rpcProxy.takeAuthorityAuditBatchCount();
        rpcProxy.takeHeaderBlocks();
        // The first failure read the whole range, and each failure halves the
        // range actually read.
        // Refill every free slot while one chunk is held, then drain every
        // in-flight sibling without committing any partial range or state.
        let window: number = JURISDICTION.J_WATCHER_MAX_BLOCKS_PER_POLL;
        for (let failure = 0; failure < 3; failure += 1) {
          const readBlocks = Math.min(window, safeTip - fromBlock + 1);
          const missingHeaderGate = rpcProxy.armHeaderBatchGate('missing-header');
          const missingHeaderPoll = pollWatcher();
          await waitForGate(`missing-header-${readBlocks}`, missingHeaderGate, missingHeaderPoll);
          await rpcProxy.waitForHeaderBlockCount(2);
          missingHeaderGate.release();
          await missingHeaderPoll;
          expect(failureState()).toEqual(beforeFailures);
          expect(adapter.isWatching()).toBe(true);
          expect(rpcProxy.takeHeaderBlocks().sort((left, right) => left - right)).toEqual(
            [Math.max(1, fromBlock - 1), fromBlock + readBlocks - 1],
          );
          window = Math.floor(readBlocks / 2);
        }

        const timeoutGate = rpcProxy.armHeaderBatchGate();
        const retryStartedAt = performance.now();
        const timedOutPoll = pollWatcher();
        const joinedTimedOutPoll = pollWatcher();
        await waitForGate('timeout', timeoutGate, timedOutPoll);
        try {
          // A manual drain shares transport cooldown with the automatic timer.
          // A not-yet-available header uses the same cooldown as other RPC pressure.
          expect(performance.now() - retryStartedAt).toBeGreaterThanOrEqual(900);
          // Let the real HTTP batch deadline abort the held request; no fake clock.
          await Promise.all([timedOutPoll, joinedTimedOutPoll]);
        } finally {
          timeoutGate.release();
        }
        expect(failureState()).toEqual(beforeFailures);
        expect(adapter.isWatching()).toBe(true);
        // The retry still begins at block 1, which has no preceding anchor.
        expect(rpcProxy.takeHeaderBlocks()).toHaveLength(2);

        // All four failures halve the actual poll; the recovered page stays
        // below the liveness interval. Every successful response is forwarded
        // from Anvil, including the fence.
        const recoveredWindow = Math.floor(window / 2);
        expect(recoveredWindow).toBeLessThan(JURISDICTION.JBLOCK_LIVENESS_INTERVAL);
        await pollWatcher();
        const readHeights = [...new Set(rpcProxy.takeHeaderBlocks())].sort((left, right) => left - right);
        const anchorHeight = Math.max(1, fromBlock - 1);
        expect(readHeights).toContain(anchorHeight);
        expect(readHeights).toContain(fromBlock + recoveredWindow - 1);
        expect(readHeights.length).toBeLessThan(recoveredWindow);
        expect(readScanProgress().scannedThroughHeight).toBe(fromBlock + recoveredWindow - 1);

        const successfulRetryAt = performance.now();
        // Commit the first real observed range so the next poll can advance.
        // One success must not restore the larger burst while pressure remains.
        await processRuntime(env);
        const retainedPressureGate = rpcProxy.armBlockNumberGate();
        const retainedPressureEnteredAt = retainedPressureGate.entered.then(() => performance.now());
        const retainedPressurePoll = pollWatcher();
        // Observe the required minimum cooldown before starting the unchanged
        // RPC gate deadline. Capture actual entry time so an early poll still
        // fails even while this observer is waiting for the minimum interval.
        await Bun.sleep(Math.max(0, 1_400 - (performance.now() - successfulRetryAt)));
        await waitForGate('retained-pressure', retainedPressureGate, retainedPressurePoll);
        try {
          expect((await retainedPressureEnteredAt) - successfulRetryAt).toBeGreaterThanOrEqual(1_400);
        } finally {
          retainedPressureGate.release();
        }
        await retainedPressurePoll;
        expect(readScanProgress().scannedThroughHeight).toBe(fromBlock + 2 * recoveredWindow - 1);

        // A pressure-limited page below the liveness interval stays ephemeral,
        // but the next authenticated read must advance beyond it, not loop forever.
        rpcProxy.takeHeaderBlocks();
        await pollWatcher();
        expect(readScanProgress().scannedThroughHeight).toBe(fromBlock + 3 * recoveredWindow - 1);
        expect(rpcProxy.takeAuthorityAuditBatchCount()).toBeGreaterThanOrEqual(1);
        rpcProxy.setAuthorityAuditHeights(null);
      }

      await processJEvents(env);

      const replica = env.state.eReplicas.get(`${entityId}:${SIGNER_ID}`);
      expect(replica?.state.reserves.get(TOKEN_ID)).toBe(RESERVE_AMOUNT);
      expect(Number(env.state.jReplicas.get(jurisdictionName)?.blockNumber ?? 0n)).toBeGreaterThanOrEqual(
        Number(reserveEvent?.blockNumber ?? 0),
      );
      expect(replica?.state.lastFinalizedJHeight).toBeGreaterThanOrEqual(Number(reserveEvent?.blockNumber ?? 0));

      if (!pressure) {
        const reads = rpcProxy.takeReadCounts();
        console.log('J_WATCHER_INDEX_READS', { backlogBlocks, ...reads });
        expect(reads.ranges).toBeGreaterThan(0);
        expect(reads.ranges).toBeLessThan(16);
        expect(reads.headers).toBeLessThan(100);
        expect(reads.receipts).toBeLessThan(32);
        expect(replica?.jHistory?.blockHashes.size).toBeLessThan(32);
      }
      const reserves = inbox?.drain().entries.filter(entry => entry.type === 'ReserveUpdated');
      expect(reserves?.some(entry => entry.blockNumber === reserveEvent?.blockNumber && entry.entityId === entityId.toLowerCase())).toBe(true);
      expect(otherInbox?.drain().entries.some(entry => entry.type === 'ReserveUpdated')).toBe(false);
      inbox?.close();
      otherInbox?.close();

      const beforeEmptyTail = await provider.send('evm_snapshot', []);
      await provider.send('anvil_mine', ['0x1']);
      const authenticatedEmptyTail = await provider.getBlockNumber();
      await processJEvents(env);

      const durableSemanticHeight = Number(reserveEvent?.blockNumber ?? 0);
      expect(Number(env.state.jReplicas.get(jurisdictionName)?.blockNumber ?? 0n)).toBe(durableSemanticHeight);
      expect(adapter.getWatcherScanProgress?.().scannedThroughHeight).toBe(authenticatedEmptyTail);
      const currentReplica = env.state.eReplicas.get(`${entityId}:${SIGNER_ID}`);
      expect(currentReplica?.jHistory?.scannedThroughHeight).toBe(durableSemanticHeight);
      expect(currentReplica?.state.lastFinalizedJHeight).toBe(durableSemanticHeight);

      // Reorg only the uncommitted carried suffix on the real chain. The
      // certified anchor is unchanged; no durable rewind may be fabricated.
      const replicaKey = `${entityId}:${SIGNER_ID}`;
      const abandonedTip = env.infrastructure?.carriedJScanTips?.get(replicaKey)?.data.tipBlockHash;
      expect(abandonedTip).toBeDefined();
      expect(await provider.send('evm_revert', [beforeEmptyTail])).toBe(true);
      await provider.send('evm_increaseTime', [10]);
      await provider.send('anvil_mine', ['0x2']);
      // Stop while the real canonical header batch is in flight. Only the
      // next watcher may reconcile the abandoned tip or advance its cursor.
      const cancelledAudit = rpcProxy.armHeaderBatchGate();
      const auditing = pollWatcher();
      await waitForGate('cancelled-reorg-audit', cancelledAudit, auditing);
      const beforeStop = safeStringify(env.runtimeMempool);
      const stopping = adapter.stopWatchingAndWait();
      cancelledAudit.release();
      await Promise.all([stopping, auditing]);
      expect(safeStringify(env.runtimeMempool)).toBe(beforeStop);
      expect(env.infrastructure?.carriedJScanTips?.get(replicaKey)?.data.tipBlockHash).toBe(abandonedTip);
      expect(Number(env.state.jReplicas.get(jurisdictionName)?.blockNumber)).toBe(durableSemanticHeight);
      adapter.startWatching(env);
      await pollWatcher();
      expect(env.infrastructure?.carriedJScanTips?.has(replicaKey)).toBe(false);
      expect(env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
      expect(env.state.eReplicas.get(replicaKey)?.state.lastFinalizedJHeight).toBe(durableSemanticHeight);
      await processJEvents(env);
      const replacementTip = env.infrastructure?.carriedJScanTips?.get(replicaKey);
      expect(replacementTip?.data.tipBlockHash).not.toBe(abandonedTip);
      expect(replacementTip?.data.scannedThroughHeight).toBe(authenticatedEmptyTail + 1);
      expect(env.state.eReplicas.get(replicaKey)?.jHistory?.scannedThroughHeight).toBe(durableSemanticHeight);

      // A watched ERC20 receipt can be perfectly authentic yet irrelevant to
      // every Entity in this Runtime. It advances only transient authenticated
      // scan progress (carried into the next frame that addresses the Entity);
      // WAL state remains event-driven and a restart safely rescans the bounded
      // empty suffix.
      const [watchedToken] = await adapter.getTokenRegistry();
      if (!watchedToken) throw new Error('J_WATCHER_BACKLOG_WATCHED_TOKEN_MISSING');
      const watchedErc20 = new ethers.Contract(
        watchedToken.address,
        ['function transfer(address to, uint256 amount) returns (bool)'],
        adapter.signer,
      );
      const irrelevantTransfer = await watchedErc20.getFunction('transfer')(
        '0x000000000000000000000000000000000000dEaD',
        1n,
      );
      await irrelevantTransfer.wait();
      const irrelevantLogHeight = await provider.getBlockNumber();
      await processJEvents(env);

      const afterIrrelevantLog = env.state.eReplicas.get(`${entityId}:${SIGNER_ID}`);
      expect(afterIrrelevantLog?.jHistory?.scannedThroughHeight).toBe(durableSemanticHeight);
      expect(afterIrrelevantLog?.jHistory?.contiguousThroughHeight).toBe(durableSemanticHeight);
      expect(afterIrrelevantLog?.state.lastFinalizedJHeight).toBe(durableSemanticHeight);
      expect(adapter.getWatcherScanProgress?.().scannedThroughHeight).toBe(irrelevantLogHeight);

      const restored = createEmptyEnv(RUNTIME_SEED);
      if (!afterIrrelevantLog) throw new Error('J_WATCHER_BACKLOG_REPLICA_MISSING');
      restored.state.eReplicas.set(`${entityId}:${SIGNER_ID}`, buildCanonicalEntityReplicaSnapshot(afterIrrelevantLog));
      restoreDurableRuntimeSnapshot(restored, buildDurableRuntimeMachineSnapshot(env));

      expect(Number(restored.state.jReplicas.get(jurisdictionName)?.blockNumber ?? 0n)).toBe(durableSemanticHeight);
      expect(restored.state.eReplicas.get(`${entityId}:${SIGNER_ID}`)?.jHistory?.scannedThroughHeight).toBe(
        durableSemanticHeight,
      );

      // Only committed history survives recovery. Re-authenticate every missing
      // carried header from the certified anchor; never restore an ephemeral tip.
      expect(restored.infrastructure?.carriedJScanTips?.size ?? 0).toBe(0);
      await adapter.stopWatchingAndWait();
      restored.scenarioMode = true;
      adapter.startWatching(restored);
      rpcProxy.takeHeaderBlocks();
      await pollWatcher();
      const restartHeaders = [...new Set(rpcProxy.takeHeaderBlocks())].sort((left, right) => left - right);
      expect(restartHeaders).toContain(durableSemanticHeight);
      expect(restartHeaders).toContain(irrelevantLogHeight);
      expect(restartHeaders.filter(height => height > durableSemanticHeight)).toEqual([irrelevantLogHeight]);
      expect(restored.state.eReplicas.get(replicaKey)?.jHistory?.scannedThroughHeight).toBe(durableSemanticHeight);
      expect(readScanProgress().scannedThroughHeight).toBe(irrelevantLogHeight);
      await adapter.stopWatchingAndWait();
      adapter.startWatching(env);

      const lateSignerPrivateKey = getSignerPrivateKey(env, LATE_SIGNER_ID);
      const lateSignerAddress = new ethers.Wallet(ethers.hexlify(lateSignerPrivateKey)).address;
      const lateEntityId = generateLazyEntityId([lateSignerAddress], 1n).toLowerCase();
      await commitRuntimeInput(env, {
        runtimeTxs: [
          createTestEntityImportRuntimeTx(env, {
            entityId: lateEntityId,
            signerId: LATE_SIGNER_ID,
            data: {
              isProposer: true,
              config: {
                mode: 'proposer-based',
                threshold: 1n,
                validators: [LATE_SIGNER_ID],
                shares: { [LATE_SIGNER_ID]: 1n },
                jurisdiction,
              },
            },
          }),
        ],
        entityInputs: [],
      });

      await processJEvents(env);

      const lateReplica = env.state.eReplicas.get(`${lateEntityId}:${LATE_SIGNER_ID}`);
      expect(lateReplica?.jHistory?.scannedThroughHeight).toBe(irrelevantLogHeight);
      // The first late frame certifies exactly its first authenticated step.
      // This history fits one; the case below has more events than one carries.
      expect(lateReplica?.state.lastFinalizedJHeight).toBe(irrelevantLogHeight);
      if (!lateReplica) throw new Error('J_WATCHER_BACKLOG_LATE_REPLICA_MISSING');
      expect(
        resolveObserverCertifiedBoardHash(lateReplica.state, getCertifiedBoardNodeStore(env), registeredEntityId),
      ).toBe(registeredBoardHash.toLowerCase());
      expect(env.state.eReplicas.get(`${entityId}:${SIGNER_ID}`)?.state.reserves.get(TOKEN_ID)).toBe(RESERVE_AMOUNT);

      await provider.send('anvil_mine', ['0x1']);
      const shutdownGate = rpcProxy.armBlockNumberGate();
      const inFlightPoll = adapter.pollNow?.();
      if (!inFlightPoll) throw new Error('J_WATCHER_BACKLOG_POLL_API_MISSING');
      await waitForGate('shutdown', shutdownGate, inFlightPoll);
      let shutdownComplete = false;
      const shutdown = adapter.stopWatchingAndWait().then(() => {
        shutdownComplete = true;
      });
      await Bun.sleep(25);
      expect(shutdownComplete).toBe(false);
      shutdownGate.release();
      await shutdown;
      await inFlightPoll;
      expect(adapter.isWatching()).toBe(false);

      // Exercise the actual automatic timer on the same real transport. The
      // manual call below only joins a request already held by the proxy.
      env.scenarioMode = false;
      const automaticFailureGate = rpcProxy.armHeaderBatchGate(429);
      adapter.startWatching(env);
      await waitForGate('automatic-first-poll', automaticFailureGate);
      const automaticFailure = pollWatcher();
      automaticFailureGate.release();
      await automaticFailure;
      const automaticRetryGate = rpcProxy.armHeaderBatchGate(429);
      const automaticRetryAt = performance.now();
      await waitForGate('automatic-retry', automaticRetryGate);
      const automaticRetry = pollWatcher();
      try {
        expect(performance.now() - automaticRetryAt).toBeGreaterThanOrEqual(900);
      } finally {
        automaticRetryGate.release();
      }
      await automaticRetry;

      const cancelledGate = rpcProxy.armBlockNumberGate();
      let requestedWhileCooling = false;
      void cancelledGate.entered.then(() => {
        requestedWhileCooling = true;
      });
      const coolingPoll = pollWatcher();
      const joinedCoolingPoll = pollWatcher();
      await Bun.sleep(25);
      const stopStartedAt = performance.now();
      try {
        await adapter.stopWatchingAndWait();
        await Promise.all([coolingPoll, joinedCoolingPoll]);
        expect(performance.now() - stopStartedAt).toBeLessThan(500);
        expect(requestedWhileCooling).toBe(false);
        expect(adapter.isWatching()).toBe(false);
      } finally {
        cancelledGate.release();
      }
    },
    60_000,
  );

  describe('late history with more events than one step carries', () => {
    const FUNDINGS = 300;
    // Preparation has its own measured budget; the semantic step keeps the original 60 s deadline.
    const PREPARATION_TIMEOUT_MS = 180_000;
    let prepared: {
      env: ReturnType<typeof createEmptyEnv>;
      jurisdiction: ReturnType<typeof createJurisdictionConfig>;
      registeredEntityId: string;
      registeredBoardHash: string;
      registrationBlock: number;
      firstLatePageEnd: number;
      lateTailHeight: number;
      preparationMs: number;
    } | null = null;

    beforeAll(async () => {
      const preparationStartedAt = performance.now();
      managedAnvil = await startAnvil();
      adapter = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: managedAnvil.rpcUrl, watchPollMs: 100 });
      await adapter.deployStack();

      const env = createEmptyEnv(RUNTIME_SEED);
      env.scenarioMode = true;
      env.state.timestamp = 1;
      setScenarioStorageEnabled(env, false);
      ensureSignerKeysFromSeed(env, ['2', '3'], RUNTIME_SEED);

      const jurisdictionName = 'Backlog Straddle';
      const jReplica = createJReplica(env, jurisdictionName, adapter.addresses.depository);
      jReplica.chainId = CHAIN_ID;
      jReplica.watcherConfirmationDepth = 0;
      jReplica.rpcs = [managedAnvil.rpcUrl];
      jReplica.contracts = { ...adapter.addresses };
      attachLiveJAdapter(env, jurisdictionName, adapter);
      const jurisdiction = createJurisdictionConfig(
        jurisdictionName,
        adapter.addresses.depository,
        adapter.addresses.entityRegistry,
        managedAnvil.rpcUrl,
        CHAIN_ID,
      );

      // An old board inside the first step must still be certified late.
      const registeredEncodedBoard = singleSignerEncodedBoard(getSignerPrivateKey(env, SIGNER_ID));
      const nextEntityNumber = await adapter.entityRegistry.nextNumber();
      const registerReceipt = await (
        await adapter.entityRegistry.registerNumberedEntitiesBatch([registeredEncodedBoard])
      ).wait();
      if (!registerReceipt || registerReceipt.status !== 1) {
        throw new Error('J_WATCHER_STRADDLE_ENTITY_REGISTRATION_FAILED');
      }

      // More blocks with events than one step may carry. The chain itself says
      // where the first step must end: right before the first event it leaves.
      const provider = adapter.provider as ethers.JsonRpcProvider;
      const registeredEntityId = ethers.zeroPadValue(ethers.toBeHex(nextEntityNumber), 32).toLowerCase();
      for (let funding = 0; funding < FUNDINGS; funding += 1) await adapter.debugFundReserves(registeredEntityId, TOKEN_ID, 1n);
      const stackLogs = await provider.getLogs({
        address: [adapter.addresses.depository, adapter.addresses.entityRegistry],
        fromBlock: getJHistoryRegistrationBaseHeight(jurisdiction) + 1,
        toBlock: 'latest',
      });
      const firstEventLeft = [...new Set(stackLogs.map(log => log.blockNumber))].sort((left, right) => left - right)[256];
      if (firstEventLeft === undefined) throw new Error('J_WATCHER_STRADDLE_EVENTS_FIT_ONE_STEP');
      const firstLatePageEnd = firstEventLeft - 1;
      if (registerReceipt.blockNumber > firstLatePageEnd) {
        throw new Error('J_WATCHER_STRADDLE_REGISTRATION_OUTSIDE_FIRST_PAGE');
      }
      // An authentic but unrelated watched receipt one liveness interval later:
      // the suffix is scanned rather than carried.
      const lateTailFloor = (await provider.getBlockNumber()) + JURISDICTION.JBLOCK_LIVENESS_INTERVAL;
      await provider.send('anvil_mine', [ethers.toQuantity(JURISDICTION.JBLOCK_LIVENESS_INTERVAL)]);
      const [watchedToken] = await adapter.getTokenRegistry();
      if (!watchedToken) throw new Error('J_WATCHER_STRADDLE_WATCHED_TOKEN_MISSING');
      const watchedErc20 = new ethers.Contract(
        watchedToken.address,
        ['function transfer(address to, uint256 amount) returns (bool)'],
        adapter.signer,
      );
      await (
        await watchedErc20.getFunction('transfer')('0x000000000000000000000000000000000000dEaD', 1n)
      ).wait();
      const lateTailHeight = await provider.getBlockNumber();
      if (lateTailHeight <= lateTailFloor) throw new Error('J_WATCHER_STRADDLE_TAIL_INSIDE_LIVENESS_INTERVAL');
      prepared = {
        env,
        jurisdiction,
        registeredEntityId,
        registeredBoardHash: hashBoard(registeredEncodedBoard).toLowerCase(),
        registrationBlock: registerReceipt.blockNumber,
        firstLatePageEnd,
        lateTailHeight,
        preparationMs: performance.now() - preparationStartedAt,
      };
    }, PREPARATION_TIMEOUT_MS);

    test(
      'certifies the first step of a late history alone and loses none of its events',
      async () => {
        if (!prepared || !adapter) throw new Error('J_WATCHER_STRADDLE_NOT_PREPARED');
        const { env, jurisdiction, firstLatePageEnd, lateTailHeight } = prepared;
        const semanticStartedAt = performance.now();
        adapter.startWatching(env);
        const lateSignerAddress = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(env, LATE_SIGNER_ID))).address;
        const lateEntityId = generateLazyEntityId([lateSignerAddress], 1n).toLowerCase();
        // The registered numbered Entity is imported alongside: its
        // registration fence keeps this watcher on the full authenticated
        // history, which is the path whose late first frame is checked here
        // (a lone fresh lazy import starts from the storage anchor instead).
        // As the numbered intent does, the watcher first authenticates its
        // EntityRegistered receipt, then the replica is imported.
        await processJEvents(env);
        await commitRuntimeInput(env, {
          runtimeTxs: [
            createTestEntityImportRuntimeTx(env, {
              entityId: prepared.registeredEntityId,
              signerId: SIGNER_ID,
              data: {
                isProposer: true,
                config: {
                  mode: 'proposer-based',
                  threshold: 1n,
                  validators: [SIGNER_ID],
                  shares: { [SIGNER_ID]: 1n },
                  jurisdiction: { ...jurisdiction, registrationBlock: prepared.registrationBlock },
                },
              },
            }),
            createTestEntityImportRuntimeTx(env, {
              entityId: lateEntityId,
              signerId: LATE_SIGNER_ID,
              data: {
                isProposer: true,
                config: {
                  mode: 'proposer-based',
                  threshold: 1n,
                  validators: [LATE_SIGNER_ID],
                  shares: { [LATE_SIGNER_ID]: 1n },
                  jurisdiction,
                },
              },
            }),
          ],
          entityInputs: [],
        });
        await processJEvents(env);
        console.log(
          `J_WATCHER_STRADDLE_TIMING ${safeStringify({
            preparationMs: prepared.preparationMs,
            semanticMs: performance.now() - semanticStartedAt,
            firstLatePageEnd,
            lateTailHeight,
          })}`,
        );

        const lateReplica = env.state.eReplicas.get(`${lateEntityId}:${LATE_SIGNER_ID}`);
        if (!lateReplica) throw new Error('J_WATCHER_STRADDLE_LATE_REPLICA_MISSING');
        // Authenticated scan reaches the unrelated tail, while the first late
        // frame certifies exactly its first step and stays strictly before it.
        expect(lateReplica.jHistory?.scannedThroughHeight).toBe(lateTailHeight);
        expect(lateReplica.state.lastFinalizedJHeight).toBeLessThan(lateTailHeight);
        expect(lateReplica.state.lastFinalizedJHeight).toBe(firstLatePageEnd);
        expect(
          resolveObserverCertifiedBoardHash(lateReplica.state, getCertifiedBoardNodeStore(env), prepared.registeredEntityId),
        ).toBe(prepared.registeredBoardHash);
        const funded = env.state.eReplicas.get(`${prepared.registeredEntityId}:${SIGNER_ID}`);
        expect(funded?.state.reserves.get(TOKEN_ID)).toBe(BigInt(FUNDINGS));
        await adapter.stopWatchingAndWait();
      },
      60_000,
    );
  });
});

test('a late Entity regains the RPC page width after one 429 at a stationary head', async () => {
  managedAnvil = await startAnvil();
  const proxy = rpcProxy = startRpcGateProxy(managedAnvil.rpcUrl);
  const live = adapter = await createJAdapter({
    mode: 'rpc', chainId: CHAIN_ID, rpcUrl: proxy.rpcUrl, confirmationDepth: 0,
  });
  await live.deployStack();
  const provider = live.provider as ethers.JsonRpcProvider;
  const width = JURISDICTION.J_WATCHER_EVERY_BLOCK_MAX_BLOCKS_PER_POLL;
  const reduced = Math.floor(width / 2);
  // 1,000 ms * 0.75, rounded down each time, reaches zero after 22 successes.
  // The next step grows the window for the one after it. Keep the head further away.
  const pages = 24;
  await provider.send('anvil_mine', [ethers.toQuantity((pages + 4) * reduced)]);
  const targetBlock = Number(await provider.send('eth_blockNumber', []));
  const env = createEmptyEnv(RUNTIME_SEED);
  env.scenarioMode = true;
  env.state.timestamp = 1;
  setScenarioStorageEnabled(env, false);
  ensureSignerKeysFromSeed(env, ['2', '3'], RUNTIME_SEED);
  const { depository, entityRegistry } = live.addresses;
  const watcher = createJReplica(env, 'Late import', depository);
  watcher.watcherReads = 'every-block';
  watcher.rpcs = [proxy.rpcUrl];
  await bindScenarioJReplica(env, watcher, live);
  const jurisdiction = createJurisdictionConfig(watcher.name, depository, entityRegistry, proxy.rpcUrl, CHAIN_ID);
  const importSeat = async (signerId: string) => {
    const entityId = generateLazyEntityId([signerId], 1n).toLowerCase();
    const config = {
      mode: 'proposer-based' as const, threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction,
    };
    await commitRuntimeInput(env, {
      runtimeTxs: [createTestEntityImportRuntimeTx(env, { entityId, signerId, data: { isProposer: true, config } })],
      entityInputs: [],
    });
    return `${entityId}:${signerId}`;
  };
  const poll = live.pollNow?.bind(live);
  if (!poll) throw new Error('J_WATCHER_BACKLOG_POLL_API_MISSING');
  const status = () => getJWatcherDrainStatus(env, { adapter: live, targetBlock });
  live.startWatching(env);
  try {
    await importSeat(SIGNER_ID);
    await processJEvents(env);
    expect(status().authenticatedThrough).toBe(targetBlock);
    const key = await importSeat(LATE_SIGNER_ID);
    const scanned = () => status().replicas.find(seat => seat.key === key)!.localScannedThrough;
    // The import can certify a deployment prefix. The failed page must leave it untouched.
    const initial = scanned();
    expect(initial).toBeLessThan(targetBlock - pages * reduced);

    // Reject one real range request. Leave sparse canonical audits and all other calls on Anvil.
    proxy.setAuthorityAuditHeights([targetBlock]);
    proxy.takeHeaderBlocks();
    const gate = proxy.armHeaderBatchGate(429);
    const failed = poll();
    try {
      expect(await Promise.race([gate.entered.then(() => true), failed.then(() => false)])).toBe(true);
    } finally {
      gate.release();
      await failed;
    }
    expect(live.isWatching()).toBe(true);
    expect(scanned()).toBe(initial);
    proxy.takeHeaderBlocks();

    const widths: number[] = [];
    for (let page = 0; page < pages; page++) {
      const before = scanned();
      await poll();
      await processRuntime(env);
      const after = scanned();
      expect(after).toBeGreaterThan(before);
      expect(after).toBeLessThan(targetBlock);
      expect(status().authenticatedThrough).toBe(targetBlock);
      const read = proxy.takeHeaderBlocks();
      expect(read).toContain(before + 1);
      expect(read).toContain(after);
      widths.push(after - before);
      if (after - before > reduced) break;
    }
    expect(widths.slice(0, 2)).toEqual([reduced, reduced]);
    expect(widths.at(-1)).toBeGreaterThan(reduced);
  } finally {
    await live.stopWatchingAndWait();
  }
}, 60_000);
