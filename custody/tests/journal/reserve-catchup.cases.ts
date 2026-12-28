import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { id, toQuantity, ZeroHash } from 'ethers';
import { cloneEntityState } from '../../../core/__tests__/helpers/entity-account-map';
import { sealedHeader } from '../../../core/__tests__/helpers/jurisdiction/sealed-header';
import { deriveSignerAddressSync } from '../../../core/account/crypto';
import { ethereumHeaderHash } from '../../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import { ANCESTOR_STEP, createAncestorWalk } from '../../../core/jurisdiction/adapter/receipt/ancestors';
import { computeBatchHankoHash, createEmptyBatch, decodeJBatch, encodeJBatch } from '../../../core/jurisdiction/machine/batch';
import { abiEncodeJBatch } from '../../../core/jurisdiction/machine/batch/codec';
import { resolveRuntimeAdapterRead } from '../../../core/node/api/runtime-adapter/resolve';
import { createEmptyEnv } from '../../../core/runtime';
import { DaemonRpcClient } from '../../daemon-client';
import { claimCustodyStoreIdentity } from '../../identity/claim';
import { custodyEntityPin } from '../../identity/pin';
import { fixture, reserveExample, single } from '../../onchain/attribution.fixture';
import type { RpcSend } from '../../onchain/outbox';
import { CustodyStore } from '../../store';
import {
  type ReserveSuite, custodyEntityId, chainId, depository, amount, hubB, hubC, walletA,
  depositoryIface, freePort, encodedR2c, buildChainBlocks, pagedEntity, startWsDaemonStub,
  waitForReserveCursor, spawnCustodyService,
} from './reserve-fixtures';

export function registerCatchUp({ expect, test }: ReserveSuite): void {
  test('a scan crosses any quiet time by itself: 3 x 256 blocks without a frame, then one deposit, credited once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-quiet-'));
    const dbPath = join(dir, 'custody.sqlite');
    const runtimeSeed = 'test test test test test test test test test test test junk';
    const [wsPort, httpPort] = [await freePort(), await freePort()];
    const start = 9;
    const depositAt = start + 3 * 256 + 5;
    const end = depositAt + 3 * 256;
    let wsServer: ReturnType<typeof startWsDaemonStub> | null = null;
    let proc: ReturnType<typeof spawnCustodyService> | null = null;
    try {
      claimCustodyStoreIdentity(
        dbPath,
        custodyEntityPin('testnet', custodyEntityId, new DaemonRpcClient('', '', runtimeSeed).ownerRuntimeId!),
      );
      const batch = encodeJBatch(single('r2r'));
      const fx = await fixture(batch, 901n, depositAt);
      const chain = await buildChainBlocks(1, end, id('quiet-parent'), new Map([
        [depositAt, {
          txHash: id('tx-quiet'), issuer: reserveExample.issuer, batchHash: fx.receipt.batchHash, nonce: 901n, encodedBatch: batch,
        }],
      ]));
      const headerReads = new Map<number, number>();
      let rpcDown = false;
      const send: RpcSend = async (method, params) => {
        if (rpcDown) throw new Error('rpc down');
        const height = Number(params[0]);
        if (method === 'eth_getBlockByNumber') {
          headerReads.set(height, (headerReads.get(height) ?? 0) + 1);
          return chain.headers.get(height) ?? null;
        }
        if (method === 'eth_getBlockReceipts') return chain.receipts.get(height) ?? null;
        if (method === 'eth_getTransactionByHash') return chain.txs.get(String(params[0]).toLowerCase()) ?? null;
        throw new Error(`unexpected rpc ${method}`);
      };
      const env = createEmptyEnv(runtimeSeed);
      const state = cloneEntityState(fx.context.observerState);
      state.accounts = new Map() as never;
      // The entity finalizes J heights only in a frame: in a quiet time its tip stands still, then it jumps.
      const finalize = (height: number) => {
        const hash = String(chain.headers.get(height)!['hash']);
        state.lastFinalizedJHeight = height;
        state.jHistoryFinality = { ...state.jHistoryFinality!, finalizedThroughHeight: height, tipBlockHash: hash };
        state.certifiedBoardState = { ...state.certifiedBoardState!, finalizedJHeight: height, finalizedJBlockHash: hash };
      };
      finalize(start);
      const signerId = deriveSignerAddressSync(runtimeSeed, '1');
      env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId, state } as never);
      env.infrastructure = {
        liveJAdapters: new Map([[state.config.jurisdiction!.name, { provider: { send } } as never]]),
      };
      const pages: number[] = [];
      let replays = 0;
      wsServer = startWsDaemonStub(wsPort, runtimeSeed, async (path, query) => {
        if (path === 'frame-receipts') {
          const from = Number(query?.['fromHeight'] ?? 1);
          return { fromHeight: from, toHeight: Math.max(0, from - 1), returned: 0, receipts: [] };
        }
        if (path.endsWith('/reserve-page')) pages.push(Date.now());
        const loadEntityState = async () => { replays += 1; return null; };
        return resolveRuntimeAdapterRead({ env, loadEntityState }, path, query);
      });
      const origin = `http://127.0.0.1:${httpPort}`;
      const service = { port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed };
      proc = spawnCustodyService(service);
      await waitForReserveCursor(origin, start);

      pages.length = 0;
      finalize(depositAt);
      await waitForReserveCursor(origin, depositAt);
      // 773 blocks: 64 for one page while the tip is far, and one page a second again when the scan is there.
      expect(pages.length).toBeLessThanOrEqual(18);
      expect(replays).toBe(0);

      // A node that does not answer: the pauses between tries grow.
      rpcDown = true;
      finalize(end);
      await Bun.sleep(1_000);
      pages.length = 0;
      await Bun.sleep(5_000);
      expect(pages.length).toBeLessThanOrEqual(3);
      rpcDown = false;
      await waitForReserveCursor(origin, end);
      expect(replays).toBe(0);
      expect(Math.max(...headerReads.values())).toBeLessThanOrEqual(16);
      proc.kill('SIGTERM');
      await proc.exited;

      let store = new CustodyStore(dbPath, { requireReserveCutover: true });
      const user = store.openWalletSession(walletA, 'sess-quiet').userId;
      const [deposit, ...others] = store.unassignedDeposits();
      expect(others).toHaveLength(0);
      store.assignDeposit(deposit!.id, user);
      expect(store.getBalanceAmount(user, 2)).toBe(amount);
      store.close();
      proc = spawnCustodyService(service);
      await waitForReserveCursor(origin, end);
      proc.kill('SIGTERM');
      await proc.exited;
      proc = null;
      store = new CustodyStore(dbPath, { requireReserveCutover: true });
      expect(store.unassignedDeposits()).toHaveLength(0);
      expect(store.getBalanceAmount(user, 2)).toBe(amount);
      store.close();
    } finally {
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  /** Headers only, as fast as a map can be: the walk reads nothing else. */
  async function headerChain(length: number, parent: string, from = 1, txs: Parameters<typeof buildChainBlocks>[3] = new Map()) {
    const chain = await buildChainBlocks(from, length, parent, txs);
    const reads = { count: 0 };
    const send: RpcSend = async (_method, params) => {
      reads.count += 1;
      return chain.headers.get(Number(params[0])) ?? null;
    };
    const block = (height: number) => ({ height, blockHash: String(chain.headers.get(height)!['hash']) });
    return { ...chain, reads, send, block };
  }

  test('an ancestor is proven over several calls, each bounded, and a lying node is refused', async () => {
    const { headers, reads, send, block } = await headerChain(3_000, id('long-parent'));
    const walk = createAncestorWalk();
    const answers: Array<string | null> = [];
    while (!answers.at(-1) && answers.length < 10) {
      const before = reads.count;
      answers.push(await walk.prove(send, block(3_000), 64, 1, chainId));
      expect(reads.count - before).toBeLessThanOrEqual(1_024 + ANCESTOR_STEP);
    }
    expect(answers).toEqual([null, null, block(64).blockHash]);
    expect(reads.count).toBe(3_000 - 64);
    for (let height = 128; height <= 2_944; height += 64)
      expect(await walk.prove(send, block(3_000), height, height - 63, chainId)).toBe(block(height).blockHash);
    expect(reads.count).toBe(3_000 - 64);

    const lying: RpcSend = async (method, params) =>
      Number(params[0]) === 2_990 ? { ...headers.get(2_990)!, parentHash: id('forged') } : send(method, params);
    await expect(createAncestorWalk().prove(lying, block(3_000), 2_944, 1, chainId)).rejects.toThrow(
      'J_ANCESTOR_HEADER_MISMATCH:2990',
    );
  });

  test('a node that is down costs nothing of a long walk, and a tip that moves with every request does not restart it', async () => {
    const { reads, send, block } = await headerChain(4_000, id('moving-parent'));
    const walk = createAncestorWalk();
    let down = false;
    const flaky: RpcSend = async (method, params) => {
      if (down) throw new Error('rpc down');
      return send(method, params);
    };
    let answer: string | null = null;
    let calls = 0;
    for (; !answer && calls < 10; calls++) {
      const tip = block(3_000 + calls * 100 + (calls % 3));
      down = true;
      await expect(walk.prove(flaky, tip, 64, 1, chainId)).rejects.toThrow('rpc down');
      down = false;
      answer = await walk.prove(flaky, tip, 64, 1, chainId);
    }
    expect(answer).toBe(block(64).blockHash);
    expect(calls).toBeLessThanOrEqual(4);
    expect(reads.count).toBeLessThanOrEqual(3_000 + calls * 200);

    // One jump that is longer than a request may read, and the tip goes on moving while it is linked.
    const jump = createAncestorWalk();
    while (!(await jump.prove(send, block(1_000), 64, 1, chainId)));
    const answers: Array<string | null> = [];
    for (let call = 0; call < 5 && !answers.at(-1); call++)
      answers.push(await jump.prove(send, block(3_500 + call), 128, 65, chainId));
    expect(answers).toEqual([null, null, block(128).blockHash]);
  });

  test('hashes of an abandoned branch are never an ancestor of the tip that is finalized now', async () => {
    const oldBranch = await headerChain(3_000, id('branch-parent'));
    const fork = 40;
    const common = (height: number) => oldBranch.headers.get(height)!;
    // The new branch leaves the old one after block 40, with a transaction that the old one does not have.
    const batch = encodeJBatch(single('r2r'));
    const { receipt } = await fixture(batch, 914n, 41);
    const linked = await headerChain(3_010, String(common(fork)['hash']), fork + 1, new Map([
      [41, { txHash: id('tx-other-branch'), issuer: reserveExample.issuer, batchHash: receipt.batchHash, nonce: 914n, encodedBatch: batch }],
    ]));
    expect(linked.block(64)).not.toEqual(oldBranch.block(64));
    const newBranch: RpcSend = async (method, params) =>
      Number(params[0]) <= fork ? common(Number(params[0])) : linked.send(method, params);
    const finish = async (walk: ReturnType<typeof createAncestorWalk>, send: RpcSend, tip: { height: number; blockHash: string }) => {
      for (let call = 0; call < 10; call++) {
        const hash = await walk.prove(send, tip, 64, 1, chainId);
        if (hash) return hash;
      }
      return null;
    };
    for (const tip of [linked.block(3_000), linked.block(3_010), linked.block(2_900)]) {
      // The walk along the old branch has arrived, or has only begun.
      for (const calls of [1, 3]) {
        const walk = createAncestorWalk();
        for (let call = 0; call < calls; call++) await walk.prove(oldBranch.send, oldBranch.block(3_000), 64, 1, chainId);
        // A node that still serves the old branch cannot prove the new tip.
        const before = await finish(walk, oldBranch.send, tip).catch(error => String(error));
        expect(before).toContain('J_ANCESTOR_HEADER_');
        expect(await finish(walk, newBranch, tip)).toBe(linked.block(64).blockHash);
      }
    }
  });

  test('a long gap keeps a fixed number of hashes and is crossed page by page', async () => {
    const length = 135_000;
    const headers: Array<Record<string, unknown>> = [{ hash: id('deep-parent') }];
    for (let height = 1; height <= length; height++) {
      const raw = sealedHeader({ number: height, parentHash: String(headers[height - 1]!['hash']), stateRoot: ZeroHash });
      raw['timestamp'] = toQuantity(height);
      raw['hash'] = ethereumHeaderHash(raw);
      headers.push(raw);
    }
    let reads = 0;
    const send: RpcSend = async (_method, params) => {
      reads += 1;
      return headers[Number(params[0])];
    };
    const walk = createAncestorWalk();
    const tip = { height: length, blockHash: String(headers[length]!['hash']) };
    let largest = 0;
    for (let from = 1; from + 256 < length; from += 64) {
      let hash: string | null = null;
      while (!hash) {
        hash = await walk.prove(send, tip, from + 63, from, chainId);
        largest = Math.max(largest, walk.remembered());
      }
      if (hash !== headers[from + 63]!['hash']) throw new Error('WRONG_ANCESTOR:' + from);
    }
    expect(largest).toBeLessThanOrEqual(2 * 1_024 + 20);
    expect(reads).toBeLessThanOrEqual(2 * length);

    // The finalized tip jumps far ahead of what is remembered: the link to it is bounded while it is still under way.
    const jump = createAncestorWalk();
    while (!(await jump.prove(send, { height: 1_000, blockHash: String(headers[1_000]!['hash']) }, 64, 1, chainId)));
    let hash: string | null = null;
    largest = 0;
    reads = 0;
    while (!hash) {
      hash = await jump.prove(send, tip, 64, 1, chainId);
      largest = Math.max(largest, jump.remembered());
    }
    expect(hash).toBe(String(headers[64]!['hash']));
    expect(largest).toBeLessThanOrEqual(2 * 1_024 + 20);
    expect(reads).toBeLessThanOrEqual(length);
  }, 180_000);

  test('a scan that reaches the tip waits for its turn before it forgets what another request still walks on', async () => {
    const { send, block } = await headerChain(1_500, id('reset-parent'));
    const walk = createAncestorWalk();
    while (!(await walk.prove(send, block(1_000), 64, 1, chainId)));
    let open = () => {};
    const gate = new Promise<void>(resolve => (open = resolve));
    let asked = () => {};
    const started = new Promise<void>(resolve => (asked = resolve));
    const slow: RpcSend = async (method, params) => {
      asked();
      await gate;
      return send(method, params);
    };
    const answer = walk.prove(slow, block(1_500), 64, 1, chainId);
    await started;
    walk.reset();
    open();
    expect(await answer).toBe(block(64).blockHash);
    await walk.prove(send, block(1_500), 1_472, 1_409, chainId);
    expect(walk.remembered()).toBe(2);
  });

  test('a deposit in the anchor block belongs to the next page only', async () => {
    const batch = encodeJBatch(single('r2r'));
    const fx = await fixture(batch, 911n, 128);
    const chain = await buildChainBlocks(1, 600, id('border-parent'), new Map([
      [128, { txHash: id('tx-border'), issuer: reserveExample.issuer, batchHash: fx.receipt.batchHash, nonce: 911n, encodedBatch: batch }],
    ]));
    const { env } = pagedEntity(fx.context.observerState, chain);
    const read = (fromHeight: number) =>
      resolveRuntimeAdapterRead({ env }, `entity/${custodyEntityId}/reserve-page`, { fromHeight, limit: 64 }) as Promise<{
        anchor: { height: number }; toHeight: number; items: unknown[];
      }>;
    const first = await read(64);
    expect([first.anchor.height, first.toHeight, first.items.length]).toEqual([128, 127, 0]);
    const second = await read(128);
    expect([second.anchor.height, second.toHeight, second.items.length]).toEqual([192, 191, 1]);
  });

  test('a page stands on the tip that is finalized now, also at the same height and next to another entity', async () => {
    const batch = encodeJBatch(single('r2r'));
    const fx = await fixture(batch, 912n, 10);
    const deposit = new Map([
      [10, { txHash: id('tx-branch'), issuer: reserveExample.issuer, batchHash: fx.receipt.batchHash, nonce: 912n, encodedBatch: batch }],
    ]);
    const [oldBranch, newBranch] = [
      await buildChainBlocks(1, 600, id('page-parent'), deposit),
      await buildChainBlocks(1, 600, id('page-parent'), new Map()),
    ];
    const { env, finalize, serve } = pagedEntity(fx.context.observerState, oldBranch);
    const read = () =>
      resolveRuntimeAdapterRead({ env }, `entity/${custodyEntityId}/reserve-page`, { fromHeight: 1, limit: 64 }) as Promise<{
        anchor: { height: number; blockHash: string }; items: unknown[];
      }>;
    expect((await read()).items).toHaveLength(1);
    // Another entity of the same Runtime and stack has the new branch as its tip. It must not use what this one proved.
    const neighbour = id('neighbour');
    const [replica] = env.state.eReplicas.values();
    const next = { ...replica!.state, entityId: neighbour };
    next.jHistoryFinality = { ...next.jHistoryFinality!, tipBlockHash: newBranch.tipHash };
    env.state.eReplicas.set(`${neighbour}:1`, { ...replica!, entityId: neighbour, state: next });
    await expect(
      resolveRuntimeAdapterRead({ env }, `entity/${neighbour}/reserve-page`, { fromHeight: 1, limit: 64 }),
    ).rejects.toThrow('J_ANCESTOR_HEADER_MISMATCH');
    finalize(newBranch);
    // The node still serves the abandoned branch: no answer, and above all no deposit.
    await expect(read()).rejects.toThrow('J_ANCESTOR_HEADER_MISMATCH');
    serve(newBranch);
    const page = await read();
    expect(page.items).toHaveLength(0);
    expect(page.anchor).toEqual({ height: 64, blockHash: String(newBranch.headers.get(64)!['hash']) });
  });

  test('a deposit through a hub that the operator took out is still delivered to custody, which names it', async () => {
    const batch = encodedR2c(hubB);
    const fx = await fixture(batch, 913n, 10);
    const chain = await buildChainBlocks(1, 600, id('hub-parent'), new Map([
      [10, { txHash: id('tx-hub-out'), issuer: reserveExample.issuer, batchHash: fx.receipt.batchHash, nonce: 913n, encodedBatch: batch }],
    ]));
    const { env, state } = pagedEntity(fx.context.observerState, chain);
    state.accounts = new Map([[hubB, { state: { domain: { chainId, depositoryAddress: depository } } }]]) as never;
    const read = (hubIds: string) =>
      resolveRuntimeAdapterRead({ env }, `entity/${custodyEntityId}/reserve-page`, { fromHeight: 1, limit: 64, hubIds }) as Promise<{
        observer: { hubEntityIds: string[] }; items: unknown[];
      }>;
    const named = await read(hubB);
    expect([named.observer.hubEntityIds, named.items.length]).toEqual([[hubB], 1]);
    const takenOut = await read(hubC);
    expect([takenOut.observer.hubEntityIds, takenOut.items.length]).toEqual([[], 1]);
    // Somebody without an Account with custody is not a hub of the past either.
    state.accounts = new Map() as never;
    expect((await read(hubC)).items).toHaveLength(0);
  });

  test('custody-1: unpadded valid processBatch calldata in an earlier block does not freeze the reserve page', async () => {
    const emptyBatch = encodeJBatch(createEmptyBatch());
    const emptyHash = computeBatchHankoHash(BigInt(chainId), depository, hubB, emptyBatch, 1n);
    const honestBatch = encodeJBatch(single('r2r'));
    const fx = await fixture(honestBatch, 914n, 11);
    const txEmpty = id('tx-unpadded-empty');
    const txHonest = id('tx-honest-after-unpadded');
    const chain = await buildChainBlocks(1, 600, id('unpadded-parent'), new Map([
      [10, { txHash: txEmpty, issuer: hubB, batchHash: emptyHash, nonce: 1n, encodedBatch: emptyBatch }],
      [11, { txHash: txHonest, issuer: reserveExample.issuer, batchHash: fx.receipt.batchHash, nonce: 914n, encodedBatch: honestBatch }],
    ]));
    const fullCalldata = depositoryIface.encodeFunctionData('processBatch', [hubB, emptyBatch, '0x' + 'aa'.repeat(65), 1n]);
    // Cut the 31 trailing ABI padding bytes of the 65-byte Hanko; Solidity accepts it on-chain.
    chain.txs.get(txEmpty.toLowerCase())!.input = fullCalldata.slice(0, fullCalldata.length - 62);
    const { env } = pagedEntity(fx.context.observerState, chain);
    const page = await resolveRuntimeAdapterRead({ env }, `entity/${custodyEntityId}/reserve-page`, {
      fromHeight: 1,
      limit: 64,
    }) as { toHeight: number; items: Array<{ encodedBatch: string }> };
    expect(page.toHeight).toBeGreaterThanOrEqual(11);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.encodedBatch.toLowerCase()).toBe(honestBatch.toLowerCase());
  });

  test('custody-1: hash-verified undecodable batch is skipped while a hash mismatch still fails the page', async () => {
    // Real Solidity-valid ABI-encoded settlement with tokenId = 2^53 (valid uint256 on-chain,
    // rejected by TS decodeJBatch/validateJBatch MAX_SAFE_INTEGER bound).
    const bogusBatch = {
      ...createEmptyBatch(),
      settlements: [{
        leftEntity: hubB,
        rightEntity: hubC,
        nonce: 1,
        diffs: [{ tokenId: 2n ** 53n as unknown as number, leftDiff: 0n, rightDiff: 0n, collateralDiff: 0n, ondeltaDiff: 0n }],
        forgiveDebts: [],
        sig: '0x' + '00'.repeat(65),
      }],
    };
    const undecodableBytes = abiEncodeJBatch(bogusBatch);
    expect(() => decodeJBatch(undecodableBytes)).toThrow();
    const badHash = computeBatchHankoHash(BigInt(chainId), depository, hubB, undecodableBytes, 1n);
    const honestBatch = encodeJBatch(single('r2r'));
    const fx = await fixture(honestBatch, 915n, 11);
    const txBad = id('tx-verified-undecodable');
    const txHonest = id('tx-honest-after-undecodable');
    const chain = await buildChainBlocks(1, 600, id('undecodable-parent'), new Map([
      [10, { txHash: txBad, issuer: hubB, batchHash: badHash, nonce: 1n, encodedBatch: undecodableBytes }],
      [11, { txHash: txHonest, issuer: reserveExample.issuer, batchHash: fx.receipt.batchHash, nonce: 915n, encodedBatch: honestBatch }],
    ]));
    const { env } = pagedEntity(fx.context.observerState, chain);
    const page = await resolveRuntimeAdapterRead({ env }, `entity/${custodyEntityId}/reserve-page`, {
      fromHeight: 1,
      limit: 64,
    }) as { toHeight: number; items: Array<{ encodedBatch: string }> };
    expect(page.toHeight).toBeGreaterThanOrEqual(11);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.encodedBatch.toLowerCase()).toBe(honestBatch.toLowerCase());

    // Tampered encodedBatch whose hash does not match HankoBatchProcessed.batchHash MUST still fail the page.
    const tamperedChain = await buildChainBlocks(1, 600, id('tampered-parent'), new Map([
      [10, { txHash: txBad, issuer: hubB, batchHash: badHash, nonce: 1n, encodedBatch: '0x' + '22'.repeat(64) }],
    ]));
    const { env: tamperedEnv } = pagedEntity(fx.context.observerState, tamperedChain);
    await expect(
      resolveRuntimeAdapterRead({ env: tamperedEnv }, `entity/${custodyEntityId}/reserve-page`, {
        fromHeight: 1,
        limit: 64,
      }),
    ).rejects.toThrow('CUSTODY_RESERVE_BATCH_DECODE_FAILED');
  });
}
