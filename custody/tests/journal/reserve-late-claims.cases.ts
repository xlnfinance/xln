import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { id, toBeHex, toQuantity } from 'ethers';
import { cloneEntityState } from '../../../core/__tests__/helpers/entity-account-map';
import { deriveSignerAddressSync } from '../../../core/account/crypto';
import { encodeJBatch } from '../../../core/jurisdiction/machine/batch';
import { detachRuntimeAdapterPayload } from '../../../core/node/api/runtime-adapter/codec';
import {
  parseConfiguredHubIds, readReserveObserver, readReservePage,
} from '../../../core/node/api/runtime-adapter/read/reserve-observer';
import { resolveRuntimeAdapterRead } from '../../../core/node/api/runtime-adapter/resolve';
import { createEmptyEnv } from '../../../core/runtime';
import { XLN_ASSETS } from '../../bridge/markets';
import { DaemonRpcClient } from '../../daemon-client';
import { claimCustodyStoreIdentity } from '../../identity/claim';
import { custodyEntityPin } from '../../identity/pin';
import { verifyRecordedReserveAttribution } from '../../onchain/attribution';
import { fixture, reserveExample, single } from '../../onchain/attribution.fixture';
import { ensureReserveCutoverHeight, reserveCursorHeight, reserveCutoverHeight } from '../../onchain/ledger';
import { enqueueAndFlushReserveTag, ReserveDepositOutbox, type RpcSend } from '../../onchain/outbox';
import { localAnchor } from '../../onchain/receipt';
import { hankoReceiptFixture } from '../../onchain/receipt.fixture';
import { CustodyStore } from '../../store';
import {
  type ReserveSuite, seed, custodyEntityId, hubEntityId, chainId, depository, hubB, hubC, walletA,
  walletB, requireDepositoryEvent, withHubAllowlist, freePort, encodedR2c, buildChainBlocks,
  startWsDaemonStub, type CustodyHealth, waitForHealth, waitForSync, spawnCustodyService,
} from './reserve-fixtures';

export function registerLateClaims({ expect, test }: ReserveSuite): void {
  test('Astra 6.3 P1 #3: persisted -1 cutover fails loudly and empty reserve-page from mismatched stack never advances cursor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-astra63-p1-3-'));
    const dbPath = join(dir, 'custody.sqlite');
    const runtimeSeed = 'test test test test test test test test test test test junk';
    const [wsPort, httpPort] = [await freePort(), await freePort()];
    let wsServer: ReturnType<typeof startWsDaemonStub> | null = null;
    let proc: ReturnType<typeof spawnCustodyService> | null = null;
    try {
      claimCustodyStoreIdentity(
        dbPath,
        custodyEntityPin('testnet', custodyEntityId, new DaemonRpcClient('', '', runtimeSeed).ownerRuntimeId!),
      );
      const sentinelStore = new CustodyStore(dbPath, { requireReserveCutover: true });
      try {
        sentinelStore.db.run("INSERT INTO service_state(key, value) VALUES ('reserve_cutover_j_height', '-1')");
        expect(() => reserveCutoverHeight(sentinelStore)).toThrow('CUSTODY_RESERVE_CUTOVER_INVALID:-1');
        expect(() => ensureReserveCutoverHeight(sentinelStore, 49)).toThrow('CUSTODY_RESERVE_CUTOVER_INVALID:-1');
        expect(() => sentinelStore.claimTaggedPendingDeposits()).toThrow('CUSTODY_RESERVE_CUTOVER_INVALID:-1');
        sentinelStore.db.run("UPDATE service_state SET value = '49' WHERE key = 'reserve_cutover_j_height'");
        sentinelStore.setStateNumber('reserve_j_height', 49);
      } finally {
        sentinelStore.close();
      }

      const r2rBatch = encodeJBatch(single('r2r'));
      const fx51 = await fixture(r2rBatch, 1621n, 51);
      const chain = await buildChainBlocks(1, 51, id('astra63-p1-3-genesis'), new Map());
      const env = createEmptyEnv(runtimeSeed);
      const state = cloneEntityState(fx51.context.observerState);
      state.accounts = new Map() as never;
      state.lastFinalizedJHeight = 51;
      state.jHistoryFinality = { ...fx51.context.observerState.jHistoryFinality!, finalizedThroughHeight: 51, tipBlockHash: chain.tipHash };
      state.certifiedBoardState = { ...fx51.context.observerState.certifiedBoardState!, finalizedJHeight: 51, finalizedJBlockHash: chain.tipHash };
      env.state.eReplicas.set(`${custodyEntityId}:1`, {
        entityId: custodyEntityId,
        signerId: deriveSignerAddressSync(runtimeSeed, '1'),
        state,
      } as never);

      const [mismatchedState] = await hankoReceiptFixture({
        issuer: reserveExample.issuer,
        batchHash: id('astra63-mismatch-batch'),
        nonce: 1622n,
        chainId: chainId + 1,
        depository,
        height: 51,
        observerEntityId: custodyEntityId,
      });
      const mismatchEnv = createEmptyEnv(runtimeSeed);
      mismatchEnv.state.eReplicas.set(`${custodyEntityId}:1`, {
        entityId: custodyEntityId,
        signerId: deriveSignerAddressSync(runtimeSeed, '1'),
        state: mismatchedState,
      } as never);

      wsServer = startWsDaemonStub(wsPort, runtimeSeed, async (path, query) => {
        if (path === 'frame-receipts') {
          const from = Number(query?.['fromHeight'] ?? 1);
          return { fromHeight: from, toHeight: Math.max(0, from - 1), returned: 0, receipts: [] };
        }
        if (path.endsWith('/reserve-page')) {
          const observer = detachRuntimeAdapterPayload(readReserveObserver({ env: mismatchEnv }, custodyEntityId));
          return { observer, fromHeight: 50, toHeight: 51, anchor: { height: 51, blockHash: chain.tipHash }, items: [] };
        }
        return resolveRuntimeAdapterRead({ env }, path, query);
      });

      const origin = `http://127.0.0.1:${httpPort}`;
      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed });
      await waitForSync(origin);

      let failedHealth: CustodyHealth | null = null;
      for (let i = 0; i < 100; i++) {
        const h = await waitForHealth(origin);
        if (
          h.custody.lastReserveSyncError?.includes('LEDGER_BOUND_ELSEWHERE:reserve_stack') ||
          h.custody.lastReserveSyncError?.includes('CUSTODY_RESERVE_STACK_MISMATCH')
        ) {
          failedHealth = h;
          break;
        }
        await Bun.sleep(100);
      }
      expect(failedHealth).not.toBeNull();
      expect(failedHealth?.custody.reserveCursorHeight).toBe(49);
      expect(failedHealth?.custody.lastReserveSyncOkAt).toBeNull();

      proc.kill('SIGTERM');
      await proc.exited;
      proc = null;

      const after = new CustodyStore(dbPath, { requireReserveCutover: true });
      expect(reserveCursorHeight(after)).toBe(49);
      after.close();
    } finally {
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  test('Astra 6.3 P1 #4: readReservePage validates tx hash/index, skips non-processBatch selectors, and preserves empty hubIds wire', async () => {
    expect(parseConfiguredHubIds(undefined)).toBeNull();
    expect(parseConfiguredHubIds('')?.size).toBe(0);

    const r2rBatch = encodeJBatch(single('r2r'));
    const fx10 = await fixture(r2rBatch, 1631n, 10);
    const fx11 = await fixture(r2rBatch, 1632n, 11);
    const tx10 = id('astra63-p1-4-tx-10');
    const tx11 = id('astra63-p1-4-tx-11');
    const chain = await buildChainBlocks(1, 11, id('astra63-p1-4-parent'), new Map([
      [10, { txHash: tx10, issuer: reserveExample.issuer, batchHash: fx10.receipt.batchHash, nonce: 1631n, encodedBatch: r2rBatch }],
      [11, { txHash: tx11, issuer: reserveExample.issuer, batchHash: fx11.receipt.batchHash, nonce: 1632n, encodedBatch: r2rBatch }],
    ]));
    chain.txs.get(tx10.toLowerCase())!.input = '0xdeadbeef' + '00'.repeat(32);

    const env = createEmptyEnv(seed);
    const signer = deriveSignerAddressSync(seed, '1').toLowerCase();
    const state = cloneEntityState(fx11.context.observerState);
    state.accounts = new Map() as never;
    state.lastFinalizedJHeight = 11;
    state.jHistoryFinality = { ...state.jHistoryFinality!, finalizedThroughHeight: 11, tipBlockHash: chain.tipHash };
    state.certifiedBoardState = { ...state.certifiedBoardState!, finalizedJHeight: 11, finalizedJBlockHash: chain.tipHash };
    env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: signer, state } as never);

    let mode: 'bad-hash' | 'bad-index' | 'bad-selector' | 'non-direct' | 'ok' = 'bad-hash';
    const originalTx10To = chain.txs.get(tx10.toLowerCase())!.to;
    const originalTx10Input = chain.txs.get(tx10.toLowerCase())!.input;
    env.infrastructure = {
      liveJAdapters: new Map([
        [
          state.config.jurisdiction!.name,
          {
            provider: {
              async send(method: string, params: unknown[]) {
                if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
                if (method === 'eth_getBlockReceipts') return chain.receipts.get(Number(params[0])) ?? null;
                if (method === 'eth_getTransactionByHash') {
                  const key = String(params[0]).toLowerCase();
                  const full = chain.txs.get(key);
                  if (!full) return null;
                  if (key === tx11.toLowerCase() && mode === 'bad-hash') return { ...full, hash: id('wrong-tx-hash') };
                  if (key === tx11.toLowerCase() && mode === 'bad-index') return { ...full, transactionIndex: toQuantity(1) };
                  if (key === tx10.toLowerCase() && mode === 'bad-selector') {
                    return { ...full, to: originalTx10To, input: '0xdeadbeef' + '00'.repeat(32) };
                  }
                  if (key === tx10.toLowerCase() && mode === 'non-direct') {
                    return { ...full, to: id('router-contract').slice(0, 42), input: originalTx10Input };
                  }
                  return full;
                }
                throw new Error(`unexpected rpc ${method}`);
              },
            },
          } as never,
        ],
      ]),
    };

    await expect(readReservePage({ env }, custodyEntityId, { fromHeight: 10 })).rejects.toMatchObject({
      message: expect.stringContaining('CUSTODY_RESERVE_TX_UNAVAILABLE'),
      retryable: true,
    });
    mode = 'bad-index';
    await expect(readReservePage({ env }, custodyEntityId, { fromHeight: 10 })).rejects.toMatchObject({
      message: expect.stringContaining('CUSTODY_RESERVE_TX_UNAVAILABLE'),
      retryable: true,
    });
    mode = 'bad-selector';
    await expect(readReservePage({ env }, custodyEntityId, { fromHeight: 10 })).rejects.toMatchObject({
      message: expect.stringContaining('CUSTODY_RESERVE_TX_UNAVAILABLE'),
      retryable: true,
    });
    mode = 'non-direct';
    const page = await readReservePage({ env }, custodyEntityId, { fromHeight: 10, limit: 64 });
    expect(page.toHeight).toBe(11);
    expect(page.items).toHaveLength(1);
    expect(Number(page.items[0]!.evidence.header['number'])).toBe(11);

    const wsPort = await freePort();
    const seenHubIds: Record<string, unknown> = {};
    const wsServer = startWsDaemonStub(wsPort, seed, async (path, query) => {
      if (path.endsWith('/reserve-observer')) seenHubIds['observer'] = query?.['hubIds'];
      if (path.endsWith('/reserve-page')) seenHubIds['page'] = query?.['hubIds'];
      return resolveRuntimeAdapterRead({ env }, path, query);
    });
    const client = new DaemonRpcClient(`ws://127.0.0.1:${wsPort}/rpc`, 'test-token');
    try {
      const obs = await client.getReserveObserver(custodyEntityId, undefined, []);
      expect(obs.hubEntityIds).toEqual([]);
      expect(seenHubIds['observer']).toBe('');
      const rpcPage = await client.getReservePage(custodyEntityId, 10, []);
      expect(rpcPage.observer.hubEntityIds).toEqual([]);
      expect(seenHubIds['page']).toBe('');
    } finally {
      await client.close();
      wsServer.stop(true);
    }
  });

  test('counterexample: creditWaitingInTxn and assignDeposit enforce reserve cutover while allowing external deposits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-cutover-credit-'));
    const dbPath = join(dir, 'custody.sqlite');
    try {
      const store = new CustodyStore(dbPath, { requireReserveCutover: true });
      const userId = store.openWalletSession(walletA, 'sess-cutover-guard').userId;
      const asset = XLN_ASSETS.find(a => a.tokenId === 2)!;
      const minAmount = 10n ** BigInt(asset.decimals);

      // Unpinned cutover: reserve deposit waits, external deposit credits immediately.
      const reservePre = {
        chainId, depository, payer: reserveExample.issuer, receivingEntity: custodyEntityId,
        batchHash: id('cutover-pre-batch'), nonce: '1', kind: 'r2r' as const, hubEntityId: null,
      };
      const db = (store as unknown as { db: { run(sql: string, params: readonly unknown[]): unknown } }).db;
      db.run(
        `INSERT INTO deposits (event_key, user_id, token_id, amount_minor, description, from_entity_id, attribution_hanko, frame_height, reserve_transfer, credited, created_at)
       VALUES ('res-pre', ?, 2, ?, 'pre', ?, NULL, 95, ?, 0, 1)`,
        [userId, minAmount.toString(), reserveExample.issuer, JSON.stringify(reservePre)],
      );
      db.run(
        `INSERT INTO deposits (event_key, user_id, token_id, amount_minor, description, from_entity_id, hashlock, attribution_hanko, frame_height, reserve_transfer, credited, created_at)
       VALUES ('ext-1', ?, 2, ?, 'ext', ?, ?, NULL, 95, NULL, 0, 2)`,
        [userId, minAmount.toString(), walletA, id('ext-1-hashlock')],
      );
      store.creditWaitingDeposits();
      expect(store.getBalanceAmount(userId, 2)).toBe(minAmount);

      // Pin cutover at height 100: height 95 reserve stays blocked; height 101 reserve credits.
      ensureReserveCutoverHeight(store, 100);
      store.creditWaitingDeposits();
      expect(store.getBalanceAmount(userId, 2)).toBe(minAmount);

      const reservePost = { ...reservePre, batchHash: id('cutover-post-batch'), nonce: '2' };
      db.run(
        `INSERT INTO deposits (event_key, user_id, token_id, amount_minor, description, from_entity_id, attribution_hanko, frame_height, reserve_transfer, credited, created_at)
       VALUES ('res-post', ?, 2, ?, 'post', ?, NULL, 101, ?, 0, 3)`,
        [userId, minAmount.toString(), reserveExample.issuer, JSON.stringify(reservePost)],
      );
      store.creditWaitingDeposits();
      expect(store.getBalanceAmount(userId, 2)).toBe(minAmount * 2n);

      // assignDeposit must reject assigning a pre-cutover reserve row.
      const unassignedPre = { ...reservePre, batchHash: id('cutover-unassigned-pre'), nonce: '3' };
      db.run(
        `INSERT INTO deposits (event_key, user_id, token_id, amount_minor, description, from_entity_id, attribution_hanko, frame_height, reserve_transfer, credited, created_at)
       VALUES ('res-unassigned-pre', NULL, 2, ?, 'unassigned-pre', ?, NULL, 100, ?, 0, 4)`,
        [minAmount.toString(), reserveExample.issuer, JSON.stringify(unassignedPre)],
      );
      expect(() => store.assignDeposit('res-unassigned-pre', userId)).toThrow('CUSTODY_RESERVE_BEFORE_CUTOVER');
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('counterexample: outbox keeps pending_finality entry alive when canonical reorg inclusion exceeds tipHeight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-outbox-finality-'));
    const outboxPath = join(dir, 'outbox.sqlite');
    const outbox = new ReserveDepositOutbox(outboxPath);
    try {
      const encoded = encodeJBatch(single('r2r'));
      const fx = await fixture(encoded, 991n, 10);
      const txHash = id('outbox-reorg-tx');
      const eventKey = outbox.enqueue({
        chainId, depository, payer: reserveExample.issuer, nonce: 991n,
        batchHash: fx.receipt.batchHash, txHash, blockNumber: 10, encodedBatch: encoded,
        tag: await fx.sign('Reorg | uid:usr_reorg'),
      });
      const hankoTopic = requireDepositoryEvent('HankoBatchProcessed').topicHash.toLowerCase();
      const rpcSend: RpcSend = async (method) => {
        if (method === 'eth_getTransactionReceipt') {
          return {
            status: '0x1',
            blockNumber: toQuantity(305),
            logs: [{
              address: depository,
              topics: [hankoTopic, reserveExample.issuer.toLowerCase(), fx.receipt.batchHash.toLowerCase()],
              data: toBeHex(991n, 32),
            }],
          };
        }
        throw new Error(`unexpected rpc ${method}`);
      };
      const res = await outbox.flush('http://127.0.0.1:9', {
        tipHeight: 300,
        tipConfirmedFinalized: true,
        chainId,
        depository,
        rpcSend,
      });
      expect(res).toEqual({ delivered: 0, failed: 0 });
      expect(outbox.pending().map(entry => [entry.eventKey, entry.blockNumber])).toEqual([[eventKey, 305]]);
    } finally {
      outbox.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('counterexample: verifyRecordedReserveAttribution checks full multi-hub hubEntityIds allowlist', async () => {
    const r2cBatch = encodedR2c(hubB);
    const fx = await fixture(r2cBatch, 992n, 20);
    const env = createEmptyEnv(seed);
    const tag = await fx.sign('MultiHub | uid:usr_multihub');
    const recorded = {
      eventKey: 'recorded-multihub-992',
      stackKey: localAnchor(fx.context.observerState).stackKey,
      chainId,
      height: 20,
      depository,
      payer: reserveExample.issuer,
      receivingEntity: custodyEntityId,
      batchHash: fx.receipt.batchHash,
      nonce: 992n,
      kind: 'r2c' as const,
      hubEntityId: hubB,
    };
    const verified = await verifyRecordedReserveAttribution(recorded, tag, {
      ...withHubAllowlist(fx.context, [hubEntityId, hubB]),
      env,
    });
    expect(verified.userId).toBe('usr_multihub');
    await expect(verifyRecordedReserveAttribution({ ...recorded, hubEntityId: hubC }, tag, {
      ...withHubAllowlist(fx.context, [hubEntityId, hubB]),
      env,
    })).rejects.toThrow('CUSTODY_RESERVE_OBSERVER');
  });

  test.each(['null', 'throw'])('outbox probes late attribution past 256 blocks with RPC %s and retries unknown keys', async mode => {
    const missingReceipt: RpcSend = async () => {
      if (mode === 'throw') throw new Error('RPC_HISTORY_UNAVAILABLE');
      return null;
    };
    const dir = mkdtempSync(join(tmpdir(), 'custody-outbox-late-'));
    const outboxPath = join(dir, 'outbox.sqlite');
    const outbox = new ReserveDepositOutbox(outboxPath);
    try {
      const encoded = encodeJBatch(single('r2r'));
      const fx = await fixture(encoded, 993n, 10);
      const txHash = id('outbox-late-tx');
      const tag = await fx.sign('Late | uid:usr_late');
      const eventKey = outbox.enqueue({
        chainId, depository, payer: reserveExample.issuer, nonce: 993n,
        batchHash: fx.receipt.batchHash, txHash, blockNumber: 10, encodedBatch: encoded, tag,
      });
      const hankoTopic = requireDepositoryEvent('HankoBatchProcessed').topicHash.toLowerCase();
      const sentPayloads: unknown[] = [];
      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;

      // 1) Unfinalized tip + RPC returns null receipt past 256 blocks: never POST, keep pending.
      const unfinalizedNullRes = await outbox.flush('http://127.0.0.1:9', {
        tipHeight: 300,
        tipConfirmedFinalized: false,
        chainId,
        depository,
        fetchImpl: mockFetch,
        rpcSend: missingReceipt,
      });
      expect(unfinalizedNullRes).toEqual({ delivered: 0, failed: 1 });
      expect(outbox.pending().map(entry => entry.eventKey)).toEqual([eventKey]);
      expect(sentPayloads).toEqual([]);

      // 2) Confirmed finalized domain + pruned RPC + Custody 400 NOT_RECORDED:
      // attempts { eventKey, tag } and keeps pending (failed_at = NULL) for retry.
      const notRecordedRes = await outbox.flush('http://127.0.0.1:9', {
        tipHeight: 300,
        tipConfirmedFinalized: true,
        chainId,
        depository,
        fetchImpl: Object.assign(
          async (_url: string | URL | Request, init?: RequestInit) => {
            sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
            return new Response(JSON.stringify({ ok: false, error: 'CUSTODY_RESERVE_NOT_RECORDED' }), {
              status: 400, headers: { 'content-type': 'application/json' },
            });
          },
          { preconnect: () => {} },
        ) as typeof fetch,
        rpcSend: missingReceipt,
      });
      expect(notRecordedRes).toEqual({ delivered: 0, failed: 1 });
      expect(outbox.pending().map(entry => entry.eventKey)).toEqual([eventKey]);
      expect(sentPayloads).toEqual([{ eventKey, tag }]);

      // 3) Confirmed finalized domain + pruned RPC + Custody 200 { ok: true }:
      // delivers late attribution even when sender RPC pruned the receipt.
      sentPayloads.length = 0;
      const prunedDeliveredRes = await outbox.flush('http://127.0.0.1:9', {
        tipHeight: 300,
        tipConfirmedFinalized: true,
        chainId,
        depository,
        fetchImpl: mockFetch,
        rpcSend: missingReceipt,
      });
      expect(prunedDeliveredRes).toEqual({ delivered: 1, failed: 0 });
      expect(outbox.pending()).toEqual([]);
      expect(sentPayloads).toEqual([{ eventKey, tag }]);

      // 4) Re-enqueue fresh row and verify confirmed receipt path still POSTs { eventKey, tag }.
      sentPayloads.length = 0;
      const fx2 = await fixture(encoded, 995n, 10);
      const txHash2 = id('outbox-late-tx-2');
      const tag2 = await fx2.sign('Late2 | uid:usr_late_2');
      const eventKey2 = outbox.enqueue({
        chainId, depository, payer: reserveExample.issuer, nonce: 995n,
        batchHash: fx2.receipt.batchHash, txHash: txHash2, blockNumber: 10, encodedBatch: encoded, tag: tag2,
      });
      const confirmedRes = await outbox.flush('http://127.0.0.1:9', {
        tipHeight: 300,
        tipConfirmedFinalized: true,
        chainId,
        depository,
        fetchImpl: mockFetch,
        rpcSend: async (method) => {
          if (method === 'eth_getTransactionReceipt') {
            return {
              status: '0x1',
              blockNumber: toQuantity(10),
              logs: [{
                address: depository,
                topics: [hankoTopic, reserveExample.issuer.toLowerCase(), fx2.receipt.batchHash.toLowerCase()],
                data: toBeHex(995n, 32),
              }],
            };
          }
          throw new Error(`unexpected rpc ${method}`);
        },
      });
      expect(confirmedRes).toEqual({ delivered: 1, failed: 0 });
      expect(outbox.pending()).toEqual([]);
      expect(sentPayloads).toEqual([{ eventKey: eventKey2, tag: tag2 }]);
    } finally {
      outbox.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('counterexample: outbox permits reorg txHash replacement for identical batch and rejects non-JSON HTTP 200 late ack', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-outbox-rc3-'));
    const outboxPath = join(dir, 'outbox.sqlite');
    const outbox = new ReserveDepositOutbox(outboxPath);
    try {
      const encoded = encodeJBatch(single('r2r'));
      const fx = await fixture(encoded, 994n, 10);
      const txHashA = id('outbox-reorg-tx-a');
      const txHashB = id('outbox-reorg-tx-b');
      const tag = await fx.sign('Reorg | uid:usr_reorg');
      const eventKey = outbox.enqueue({
        chainId, depository, payer: reserveExample.issuer, nonce: 994n,
        batchHash: fx.receipt.batchHash, txHash: txHashA, blockNumber: 10, encodedBatch: encoded, tag,
      });
      // Replacing txHash for the exact same (batchHash, encodedBatch, tag) updates locator on pending entry.
      expect(outbox.enqueue({
        chainId, depository, payer: reserveExample.issuer, nonce: 994n,
        batchHash: fx.receipt.batchHash, txHash: txHashB, blockNumber: 12, encodedBatch: encoded, tag,
      })).toBe(eventKey);
      expect(outbox.pending()[0]).toMatchObject({ eventKey, txHash: txHashB, blockNumber: 12 });

      const hankoTopic = requireDepositoryEvent('HankoBatchProcessed').topicHash.toLowerCase();
      const seenTxQueries: string[] = [];
      const rpcSend = async (method: string, params: unknown[]) => {
        if (method === 'eth_getTransactionReceipt') {
          seenTxQueries.push(String(params[0]).toLowerCase());
          return {
            status: '0x1',
            blockNumber: toQuantity(12),
            logs: [{
              address: depository,
              topics: [hankoTopic, reserveExample.issuer.toLowerCase(), fx.receipt.batchHash.toLowerCase()],
              data: toBeHex(994n, 32),
            }],
          };
        }
        throw new Error(`unexpected rpc ${method}`);
      };

      // HTTP 200 HTML maintenance page must NOT mark delivered_at.
      const htmlRes = await outbox.flush('http://127.0.0.1:9', {
        tipHeight: 300,
        tipConfirmedFinalized: true,
        chainId,
        depository,
        rpcSend,
        fetchImpl: Object.assign(
          async () => new Response('<html>maintenance</html>', {
            status: 200, headers: { 'content-type': 'text/html' },
          }),
          { preconnect: () => {} },
        ) as typeof fetch,
      });
      expect(htmlRes).toEqual({ delivered: 0, failed: 1 });
      expect(outbox.pending()).toHaveLength(1);
      expect(seenTxQueries).toEqual([txHashB.toLowerCase()]);

      // Subsequent HTTP 200 { ok: true } marks delivered.
      const okRes = await outbox.flush('http://127.0.0.1:9', {
        tipHeight: 300,
        tipConfirmedFinalized: true,
        chainId,
        depository,
        rpcSend,
        fetchImpl: Object.assign(
          async () => new Response(JSON.stringify({ ok: true }), {
            status: 200, headers: { 'content-type': 'application/json' },
          }),
          { preconnect: () => {} },
        ) as typeof fetch,
      });
      expect(okRes).toEqual({ delivered: 1, failed: 0 });
      expect(outbox.pending()).toEqual([]);

      // Once delivered, changing txHash is a binding conflict.
      expect(() => outbox.enqueue({
        chainId, depository, payer: reserveExample.issuer, nonce: 994n,
        batchHash: fx.receipt.batchHash, txHash: txHashA, blockNumber: 12, encodedBatch: encoded, tag,
      })).toThrow('CUSTODY_OUTBOX_BINDING_CONFLICT');
    } finally {
      outbox.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('RC4: verifyRecordedReserveAttribution rejects observer behind recorded.height', async () => {
    const encoded = encodeJBatch(single('r2r'));
    const fx = await fixture(encoded, 996n, 20);
    const tag = await fx.sign('Height | uid:usr_lag');
    const env = createEmptyEnv('test test test test test test test test test test test junk');
    const recorded = {
      eventKey: `j:${chainId}:${depository}:996`,
      stackKey: fx.context.observerState.certifiedBoardState!.stackKey,
      chainId,
      height: 120,
      depository,
      payer: reserveExample.issuer,
      receivingEntity: custodyEntityId,
      batchHash: fx.receipt.batchHash,
      nonce: 996n,
      kind: 'r2r' as const,
      hubEntityId: null,
    };
    await expect(verifyRecordedReserveAttribution(recorded, tag, {
      ...fx.context,
      env,
    })).rejects.toThrow('CUSTODY_RESERVE_OBSERVER');
  });

  test('RC10 (astra-03 #1): assignDeposit protects signed-tagged deposit from reassignment to another user', () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-assign-guard-'));
    const dbPath = join(dir, 'custody.sqlite');
    try {
      const store = new CustodyStore(dbPath);
      const alice = store.openWalletSession(walletA, 'sess-assign-alice').userId;
      const bob = store.openWalletSession(walletB, 'sess-assign-bob').userId;
      const asset = XLN_ASSETS.find(a => a.tokenId === 2)!;
      const minAmount = 10n ** BigInt(asset.decimals);
      const db = (store as unknown as { db: { run(sql: string, params: readonly unknown[]): unknown } }).db;
      const reserveTransfer = {
        chainId, depository, payer: reserveExample.issuer, receivingEntity: custodyEntityId,
        batchHash: id('assign-guard-batch'), nonce: '7', kind: 'r2r' as const, hubEntityId: null,
      };
      const eventKey = 'res-signed-alice';
      db.run(
        `INSERT INTO deposits (event_key, user_id, token_id, amount_minor, description, from_entity_id, attribution_hanko, frame_height, reserve_transfer, credited, created_at)
       VALUES (?, NULL, 2, ?, ?, ?, ?, 120, ?, 0, 1)`,
        [eventKey, minAmount.toString(), `Tag | uid:${alice}`, reserveExample.issuer, '0x' + 'aa'.repeat(65), JSON.stringify(reserveTransfer)],
      );
      expect(() => store.assignDeposit(eventKey, bob)).toThrow('CUSTODY_RESERVE_ALREADY_ASSIGNED');
      store.assignDeposit(eventKey, alice);
      expect(store.getBalanceAmount(alice, 2)).toBe(minAmount);
      expect(store.getBalanceAmount(bob, 2)).toBe(0n);

      const untaggedKey = 'res-signed-no-uid';
      db.run(
        `INSERT INTO deposits (event_key, user_id, token_id, amount_minor, description, from_entity_id, attribution_hanko, frame_height, reserve_transfer, credited, created_at)
       VALUES (?, NULL, 2, ?, 'signed without uid', ?, ?, 121, ?, 0, 2)`,
        [untaggedKey, minAmount.toString(), reserveExample.issuer, '0x' + 'bb'.repeat(65), JSON.stringify({ ...reserveTransfer, batchHash: id('assign-guard-batch-2'), nonce: '8' })],
      );
      expect(() => store.assignDeposit(untaggedKey, bob)).toThrow('CUSTODY_RESERVE_ALREADY_ASSIGNED');
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('RC10 (astra-03 #2): pending_finality reports pendingCount === 1 and send-reserve-tag CLI exits 1 with ok: false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-cli-finality-'));
    const outboxPath = join(dir, 'outbox.sqlite');
    const encoded = encodeJBatch(single('r2r'));
    const fx = await fixture(encoded, 997n, 10);
    const tag = await fx.sign('PendingCli | uid:usr_pending_cli');
    const txHash = id('outbox-cli-finality-tx');
    const hankoTopic = requireDepositoryEvent('HankoBatchProcessed').topicHash.toLowerCase();
    const rpcServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const payload = (await req.json()) as { id?: unknown; method?: string } | Array<{ id?: unknown; method?: string }>;
        const handleOne = (body: { id?: unknown; method?: string }) => {
          if (body.method === 'eth_chainId') {
            return { jsonrpc: '2.0', id: body.id ?? 1, result: toQuantity(chainId) };
          }
          if (body.method === 'eth_getTransactionReceipt') {
            return {
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: {
                status: '0x1',
                blockNumber: toQuantity(305),
                logs: [{
                  address: depository,
                  topics: [hankoTopic, reserveExample.issuer.toLowerCase(), fx.receipt.batchHash.toLowerCase()],
                  data: toBeHex(997n, 32),
                }],
              },
            };
          }
          return { jsonrpc: '2.0', id: body.id ?? 1, error: { code: -32601, message: `unexpected rpc ${String(body.method)}` } };
        };
        return Response.json(Array.isArray(payload) ? payload.map(handleOne) : handleOne(payload));
      },
    });
    const custodyServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return Response.json({ custody: { lastFinalizedJHeight: 300, chainId, depository } });
      },
    });
    try {
      const rpcSend: RpcSend = async (method) => {
        if (method === 'eth_getTransactionReceipt') {
          return {
            status: '0x1',
            blockNumber: toQuantity(305),
            logs: [{
              address: depository,
              topics: [hankoTopic, reserveExample.issuer.toLowerCase(), fx.receipt.batchHash.toLowerCase()],
              data: toBeHex(997n, 32),
            }],
          };
        }
        throw new Error(`unexpected rpc ${method}`);
      };
      const helperRes = await enqueueAndFlushReserveTag({
        outboxPath,
        custodyUrl: custodyServer.url.origin,
        tipHeight: 300,
        tipConfirmedFinalized: true,
        chainId,
        depository,
        rpcSend,
        entry: {
          chainId, depository, payer: reserveExample.issuer, nonce: 997n,
          batchHash: fx.receipt.batchHash, txHash, blockNumber: 10, encodedBatch: encoded, tag,
        },
      });
      expect(helperRes).toEqual({ eventKey: helperRes.eventKey, delivered: 0, failed: 0, pendingCount: 1 });

      const outboxCliPath = join(import.meta.dir, '../../onchain/outbox.ts');
      const proc = Bun.spawn(
        [
          process.execPath,
          outboxCliPath,
          '--outbox', outboxPath,
          '--custody-url', custodyServer.url.origin,
          '--rpc-url', rpcServer.url.origin,
          '--chain-id', String(chainId),
          '--depository', depository,
          '--tip-height', '300',
          '--tip-finalized',
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(stderr).toBe('');
      expect(exitCode).toBe(1);
      const parsed = JSON.parse(stdout.trim()) as { ok: boolean; delivered: number; failed: number; pendingCount: number };
      expect(parsed.ok).toBe(false);
      expect(parsed.delivered).toBe(0);
      expect(parsed.failed).toBe(0);
      expect(parsed.pendingCount).toBe(1);
    } finally {
      rpcServer.stop(true);
      custodyServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
