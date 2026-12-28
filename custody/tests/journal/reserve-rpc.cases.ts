import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { id } from 'ethers';
import { cloneEntityState } from '../../../core/__tests__/helpers/entity-account-map';
import { deriveSignerAddressSync } from '../../../core/account/crypto';
import { createEmptyBatch, encodeJBatch } from '../../../core/jurisdiction/machine/batch';
import { readReservePage } from '../../../core/node/api/runtime-adapter/read/reserve-observer';
import { resolveRuntimeAdapterRead } from '../../../core/node/api/runtime-adapter/resolve';
import { createEmptyEnv } from '../../../core/runtime';
import { DaemonRpcClient } from '../../daemon-client';
import { claimCustodyStoreIdentity } from '../../identity/claim';
import { custodyEntityPin } from '../../identity/pin';
import { decodeVerifiedReserveTransfer } from '../../onchain/attribution';
import { fixture, reserveExample, single } from '../../onchain/attribution.fixture';
import { recordReserveTransfer, reserveCutoverHeight } from '../../onchain/ledger';
import { buildReserveEvidence, type RpcSend } from '../../onchain/outbox';
import { CustodyStore } from '../../store';
import {
  type ReserveSuite, seed, custodyEntityId, chainId, depository, hubB, walletA, withHubAllowlist,
  freePort, encodedR2c, buildChainBlocks, startWsDaemonStub, waitForHealth, waitForSync,
  waitForReserveCursor, spawnCustodyService,
} from './reserve-fixtures';

export function registerRpcRecovery({ expect, test }: ReserveSuite): void {
  test('reserve-page fails closed on unavailable RPC, transient null tx, forged empty receipts, and handles >256-block catch-up', async () => {
    const r2rBatch = encodeJBatch(single('r2r'));
    const fx = await fixture(r2rBatch, 501n, 10);
    const env = createEmptyEnv(seed);
    const signer = deriveSignerAddressSync(seed, '1').toLowerCase();
    const state10 = cloneEntityState(fx.context.observerState);
    state10.accounts = new Map() as never;
    const chain = await buildChainBlocks(1, 310, id('gap-parent'), new Map([
      [10, { txHash: id('tx-gap-10'), issuer: reserveExample.issuer, batchHash: fx.receipt.batchHash, nonce: 501n, encodedBatch: r2rBatch }],
    ]));
    const state310 = cloneEntityState(state10);
    state310.lastFinalizedJHeight = 310;
    state310.jHistoryFinality = { ...state310.jHistoryFinality!, finalizedThroughHeight: 310, tipBlockHash: chain.tipHash };
    state310.certifiedBoardState = { ...state310.certifiedBoardState!, finalizedJHeight: 310, finalizedJBlockHash: chain.tipHash };

    env.state.height = 3;
    env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: signer, state: state310 } as never);

    // 1) Missing RPC source -> throws retryable CUSTODY_RESERVE_RPC_UNAVAILABLE (never advances cursor!).
    await expect(readReservePage({ env }, custodyEntityId, { fromHeight: 1 })).rejects.toThrow('CUSTODY_RESERVE_RPC_UNAVAILABLE');

    let nullTx = true;
    let forgeEmpty = false;
    env.infrastructure = {
      liveJAdapters: new Map([
        [
          state310.config.jurisdiction!.name,
          {
            provider: {
              async send(method: string, params: unknown[]) {
                if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
                if (method === 'eth_getBlockReceipts') {
                  const h = Number(params[0]);
                  if (forgeEmpty && h === 10) return [];
                  return chain.receipts.get(h) ?? null;
                }
                if (method === 'eth_getTransactionByHash') {
                  if (nullTx) return null;
                  return chain.txs.get(String(params[0]).toLowerCase()) ?? null;
                }
                throw new Error(`unexpected rpc ${method}`);
              },
            },
          } as never,
        ],
      ]),
    };

    // 4) The tip is more than 256 blocks away: an ancestor proven by parent hashes carries the page. No old state is read.
    const context = { env, loadEntityState: async () => { throw new Error('old state must not be replayed'); } };

    // 2) Transient null from eth_getTransactionByHash aborts loudly instead of skipping block 10.
    await expect(readReservePage(context, custodyEntityId, { fromHeight: 1 })).rejects.toThrow('CUSTODY_RESERVE_TX_UNAVAILABLE');

    // 3) Forged empty eth_getBlockReceipts([]) against non-empty block 10 fails loudly.
    nullTx = false;
    forgeEmpty = true;
    await expect(readReservePage(context, custodyEntityId, { fromHeight: 1 })).rejects.toThrow('J_RECEIPT_COUNT_MISMATCH');

    // Once RPC recovers, block 10 is authenticated and returned.
    forgeEmpty = false;
    const page = await readReservePage(context, custodyEntityId, { fromHeight: 1, limit: 64 });
    expect(page.observer.lastFinalizedJHeight).toBe(310);
    expect(page.anchor).toEqual({ height: 64, blockHash: String(chain.headers.get(64)!['hash']) });
    expect(page.toHeight).toBe(64);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.encodedBatch).toBe(r2rBatch.toLowerCase());
  });

  test('Counterexample A: lagging J height 0 or missing tipBlockHash returns 503 CUSTODY_RESERVE_ANCHOR_NOT_READY and never pins cutover early', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-ce-a-'));
    const dbPath = join(dir, 'custody.sqlite');
    const runtimeSeed = 'test test test test test test test test test test test junk';
    const [wsPort, httpPort] = [await freePort(), await freePort()];
    let wsServer: ReturnType<typeof startWsDaemonStub> | null = null;
    let proc: ReturnType<typeof spawnCustodyService> | null = null;
    try {
      claimCustodyStoreIdentity(dbPath, custodyEntityPin('testnet', custodyEntityId, new DaemonRpcClient('', '', runtimeSeed).ownerRuntimeId!));

      const r2rBatch = encodeJBatch(single('r2r'));
      const fxPre8 = await fixture(r2rBatch, 601n, 8);
      const fxTip9 = await fixture(r2rBatch, 602n, 9);

      let store = new CustodyStore(dbPath);
      const preUser = store.openWalletSession(walletA, 'sess-ce-a').userId;
      const pre8Transfer = decodeVerifiedReserveTransfer(fxPre8.receipt, r2rBatch, fxPre8.context);
      expect(recordReserveTransfer(store, pre8Transfer)).toBe(true);
      store.db.run(
        'UPDATE deposits SET description = ?, attribution_hanko = ? WHERE event_key = ?',
        [`Pre-cutover | uid:${preUser}`, '0x' + '11'.repeat(65), pre8Transfer.eventKey],
      );
      store.close();
      store = new CustodyStore(dbPath, { requireReserveCutover: true });
      expect(store.claimTaggedPendingDeposits(preUser)).toBe(0);
      store.close();

      const chain = await buildChainBlocks(1, 9, id('ce-a-genesis'), new Map([
        [8, { txHash: id('ce-a-tx-8'), issuer: reserveExample.issuer, batchHash: fxPre8.receipt.batchHash, nonce: 601n, encodedBatch: r2rBatch }],
      ]));
      const rpcSend: RpcSend = async (method, params) => {
        if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
        if (method === 'eth_getBlockReceipts') return chain.receipts.get(Number(params[0])) ?? null;
        if (method === 'eth_getTransactionByHash') return chain.txs.get(String(params[0]).toLowerCase()) ?? null;
        throw new Error(`unexpected rpc ${method}`);
      };
      const pre8Evidence = await buildReserveEvidence(8, id('ce-a-tx-8'), 9, rpcSend, depository);

      const env = createEmptyEnv(runtimeSeed);
      const state = cloneEntityState(fxTip9.context.observerState);
      state.accounts = new Map() as never;
      state.lastFinalizedJHeight = 0;
      delete state.jHistoryFinality;
      delete state.certifiedBoardState;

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
      const laggingHealth = await waitForHealth(origin);
      expect(laggingHealth.custody.reserveCutoverHeight).toBeNull();
      expect(laggingHealth.custody.lastFinalizedJHeight).toBeNull();
      expect(laggingHealth.custody.lastReserveSyncOkAt).toBeNull();

      const notReadyRes = await fetch(`${origin}/api/reserve-deposit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ evidence: pre8Evidence, encodedBatch: r2rBatch }),
      });
      expect(notReadyRes.status).toBe(503);
      expect(await notReadyRes.json()).toMatchObject({ ok: false, error: 'CUSTODY_RESERVE_ANCHOR_NOT_READY' });

      // Non-zero height with missing tipBlockHash must also stay unpinned and return 503.
      state.lastFinalizedJHeight = 9;
      state.jHistoryFinality = { finalizedThroughHeight: 9, tipBlockHash: '' } as never;
      const missingHashRes = await fetch(`${origin}/api/reserve-deposit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ evidence: pre8Evidence, encodedBatch: r2rBatch }),
      });
      expect(missingHashRes.status).toBe(503);
      expect(await missingHashRes.json()).toMatchObject({ ok: false, error: 'CUSTODY_RESERVE_ANCHOR_NOT_READY' });

      // Once finalized height reaches 9 with a valid tipBlockHash, cutover pins to 9.
      const tipHash9 = String(chain.headers.get(9)!['hash']);
      state.lastFinalizedJHeight = 9;
      state.jHistoryFinality = { ...fxTip9.context.observerState.jHistoryFinality!, finalizedThroughHeight: 9, tipBlockHash: tipHash9 };
      state.certifiedBoardState = { ...fxTip9.context.observerState.certifiedBoardState!, finalizedJHeight: 9, finalizedJBlockHash: tipHash9 };
      const pinnedHealth = await waitForReserveCursor(origin, 9);
      expect(pinnedHealth.custody.reserveCutoverHeight).toBe(9);
      expect(pinnedHealth.custody.lastFinalizedJHeight).toBe(9);

      proc.kill('SIGTERM');
      await proc.exited;
      proc = null;

      store = new CustodyStore(dbPath, { requireReserveCutover: true });
      expect(reserveCutoverHeight(store)).toBe(9);
      expect(store.claimTaggedPendingDeposits(preUser)).toBe(0);
      expect(store.getBalanceAmount(preUser, 2)).toBe(0n);
      store.close();
    } finally {
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  test('Counterexample B: journal sync and health lastSyncOkAt advance independently of a stalled reserve-page RPC', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-ce-b-'));
    const dbPath = join(dir, 'custody.sqlite');
    const runtimeSeed = 'test test test test test test test test test test test junk';
    const [wsPort, httpPort] = [await freePort(), await freePort()];
    let wsServer: ReturnType<typeof startWsDaemonStub> | null = null;
    let proc: ReturnType<typeof spawnCustodyService> | null = null;
    let releaseReservePage!: () => void;
    let markReservePageEntered!: () => void;
    const reservePageGate = new Promise<void>(resolve => { releaseReservePage = resolve; });
    const reservePageEntered = new Promise<void>(resolve => { markReservePageEntered = resolve; });
    try {
      claimCustodyStoreIdentity(dbPath, custodyEntityPin('testnet', custodyEntityId, new DaemonRpcClient('', '', runtimeSeed).ownerRuntimeId!));

      const r2rBatch = encodeJBatch(single('r2r'));
      const fx9 = await fixture(r2rBatch, 701n, 9);
      const chain = await buildChainBlocks(1, 9, id('ce-b-genesis'), new Map());
      const rpcSend: RpcSend = async (method, params) => {
        if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
        if (method === 'eth_getBlockReceipts') return chain.receipts.get(Number(params[0])) ?? null;
        if (method === 'eth_getTransactionByHash') return chain.txs.get(String(params[0]).toLowerCase()) ?? null;
        throw new Error(`unexpected rpc ${method}`);
      };

      const env = createEmptyEnv(runtimeSeed);
      const state = cloneEntityState(fx9.context.observerState);
      const tipHash9 = String(chain.headers.get(9)!['hash']);
      state.accounts = new Map() as never;
      state.lastFinalizedJHeight = 9;
      state.jHistoryFinality = { ...state.jHistoryFinality!, finalizedThroughHeight: 9, tipBlockHash: tipHash9 };
      state.certifiedBoardState = { ...state.certifiedBoardState!, finalizedJHeight: 9, finalizedJBlockHash: tipHash9 };
      env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: deriveSignerAddressSync(runtimeSeed, '1'), state } as never);
      env.infrastructure = {
        liveJAdapters: new Map([[state.config.jurisdiction!.name, { provider: { send: rpcSend } } as never]]),
      };

      let reservePageResolved = false;
      wsServer = startWsDaemonStub(wsPort, runtimeSeed, async (path, query) => {
        if (path === 'frame-receipts') {
          const from = Number(query?.['fromHeight'] ?? 1);
          return { fromHeight: from, toHeight: Math.max(0, from - 1), returned: 0, receipts: [] };
        }
        if (path.endsWith('/reserve-page')) {
          markReservePageEntered();
          await reservePageGate;
          const result = await resolveRuntimeAdapterRead({ env }, path, query);
          reservePageResolved = true;
          return result;
        }
        return resolveRuntimeAdapterRead({ env }, path, query);
      });

      const origin = `http://127.0.0.1:${httpPort}`;
      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed });

      await reservePageEntered;
      const firstSync = await waitForSync(origin);
      const initialSyncAt = firstSync.custody.lastSyncOkAt!;
      expect(reservePageResolved).toBe(false);

      let advancedSyncAt = initialSyncAt;
      for (let i = 0; i < 60; i++) {
        await Bun.sleep(100);
        const h = await waitForHealth(origin);
        if (h.custody.lastSyncOkAt !== null && h.custody.lastSyncOkAt > initialSyncAt) {
          advancedSyncAt = h.custody.lastSyncOkAt;
          break;
        }
      }
      expect(advancedSyncAt).toBeGreaterThan(initialSyncAt);
      expect(reservePageResolved).toBe(false);

      releaseReservePage();
      const settled = await waitForReserveCursor(origin, 9);
      expect(reservePageResolved).toBe(true);
      expect(settled.custody.reserveCutoverHeight).toBe(9);
      expect(settled.custody.lastReserveSyncError).toBeNull();
    } finally {
      releaseReservePage();
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  test('Counterexample C: incomplete RPC tx omitting to retries without advancing cursor and zero-amount direct R2R/R2C are skipped on reserve-page while rejected by attribution', async () => {
    const r2rBatch = encodeJBatch(single('r2r'));
    const zeroBatchObj = createEmptyBatch();
    zeroBatchObj.reserveToReserve.push({ receivingEntity: custodyEntityId, tokenId: 2, amount: 0n });
    const zeroBatch = encodeJBatch(zeroBatchObj);
    const zeroR2cBatch = encodedR2c(hubB, custodyEntityId, 0n);

    const fxValid = await fixture(r2rBatch, 801n, 10);
    const fxZero = await fixture(zeroBatch, 802n, 11);
    const fxZeroR2c = await fixture(zeroR2cBatch, 803n, 12);
    const fxAfter = await fixture(r2rBatch, 804n, 13);
    const env = createEmptyEnv(seed);
    const signer = deriveSignerAddressSync(seed, '1').toLowerCase();

    const chain = await buildChainBlocks(1, 13, id('ce-c-genesis'), new Map([
      [10, { txHash: id('ce-c-tx-10'), issuer: reserveExample.issuer, batchHash: fxValid.receipt.batchHash, nonce: 801n, encodedBatch: r2rBatch }],
      [11, { txHash: id('ce-c-tx-11'), issuer: reserveExample.issuer, batchHash: fxZero.receipt.batchHash, nonce: 802n, encodedBatch: zeroBatch }],
      [12, { txHash: id('ce-c-tx-12'), issuer: reserveExample.issuer, batchHash: fxZeroR2c.receipt.batchHash, nonce: 803n, encodedBatch: zeroR2cBatch }],
      [13, { txHash: id('ce-c-tx-13'), issuer: reserveExample.issuer, batchHash: fxAfter.receipt.batchHash, nonce: 804n, encodedBatch: r2rBatch }],
    ]));
    const state = cloneEntityState(fxValid.context.observerState);
    const sameDomain = { chainId, depositoryAddress: depository };
    state.accounts = new Map([[hubB, { state: { domain: sameDomain } }]]) as never;
    state.lastFinalizedJHeight = 13;
    state.jHistoryFinality = { ...state.jHistoryFinality!, finalizedThroughHeight: 13, tipBlockHash: chain.tipHash };
    state.certifiedBoardState = { ...state.certifiedBoardState!, finalizedJHeight: 13, finalizedJBlockHash: chain.tipHash };
    env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: signer, state } as never);
    env.state.eReplicas.set(`${hubB}:1`, {
      entityId: hubB,
      signerId: signer,
      state: { ...state, entityId: hubB, profile: { ...state.profile, isHub: true } },
    } as never);

    let omitTo = true;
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
                  if (omitTo && key === id('ce-c-tx-10').toLowerCase()) {
                    return { hash: full.hash, transactionIndex: full.transactionIndex, input: full.input, blockHash: full.blockHash };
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

    // Omitted tx.to throws retryable CUSTODY_RESERVE_TX_UNAVAILABLE rather than skipping the tx.
    await expect(readReservePage({ env }, custodyEntityId, { fromHeight: 10 })).rejects.toMatchObject({
      message: expect.stringContaining('CUSTODY_RESERVE_TX_UNAVAILABLE'),
      retryable: true,
    });

    // Zero-amount direct R2R and authorized R2C are skipped on reserve-page and advance toHeight without stalling block 13.
    omitTo = false;
    const zeroOnlyPage = await readReservePage({ env }, custodyEntityId, { fromHeight: 11, limit: 2, hubIds: hubB });
    expect(zeroOnlyPage.toHeight).toBe(12);
    expect(zeroOnlyPage.items).toEqual([]);

    const fullPage = await readReservePage({ env }, custodyEntityId, { fromHeight: 10, limit: 64, hubIds: hubB });
    expect(fullPage.toHeight).toBe(13);
    expect(fullPage.items).toHaveLength(2);
    expect(fullPage.items.map(item => Number(item.evidence.header['number']))).toEqual([10, 13]);

    // Direct attribution decoding still rejects 0n R2R and 0n authorized R2C loudly.
    expect(() => decodeVerifiedReserveTransfer(fxZero.receipt, zeroBatch, fxZero.context)).toThrow('CUSTODY_RESERVE_AMOUNT');
    expect(() =>
      decodeVerifiedReserveTransfer(fxZeroR2c.receipt, zeroR2cBatch, withHubAllowlist(fxZeroR2c.context, [hubB])),
    ).toThrow('CUSTODY_RESERVE_AMOUNT');
  });
}
