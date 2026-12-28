import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bloom } from '@ethereumjs/vm';
import { getBytes, hexlify, id, toBeHex, toQuantity, ZeroHash } from 'ethers';
import { cloneEntityState } from '../../../core/__tests__/helpers/entity-account-map';
import { sealedHeader } from '../../../core/__tests__/helpers/jurisdiction/sealed-header';
import { deriveSignerAddressSync } from '../../../core/account/crypto';
import { ethereumHeaderHash } from '../../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import { computeBatchHankoHash, encodeJBatch } from '../../../core/jurisdiction/machine/batch';
import { computeCanonicalReceiptsRoot } from '../../../core/jurisdiction/machine/receipt-codec';
import { resolveRuntimeAdapterRead } from '../../../core/node/api/runtime-adapter/resolve';
import { createEmptyEnv } from '../../../core/runtime';
import { DaemonRpcClient } from '../../daemon-client';
import { claimCustodyStoreIdentity } from '../../identity/claim';
import { custodyEntityPin } from '../../identity/pin';
import { decodeVerifiedReserveTransfer } from '../../onchain/attribution';
import { fixture, reserveExample, single } from '../../onchain/attribution.fixture';
import { ensureReserveCutoverHeight, recordReserveTransfer, reserveCutoverHeight } from '../../onchain/ledger';
import { buildReserveEvidence, enqueueAndFlushReserveTag, ReserveDepositOutbox, type RpcSend } from '../../onchain/outbox';
import { CustodyStore } from '../../store';
import {
  type ReserveSuite, custodyEntityId, chainId, depository, walletA, walletB, depositoryIface,
  requireDepositoryEvent, freePort, buildChainBlocks, startWsDaemonStub, type CustodyHealth,
  waitForHealth, waitForSync, waitForReserveCursor, spawnCustodyService,
} from './reserve-fixtures';

export function registerFinality({ expect, test }: ReserveSuite): void {
  test('Counterexample D: outbox uses custody health anchor over ahead RPC head, compacts headers, matches multi-log, blocks terminated re-enqueue, enforces symmetric cutover, and skips unlisted tokens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-ce-d-'));
    const dbPath = join(dir, 'custody.sqlite');
    const outboxPath = join(dir, 'outbox.sqlite');
    const runtimeSeed = 'test test test test test test test test test test test junk';
    const [wsPort, httpPort] = [await freePort(), await freePort()];
    let wsServer: ReturnType<typeof startWsDaemonStub> | null = null;
    let proc: ReturnType<typeof spawnCustodyService> | null = null;
    let outbox = new ReserveDepositOutbox(outboxPath);
    try {
      claimCustodyStoreIdentity(dbPath, custodyEntityPin('testnet', custodyEntityId, new DaemonRpcClient('', '', runtimeSeed).ownerRuntimeId!));

      // Seed cutover at 49 + pre-cutover assigned height-7 transfer to verify symmetric CUSTODY_RESERVE_BEFORE_CUTOVER.
      const r2rBatch = encodeJBatch(single('r2r'));
      const fxPre7 = await fixture(r2rBatch, 901n, 7);
      let store = new CustodyStore(dbPath);
      const preUser = store.openWalletSession(walletA, 'sess-ce-d').userId;
      const pre7Transfer = decodeVerifiedReserveTransfer(fxPre7.receipt, r2rBatch, fxPre7.context);
      expect(recordReserveTransfer(store, pre7Transfer)).toBe(true);
      store.assignDeposit(pre7Transfer.eventKey, preUser);
      store.close();
      store = new CustodyStore(dbPath, { requireReserveCutover: true });
      ensureReserveCutoverHeight(store, 49);
      expect(() => recordReserveTransfer(store, pre7Transfer)).toThrow('CUSTODY_RESERVE_BEFORE_CUTOVER');

      // Unlisted token_id = 999 tagged row is skipped cleanly by claimTaggedPendingDeposits & openWalletSession.
      const unlistedOwner = 'usr_unlisted_token';
      store.db.run(
        `INSERT INTO deposits(event_key, user_id, token_id, amount_minor, from_entity_id, frame_height, created_at,
       description, reserve_transfer, attribution_hanko, credited)
       VALUES (?, NULL, 999, '100', ?, 60, ?, ?, '{}', ?, 0)`,
        ['reserve:unlisted-999', reserveExample.issuer, Date.now(), `Unlisted | uid:${unlistedOwner}`, '0x' + '22'.repeat(65)],
      );
      store.db.run('INSERT INTO wallet_owners(runtime_id,user_id) VALUES (?,?)', [walletB, unlistedOwner]);
      expect(store.claimTaggedPendingDeposits()).toBe(0);
      expect(store.claimTaggedPendingDeposits(unlistedOwner)).toBe(0);
      expect(() => store.openWalletSession(walletB, 'sess-unlisted')).not.toThrow();
      expect(store.unassignedDeposits().map(row => row.id)).toContain('reserve:unlisted-999');
      store.close();

      // Build clean block 50..51 chain (with extra header arrays) for live Custody + outbox delivery.
      const fx50 = await fixture(r2rBatch, 902n, 50);
      const txHash50 = id('ce-d-tx-50');
      const otherIssuer = toBeHex(999n, 32);
      const otherBatchHash = id('other-batch');
      const hankoEvent = requireDepositoryEvent('HankoBatchProcessed');
      const singleLogs = [
        { address: depository, ...depositoryIface.encodeEventLog(hankoEvent, [reserveExample.issuer, fx50.receipt.batchHash, 902n]) },
      ];
      const multiLogs = [
        { address: depository, ...depositoryIface.encodeEventLog(hankoEvent, [otherIssuer, otherBatchHash, 998n]) },
        { address: depository, ...depositoryIface.encodeEventLog(hankoEvent, [reserveExample.issuer, fx50.receipt.batchHash, 902n]) },
      ];
      const makeBlock50Chain = async (logsFor50: typeof singleLogs) => {
        const bloom = new Bloom();
        for (const log of logsFor50) for (const v of [log.address, ...log.topics]) bloom.add(getBytes(v));
        const emptyRoot = await computeCanonicalReceiptsRoot([]);
        const headers = new Map<number, Record<string, unknown>>();
        const receipts = new Map<number, unknown[]>();
        const txs = new Map<string, { hash: string; transactionIndex: string; to: string; input: string; blockHash: string }>();
        let parent = id('ce-d-genesis');
        for (let h = 1; h <= 51; h++) {
          const rs = h === 50
            ? [{
                transactionHash: txHash50,
                transactionIndex: toQuantity(0),
                blockNumber: toQuantity(h),
                blockHash: ZeroHash,
                type: '0x2',
                status: '0x1',
                cumulativeGasUsed: toQuantity(100_000),
                logsBloom: hexlify(bloom.bitvector),
                logs: logsFor50.map((log, idx) => ({
                  ...log, blockNumber: toQuantity(h), blockHash: ZeroHash, transactionHash: txHash50, transactionIndex: toQuantity(0), logIndex: toQuantity(idx),
                })),
              }]
            : [];
          const root = rs.length > 0 ? await computeCanonicalReceiptsRoot(rs as never) : emptyRoot;
          const hdr = sealedHeader({ number: h, parentHash: parent, stateRoot: id(`ce-d-st-${h}`), receiptsRoot: root });
          hdr['timestamp'] = toQuantity(h);
          hdr['logsBloom'] = rs[0] ? rs[0].logsBloom : '0x' + '00'.repeat(256);
          hdr['transactions'] = h === 50 ? [txHash50] : [];
          hdr['uncles'] = [];
          hdr['withdrawals'] = [];
          hdr['hash'] = ethereumHeaderHash(hdr);
          for (const r of rs) {
            r.blockHash = String(hdr['hash']);
            for (const l of r.logs) l.blockHash = String(hdr['hash']);
          }
          if (h === 50) {
            txs.set(txHash50.toLowerCase(), {
              hash: txHash50.toLowerCase(),
              transactionIndex: toQuantity(0),
              to: depository,
              input: depositoryIface.encodeFunctionData('processBatch', [reserveExample.issuer, r2rBatch, '0x', 902n]),
              blockHash: String(hdr['hash']),
            });
          }
          headers.set(h, hdr);
          receipts.set(h, rs);
          parent = String(hdr['hash']);
        }
        return { headers, receipts, txs, tipHash: parent };
      };
      const liveChain = await makeBlock50Chain(singleLogs);
      const multiChain = await makeBlock50Chain(multiLogs);

      const multiRpcSend: RpcSend = async (method, params) => {
        if (method === 'eth_getBlockByNumber') return multiChain.headers.get(Number(params[0])) ?? null;
        if (method === 'eth_getBlockReceipts') return multiChain.receipts.get(Number(params[0])) ?? null;
        if (method === 'eth_getTransactionByHash') return multiChain.txs.get(String(params[0]).toLowerCase()) ?? null;
        throw new Error(`unexpected rpc ${method}`);
      };

      // Compact headers strip transactions/uncles/withdrawals while preserving header hash; multi-log selects index 1.
      const built = await buildReserveEvidence(50, txHash50, 51, multiRpcSend, depository, {
        payer: reserveExample.issuer,
        batchHash: fx50.receipt.batchHash,
        nonce: 902n,
      });
      expect(built.proof.receiptLogIndex).toBe(1);
      expect('transactions' in built.header).toBe(false);
      expect('uncles' in built.header).toBe(false);
      expect('withdrawals' in built.header).toBe(false);
      expect(ethereumHeaderHash(built.header)).toBe(String(built.header['hash']));
      expect(built.descendants).toHaveLength(1);
      expect('transactions' in built.descendants![0]!).toBe(false);
      expect('uncles' in built.descendants![0]!).toBe(false);
      expect('withdrawals' in built.descendants![0]!).toBe(false);
      expect(ethereumHeaderHash(built.descendants![0]!)).toBe(String(built.descendants![0]!['hash']));

      let ethBlockNumberCalled = false;
      const rpcSend: RpcSend = async (method, params) => {
        if (method === 'eth_blockNumber') {
          ethBlockNumberCalled = true;
          return toQuantity(307);
        }
        if (method === 'eth_getBlockByNumber') return liveChain.headers.get(Number(params[0])) ?? null;
        if (method === 'eth_getBlockReceipts') return liveChain.receipts.get(Number(params[0])) ?? null;
        if (method === 'eth_getTransactionByHash') return liveChain.txs.get(String(params[0]).toLowerCase()) ?? null;
        if (method === 'eth_getTransactionReceipt') return null;
        throw new Error(`unexpected rpc ${method}`);
      };

      // Start Custody anchored at finalized height 51 while RPC eth_blockNumber returns 307 (> 50 + 256).
      const env = createEmptyEnv(runtimeSeed);
      const state = cloneEntityState(fx50.context.observerState);
      state.accounts = new Map() as never;
      state.lastFinalizedJHeight = 51;
      state.jHistoryFinality = { ...state.jHistoryFinality!, finalizedThroughHeight: 51, tipBlockHash: liveChain.tipHash };
      state.certifiedBoardState = { ...state.certifiedBoardState!, finalizedJHeight: 51, finalizedJBlockHash: liveChain.tipHash };
      env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: deriveSignerAddressSync(runtimeSeed, '1'), state } as never);
      env.infrastructure = {
        liveJAdapters: new Map([[state.config.jurisdiction!.name, { provider: { send: rpcSend } } as never]]),
      };
      wsServer = startWsDaemonStub(wsPort, runtimeSeed, async (path, query) => {
        if (path === 'frame-receipts') {
          const from = Number(query?.['fromHeight'] ?? 1);
          return { fromHeight: from, toHeight: Math.max(0, from - 1), returned: 0, receipts: [] };
        }
        return resolveRuntimeAdapterRead({ env }, path, query);
      });

      const origin = `http://127.0.0.1:${httpPort}`;
      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed });
      const ready = await waitForReserveCursor(origin, 51);
      expect(ready.custody.lastFinalizedJHeight).toBe(51);

      const tag50 = await fx50.sign(`CE-D | uid:${preUser}`);
      const entry50 = {
        chainId, depository, payer: reserveExample.issuer, nonce: 902n,
        batchHash: fx50.receipt.batchHash, txHash: txHash50, blockNumber: 50, encodedBatch: r2rBatch, tag: tag50,
      };
      const delivered = await enqueueAndFlushReserveTag({ outboxPath, custodyUrl: origin, rpcSend, entry: entry50 });
      expect(delivered).toMatchObject({ delivered: 1, failed: 0, pendingCount: 0 });
      expect(ethBlockNumberCalled).toBe(false);

      outbox.close();
      outbox = new ReserveDepositOutbox(outboxPath);
      const deliveredRow = outbox.db
        .query<{ delivered_at: number | null; failed_at: number | null }, [string]>(
          'SELECT delivered_at, failed_at FROM reserve_outbox WHERE event_key = ?',
        )
        .get(delivered.eventKey!);
      expect(deliveredRow?.delivered_at).not.toBeNull();
      expect(deliveredRow?.failed_at).toBeNull();

      // Re-enqueuing an entry whose failed_at !== null throws CUSTODY_OUTBOX_ENTRY_TERMINATED.
      // Late attribution of a confirmed pre-cutover batch returns 400 CUSTODY_RESERVE_BEFORE_CUTOVER -> terminal.
      const fx51 = await fixture(r2rBatch, 903n, 50);
      const termTxHash = id('ce-d-term-tx');
      const hankoTopic = requireDepositoryEvent('HankoBatchProcessed').topicHash.toLowerCase();
      const termRpcSend: RpcSend = async (method, params) => {
        if (method === 'eth_getTransactionReceipt' && String(params[0]).toLowerCase() === termTxHash.toLowerCase()) {
          return {
            status: '0x1',
            blockNumber: toQuantity(50),
            logs: [{
              address: depository,
              topics: [hankoTopic, reserveExample.issuer.toLowerCase(), fx51.receipt.batchHash.toLowerCase()],
              data: toBeHex(903n, 32),
            }],
          };
        }
        return rpcSend(method, params);
      };
      const termEntry = {
        chainId, depository, payer: reserveExample.issuer, nonce: 903n,
        batchHash: fx51.receipt.batchHash, txHash: termTxHash, blockNumber: 50, encodedBatch: r2rBatch,
        tag: await fx51.sign(`Term | uid:${preUser}`),
      };
      const termFetch = (async () =>
        new Response(JSON.stringify({ ok: false, error: 'CUSTODY_RESERVE_BEFORE_CUTOVER' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch;
      outbox.enqueue(termEntry);
      const expired = await outbox.flush(origin, {
        tipHeight: 307, tipConfirmedFinalized: true, chainId, depository, rpcSend: termRpcSend, fetchImpl: termFetch,
      });
      expect(expired).toEqual({ delivered: 0, failed: 1 });
      expect(() => outbox.enqueue(termEntry)).toThrow('CUSTODY_OUTBOX_ENTRY_TERMINATED');
    } finally {
      outbox.close();
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  test('Counterexample E: malformed finality never updates health/cutover and corrupt persisted cutover throws loudly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-ce-e-'));
    const dbPath = join(dir, 'custody.sqlite');
    const runtimeSeed = 'test test test test test test test test test test test junk';
    const [wsPort, httpPort] = [await freePort(), await freePort()];
    let wsServer: ReturnType<typeof startWsDaemonStub> | null = null;
    let proc: ReturnType<typeof spawnCustodyService> | null = null;
    try {
      claimCustodyStoreIdentity(dbPath, custodyEntityPin('testnet', custodyEntityId, new DaemonRpcClient('', '', runtimeSeed).ownerRuntimeId!));

      const r2rBatch = encodeJBatch(single('r2r'));
      const fx8 = await fixture(r2rBatch, 1001n, 8);
      const fxTip9 = await fixture(r2rBatch, 1002n, 9);
      const chain = await buildChainBlocks(1, 9, id('ce-e-genesis'), new Map([
        [8, { txHash: id('ce-e-tx-8'), issuer: reserveExample.issuer, batchHash: fx8.receipt.batchHash, nonce: 1001n, encodedBatch: r2rBatch }],
      ]));
      const rpcSend: RpcSend = async (method, params) => {
        if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
        if (method === 'eth_getBlockReceipts') return chain.receipts.get(Number(params[0])) ?? null;
        if (method === 'eth_getTransactionByHash') return chain.txs.get(String(params[0]).toLowerCase()) ?? null;
        throw new Error(`unexpected rpc ${method}`);
      };
      const evidence8 = await buildReserveEvidence(8, id('ce-e-tx-8'), 9, rpcSend, depository);

      const env = createEmptyEnv(runtimeSeed);
      const state = cloneEntityState(fxTip9.context.observerState);
      state.accounts = new Map() as never;
      state.lastFinalizedJHeight = 300;
      state.jHistoryFinality = { ...fxTip9.context.observerState.jHistoryFinality!, finalizedThroughHeight: 9, tipBlockHash: '0x01' };
      env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: deriveSignerAddressSync(runtimeSeed, '1'), state } as never);
      env.infrastructure = {
        liveJAdapters: new Map([[state.config.jurisdiction!.name, { provider: { send: rpcSend } } as never]]),
      };

      let reserveObserverCalls = 0;
      wsServer = startWsDaemonStub(wsPort, runtimeSeed, async (path, query) => {
        if (path === 'frame-receipts') {
          const from = Number(query?.['fromHeight'] ?? 1);
          return { fromHeight: from, toHeight: Math.max(0, from - 1), returned: 0, receipts: [] };
        }
        if (path.endsWith('/reserve-observer')) {
          reserveObserverCalls += 1;
        }
        return resolveRuntimeAdapterRead({ env }, path, query);
      });

      const origin = `http://127.0.0.1:${httpPort}`;
      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed });
      await waitForSync(origin);
      for (let i = 0; i < 50; i++) {
        if (reserveObserverCalls >= 1) break;
        await Bun.sleep(100);
      }

      const badHealth = await waitForHealth(origin);
      expect(badHealth.custody.lastFinalizedJHeight).toBeNull();
      expect(badHealth.custody.reserveCutoverHeight).toBeNull();
      expect(badHealth.custody.lastReserveSyncOkAt).toBeNull();

      const mismatchRes = await fetch(`${origin}/api/reserve-deposit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ evidence: evidence8, encodedBatch: r2rBatch }),
      });
      expect(mismatchRes.status).toBe(503);
      expect(await mismatchRes.json()).toMatchObject({ ok: false, error: 'CUSTODY_RESERVE_ANCHOR_NOT_READY' });

      // Zero bytes32 tipBlockHash is also rejected as unready.
      state.jHistoryFinality = { ...fxTip9.context.observerState.jHistoryFinality!, finalizedThroughHeight: 300, tipBlockHash: ZeroHash };
      const zeroHashRes = await fetch(`${origin}/api/reserve-deposit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ evidence: evidence8, encodedBatch: r2rBatch }),
      });
      expect(zeroHashRes.status).toBe(503);
      expect(await zeroHashRes.json()).toMatchObject({ ok: false, error: 'CUSTODY_RESERVE_ANCHOR_NOT_READY' });

      const stillBadHealth = await waitForHealth(origin);
      expect(stillBadHealth.custody.lastFinalizedJHeight).toBeNull();
      expect(stillBadHealth.custody.reserveCutoverHeight).toBeNull();
      expect(stillBadHealth.custody.lastReserveSyncOkAt).toBeNull();

      proc.kill('SIGTERM');
      await proc.exited;
      proc = null;

      // Corrupt persisted reserve_cutover_j_height = 0 must throw loudly in both ledger and store.
      const corruptStore = new CustodyStore(dbPath, { requireReserveCutover: true });
      try {
        corruptStore.setStateNumber('reserve_cutover_j_height', 0);
        expect(() => reserveCutoverHeight(corruptStore)).toThrow('CUSTODY_RESERVE_CUTOVER_INVALID:0');
        expect(() => corruptStore.claimTaggedPendingDeposits()).toThrow('CUSTODY_RESERVE_CUTOVER_INVALID:0');
      } finally {
        corruptStore.close();
      }
    } finally {
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  test('Counterexample F: observer finality refreshes /api/health independently of failing reserve-page RPC and allows outbox delivery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-ce-f-'));
    const dbPath = join(dir, 'custody.sqlite');
    const outboxPath = join(dir, 'outbox.sqlite');
    const runtimeSeed = 'test test test test test test test test test test test junk';
    const [wsPort, httpPort] = [await freePort(), await freePort()];
    let wsServer: ReturnType<typeof startWsDaemonStub> | null = null;
    let proc: ReturnType<typeof spawnCustodyService> | null = null;
    try {
      claimCustodyStoreIdentity(dbPath, custodyEntityPin('testnet', custodyEntityId, new DaemonRpcClient('', '', runtimeSeed).ownerRuntimeId!));

      const r2rBatch = encodeJBatch(single('r2r'));
      const fx50 = await fixture(r2rBatch, 1101n, 50);
      const txHash50 = id('ce-f-tx-50');
      const chain = await buildChainBlocks(1, 50, id('ce-f-genesis'), new Map([
        [50, { txHash: txHash50, issuer: reserveExample.issuer, batchHash: fx50.receipt.batchHash, nonce: 1101n, encodedBatch: r2rBatch }],
      ]));
      const rpcSend: RpcSend = async (method, params) => {
        if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
        if (method === 'eth_getBlockReceipts') return chain.receipts.get(Number(params[0])) ?? null;
        if (method === 'eth_getTransactionByHash') return chain.txs.get(String(params[0]).toLowerCase()) ?? null;
        throw new Error(`unexpected rpc ${method}`);
      };

      const env = createEmptyEnv(runtimeSeed);
      const state = cloneEntityState(fx50.context.observerState);
      state.accounts = new Map() as never;
      state.lastFinalizedJHeight = 0;
      delete state.jHistoryFinality;
      delete state.certifiedBoardState;
      env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: deriveSignerAddressSync(runtimeSeed, '1'), state } as never);

      let reserveObserverCalls = 0;
      wsServer = startWsDaemonStub(wsPort, runtimeSeed, async (path, query) => {
        if (path === 'frame-receipts') {
          const from = Number(query?.['fromHeight'] ?? 1);
          return { fromHeight: from, toHeight: Math.max(0, from - 1), returned: 0, receipts: [] };
        }
        if (path.endsWith('/reserve-observer')) {
          reserveObserverCalls += 1;
        }
        if (path.endsWith('/reserve-page')) {
          throw new Error('CUSTODY_RESERVE_RPC_UNAVAILABLE');
        }
        return resolveRuntimeAdapterRead({ env }, path, query);
      });

      const origin = `http://127.0.0.1:${httpPort}`;
      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed });
      await waitForSync(origin);
      for (let i = 0; i < 50; i++) {
        if (reserveObserverCalls >= 1) break;
        await Bun.sleep(100);
      }
      const waitingHealth = await waitForHealth(origin);
      expect(waitingHealth.custody.reserveCutoverHeight).toBeNull();
      expect(waitingHealth.custody.lastReserveSyncOkAt).toBeNull();

      // Stop, pin cutover at 49, then restart with observer at 50 while daemon reserve-page fails with CUSTODY_RESERVE_RPC_UNAVAILABLE.
      proc.kill('SIGTERM');
      await proc.exited;
      proc = null;

      const pinned = new CustodyStore(dbPath);
      ensureReserveCutoverHeight(pinned, 49);
      pinned.close();

      state.lastFinalizedJHeight = 50;
      state.jHistoryFinality = { ...fx50.context.observerState.jHistoryFinality!, finalizedThroughHeight: 50, tipBlockHash: chain.tipHash };
      state.certifiedBoardState = { ...fx50.context.observerState.certifiedBoardState!, finalizedJHeight: 50, finalizedJBlockHash: chain.tipHash };

      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed });
      let refreshedHealth: CustodyHealth | null = null;
      for (let i = 0; i < 100; i++) {
        const h = await waitForHealth(origin);
        if (h.custody.lastFinalizedJHeight === 50 && h.custody.lastReserveSyncError?.includes('CUSTODY_RESERVE_RPC_UNAVAILABLE')) {
          refreshedHealth = h;
          break;
        }
        await Bun.sleep(100);
      }
      expect(refreshedHealth).not.toBeNull();
      expect(refreshedHealth?.custody.lastFinalizedJHeight).toBe(50);
      expect(refreshedHealth?.custody.chainId).toBe(chainId);
      expect(refreshedHealth?.custody.depository).toBe(depository.toLowerCase());
      expect(refreshedHealth?.custody.lastReserveSyncOkAt).toBeNull();

      const delivery = await enqueueAndFlushReserveTag({
        outboxPath,
        custodyUrl: origin,
        rpcSend,
        entry: {
          chainId,
          depository,
          payer: reserveExample.issuer,
          nonce: 1101n,
          batchHash: fx50.receipt.batchHash,
          txHash: txHash50,
          blockNumber: 50,
          encodedBatch: r2rBatch,
          tag: await fx50.sign('CE-F | uid:usr_ce_f'),
        },
      });
      expect(delivery).toMatchObject({ delivered: 1, failed: 0, pendingCount: 0 });
    } finally {
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  test('Counterexample H: outbox requires confirmed finality and matching domain before expiring entries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-ce-h-'));
    const outboxPath = join(dir, 'outbox.sqlite');
    const multiOutboxPath = join(dir, 'outbox-multi.sqlite');
    const dbPath = join(dir, 'custody.sqlite');
    const runtimeSeed = 'test test test test test test test test test test test junk';
    const [wsPort, httpPort] = [await freePort(), await freePort()];
    let wsServer: ReturnType<typeof startWsDaemonStub> | null = null;
    let proc: ReturnType<typeof spawnCustodyService> | null = null;
    const outbox = new ReserveDepositOutbox(outboxPath);
    const multiOutbox = new ReserveDepositOutbox(multiOutboxPath);
    try {
      const r2rBatch = encodeJBatch(single('r2r'));
      const fx50 = await fixture(r2rBatch, 1301n, 50);
      const noopRpc: RpcSend = async method => {
        throw new Error(`unexpected rpc ${method}`);
      };
      const entryA = {
        chainId,
        depository,
        payer: reserveExample.issuer,
        nonce: 1301n,
        batchHash: fx50.receipt.batchHash,
        txHash: id('ce-h-tx-a'),
        blockNumber: 50,
        encodedBatch: r2rBatch,
        tag: { description: 'CE-H A | uid:usr_a', hanko: '0x' + 'aa'.repeat(65) },
      };
      const keyA = outbox.enqueue(entryA);

      // 1) Omitted tipConfirmedFinalized must NOT terminate/expire the row.
      expect(await outbox.flush('http://127.0.0.1:1', { tipHeight: 307, rpcSend: noopRpc })).toEqual({ delivered: 0, failed: 1 });
      const afterOmitted = outbox.db
        .query<{ failed_at: number | null }, [string]>('SELECT failed_at FROM reserve_outbox WHERE event_key = ?')
        .get(keyA);
      expect(afterOmitted?.failed_at).toBeNull();
      expect(outbox.pending().map(row => row.eventKey)).toEqual([keyA]);

      // 2) Explicit tipHeight 307 against Custody /api/health finalized at 51 must NOT expire the row.
      claimCustodyStoreIdentity(dbPath, custodyEntityPin('testnet', custodyEntityId, new DaemonRpcClient('', '', runtimeSeed).ownerRuntimeId!));
      const chain = await buildChainBlocks(1, 51, id('ce-h-genesis'), new Map());
      const env = createEmptyEnv(runtimeSeed);
      const state = cloneEntityState(fx50.context.observerState);
      state.accounts = new Map() as never;
      state.lastFinalizedJHeight = 51;
      state.jHistoryFinality = { ...fx50.context.observerState.jHistoryFinality!, finalizedThroughHeight: 51, tipBlockHash: chain.tipHash };
      state.certifiedBoardState = { ...fx50.context.observerState.certifiedBoardState!, finalizedJHeight: 51, finalizedJBlockHash: chain.tipHash };
      env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: deriveSignerAddressSync(runtimeSeed, '1'), state } as never);
      env.infrastructure = {
        liveJAdapters: new Map([
          [
            state.config.jurisdiction!.name,
            {
              provider: {
                async send(method: string, params: unknown[]) {
                  if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
                  if (method === 'eth_getBlockReceipts') return chain.receipts.get(Number(params[0])) ?? null;
                  throw new Error(`unexpected rpc ${method}`);
                },
              },
            } as never,
          ],
        ]),
      };
      wsServer = startWsDaemonStub(wsPort, runtimeSeed, async (path, query) => {
        if (path === 'frame-receipts') {
          const from = Number(query?.['fromHeight'] ?? 1);
          return { fromHeight: from, toHeight: Math.max(0, from - 1), returned: 0, receipts: [] };
        }
        return resolveRuntimeAdapterRead({ env }, path, query);
      });
      const origin = `http://127.0.0.1:${httpPort}`;
      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed });
      await waitForReserveCursor(origin, 51);

      const aheadResult = await enqueueAndFlushReserveTag({ outboxPath, custodyUrl: origin, tipHeight: 307, rpcSend: noopRpc });
      expect(aheadResult).toMatchObject({ delivered: 0, failed: 1, pendingCount: 1 });
      const afterAhead = outbox.db
        .query<{ failed_at: number | null }, [string]>('SELECT failed_at FROM reserve_outbox WHERE event_key = ?')
        .get(keyA);
      expect(afterAhead?.failed_at).toBeNull();

      // 3) Multi-chain outbox: flushing against Custody serving chainB finalized at 307 expires ONLY chainB.
      const chainB = chainId + 1;
      const keyMultiA = multiOutbox.enqueue({
        ...entryA,
        chainId,
        nonce: 1302n,
        batchHash: computeBatchHankoHash(BigInt(chainId), depository, reserveExample.issuer, r2rBatch, 1302n),
        tag: { description: 'CE-H MA | uid:usr_ma', hanko: '0x' + 'cc'.repeat(65) },
      });
      const keyMultiB = multiOutbox.enqueue({
        ...entryA,
        chainId: chainB,
        nonce: 1303n,
        batchHash: computeBatchHankoHash(BigInt(chainB), depository, reserveExample.issuer, r2rBatch, 1303n),
        txHash: id('ce-h-tx-b'),
        tag: { description: 'CE-H MB | uid:usr_mb', hanko: '0x' + 'dd'.repeat(65) },
      });
      const fetchChainB = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/health')) {
          return new Response(
            JSON.stringify({
              ok: true,
              custody: { lastFinalizedJHeight: 307, chainId: chainB, depository: depository.toLowerCase() },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: false, error: 'UNEXPECTED_POST' }), { status: 400 });
      }) as typeof fetch;

      const receiptNullRpc: RpcSend = async method => {
        if (method === 'eth_getTransactionReceipt') return null;
        throw new Error(`unexpected rpc ${method}`);
      };
      // 3a) Unmatched null receipt keeps BOTH entries pending (never sets failed_at on null).
      const multiResult = await enqueueAndFlushReserveTag({
        outboxPath: multiOutboxPath,
        custodyUrl: 'http://127.0.0.1:2',
        rpcSend: receiptNullRpc,
        fetchImpl: fetchChainB,
      });
      expect(multiResult).toMatchObject({ delivered: 0, failed: 1, pendingCount: 2 });
      const rowA = multiOutbox.db
        .query<{ failed_at: number | null; attempts: number }, [string]>(
          'SELECT failed_at, attempts FROM reserve_outbox WHERE event_key = ?',
        )
        .get(keyMultiA);
      const rowBUnmatched = multiOutbox.db
        .query<{ failed_at: number | null; last_error: string | null }, [string]>(
          'SELECT failed_at, last_error FROM reserve_outbox WHERE event_key = ?',
        )
        .get(keyMultiB);
      expect(rowA?.failed_at).toBeNull();
      expect(rowA?.attempts).toBe(0);
      expect(rowBUnmatched?.failed_at).toBeNull();
      expect(rowBUnmatched?.last_error).toContain('CUSTODY_OUTBOX_UNMATCHED_RECEIPT');

      // 3b) Confirmed inclusion past 256 blocks where Custody returns terminal 400 expires ONLY chainB.
      const hankoTopic = requireDepositoryEvent('HankoBatchProcessed').topicHash.toLowerCase();
      const batchHashMultiB = computeBatchHankoHash(BigInt(chainB), depository, reserveExample.issuer, r2rBatch, 1303n);
      const confirmedMultiBRpc: RpcSend = async (method, params) => {
        if (method === 'eth_getTransactionReceipt' && String(params[0]).toLowerCase() === id('ce-h-tx-b').toLowerCase()) {
          return {
            status: '0x1',
            blockNumber: toQuantity(50),
            logs: [{
              address: depository,
              topics: [hankoTopic, reserveExample.issuer.toLowerCase(), batchHashMultiB.toLowerCase()],
              data: toBeHex(1303n, 32),
            }],
          };
        }
        throw new Error(`unexpected rpc ${method}`);
      };
      const fetchChainBTerminal = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/health')) {
          return new Response(
            JSON.stringify({
              ok: true,
              custody: { lastFinalizedJHeight: 307, chainId: chainB, depository: depository.toLowerCase() },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: false, error: 'CUSTODY_RESERVE_BEFORE_CUTOVER' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;
      const multiTerminal = await enqueueAndFlushReserveTag({
        outboxPath: multiOutboxPath,
        custodyUrl: 'http://127.0.0.1:2',
        rpcSend: confirmedMultiBRpc,
        fetchImpl: fetchChainBTerminal,
      });
      expect(multiTerminal).toMatchObject({ delivered: 0, failed: 1, pendingCount: 1 });
      expect(multiOutbox.pending().map(row => row.eventKey)).toEqual([keyMultiA]);
      const rowAAfter = multiOutbox.db
        .query<{ failed_at: number | null; attempts: number }, [string]>(
          'SELECT failed_at, attempts FROM reserve_outbox WHERE event_key = ?',
        )
        .get(keyMultiA);
      const rowB = multiOutbox.db
        .query<{ failed_at: number | null; last_error: string | null }, [string]>(
          'SELECT failed_at, last_error FROM reserve_outbox WHERE event_key = ?',
        )
        .get(keyMultiB);
      expect(rowAAfter?.failed_at).toBeNull();
      expect(rowAAfter?.attempts).toBe(0);
      expect(rowB?.failed_at).not.toBeNull();
      expect(rowB?.last_error).toContain('CUSTODY_RESERVE_BEFORE_CUTOVER');
    } finally {
      outbox.close();
      multiOutbox.close();
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);
}
