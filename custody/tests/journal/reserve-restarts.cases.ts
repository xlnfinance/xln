import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { id } from 'ethers';
import { cloneEntityState } from '../../../core/__tests__/helpers/entity-account-map';
import { deriveSignerAddressSync } from '../../../core/account/crypto';
import { computeBatchHankoHash, encodeJBatch } from '../../../core/jurisdiction/machine/batch';
import { resolveRuntimeAdapterRead } from '../../../core/node/api/runtime-adapter/resolve';
import { createEmptyEnv } from '../../../core/runtime';
import { DaemonRpcClient } from '../../daemon-client';
import { claimCustodyStoreIdentity } from '../../identity/claim';
import { custodyEntityPin } from '../../identity/pin';
import { decodeVerifiedReserveTransfer, verifyReserveAttribution } from '../../onchain/attribution';
import { fixture, reserveExample, single } from '../../onchain/attribution.fixture';
import {
  assignSignedReserve, ensureReserveCutoverHeight, recordReserveTransfer, reserveCursorHeight,
  reserveCutoverHeight,
} from '../../onchain/ledger';
import { buildReserveEvidence, enqueueAndFlushReserveTag, ReserveDepositOutbox, type RpcSend } from '../../onchain/outbox';
import { CustodyStore } from '../../store';
import {
  type ReserveSuite, custodyEntityId, chainId, depository, amount, hubB, peerNonHub, walletA, freePort,
  encodedR2c, buildChainBlocks, startWsDaemonStub, waitForSync, waitForReserveCursor,
  spawnCustodyService,
} from './reserve-fixtures';

export function registerRestarts({ expect, test }: ReserveSuite): void {
  test('E2E Test A: real custody/server.ts pins cutover height once without deleting rows, blocks pre-cutover claims and POST, and survives SIGTERM restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-e2e-a-'));
    const dbPath = join(dir, 'custody.sqlite');
    const runtimeSeed = 'test test test test test test test test test test test junk';
    const [wsPort, httpPort] = [await freePort(), await freePort()];
    let wsServer: ReturnType<typeof startWsDaemonStub> | null = null;
    let proc: ReturnType<typeof spawnCustodyService> | null = null;
    try {
      claimCustodyStoreIdentity(dbPath, custodyEntityPin('testnet', custodyEntityId, new DaemonRpcClient('', '', runtimeSeed).ownerRuntimeId!));

      const r2rBatch = encodeJBatch(single('r2r'));
      const r2cGoodBatch = encodedR2c(hubB);
      const r2cBadBatch = encodedR2c(peerNonHub);
      const fxPre7 = await fixture(r2rBatch, 297n, 7);
      const fxPre8 = await fixture(r2rBatch, 298n, 8);
      const fxR2r = await fixture(r2rBatch, 301n, 10);
      const fxGood = await fixture(r2cGoodBatch, 302n, 11);
      const fxBad = await fixture(r2cBadBatch, 303n, 12);
      const fxR2r13 = await fixture(r2rBatch, 304n, 13);

      // Seed pre-upgrade historical assigned/credited deposit at height 7 + tagged unassigned reserve at height 8.
      let store = new CustodyStore(dbPath);
      const preUser = store.openWalletSession(walletA, 'sess-pre-cutover').userId;
      const pre7Transfer = decodeVerifiedReserveTransfer(fxPre7.receipt, r2rBatch, fxPre7.context);
      const pre8Transfer = decodeVerifiedReserveTransfer(fxPre8.receipt, r2rBatch, fxPre8.context);
      expect(recordReserveTransfer(store, pre7Transfer)).toBe(true);
      store.assignDeposit(pre7Transfer.eventKey, preUser);
      expect(store.getBalanceAmount(preUser, 2)).toBe(amount);
      expect(recordReserveTransfer(store, pre8Transfer)).toBe(true);
      store.db.run(
        'UPDATE deposits SET description = ?, attribution_hanko = ? WHERE event_key = ?',
        [`Pre-cutover | uid:${preUser}`, '0x' + '11'.repeat(65), pre8Transfer.eventKey],
      );
      store.close();

      // Reopen with requireReserveCutover: before cutover is pinned, claiming, recording, and assigning MUST fail closed.
      store = new CustodyStore(dbPath, { requireReserveCutover: true });
      expect(store.claimTaggedPendingDeposits(preUser)).toBe(0);
      expect(() => recordReserveTransfer(store, pre7Transfer)).toThrow('CUSTODY_RESERVE_CUTOVER_REQUIRED');
      const pre8Verified = await verifyReserveAttribution(
        pre8Transfer,
        await fxPre8.sign(`Pre-cutover | uid:${preUser}`),
        fxPre8.context,
      );
      expect(() => assignSignedReserve(store, pre8Verified)).toThrow('CUSTODY_RESERVE_CUTOVER_REQUIRED');
      expect(store.getBalanceAmount(preUser, 2)).toBe(amount);
      expect(store.unassignedDeposits()).toHaveLength(1);
      store.close();

      const chain = await buildChainBlocks(1, 13, id('genesis-parent'), new Map([
        [8, { txHash: id('tx-pre-8'), issuer: reserveExample.issuer, batchHash: fxPre8.receipt.batchHash, nonce: 298n, encodedBatch: r2rBatch }],
        [10, { txHash: id('tx-10'), issuer: reserveExample.issuer, batchHash: fxR2r.receipt.batchHash, nonce: 301n, encodedBatch: r2rBatch }],
        [11, { txHash: id('tx-11'), issuer: reserveExample.issuer, batchHash: fxGood.receipt.batchHash, nonce: 302n, encodedBatch: r2cGoodBatch }],
        [12, { txHash: id('tx-12'), issuer: reserveExample.issuer, batchHash: fxBad.receipt.batchHash, nonce: 303n, encodedBatch: r2cBadBatch }],
        [13, { txHash: id('tx-13'), issuer: reserveExample.issuer, batchHash: fxR2r13.receipt.batchHash, nonce: 304n, encodedBatch: r2rBatch }],
      ]));
      const rpcSend: RpcSend = async (method, params) => {
        if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
        if (method === 'eth_getBlockReceipts') return chain.receipts.get(Number(params[0])) ?? null;
        if (method === 'eth_getTransactionByHash') return chain.txs.get(String(params[0]).toLowerCase()) ?? null;
        throw new Error(`unexpected rpc ${method}`);
      };
      const pre8Evidence = await buildReserveEvidence(8, id('tx-pre-8'), 9, rpcSend, depository);
      const badEvidence = await buildReserveEvidence(12, id('tx-12'), 12, rpcSend, depository);

      const env = createEmptyEnv(runtimeSeed);
      const state = cloneEntityState(fxR2r.context.observerState);
      const sameDomain = { chainId, depositoryAddress: depository };
      state.accounts = new Map([
        [hubB, { state: { domain: sameDomain } }],
        [peerNonHub, { state: { domain: sameDomain } }],
      ]) as never;
      const setFinalizedTip = (height: number) => {
        const tipHash = String(chain.headers.get(height)!['hash']);
        state.lastFinalizedJHeight = height;
        state.jHistoryFinality = { ...state.jHistoryFinality!, finalizedThroughHeight: height, tipBlockHash: tipHash };
        state.certifiedBoardState = { ...state.certifiedBoardState!, finalizedJHeight: height, finalizedJBlockHash: tipHash };
      };
      setFinalizedTip(9);

      env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: deriveSignerAddressSync(runtimeSeed, '1'), state } as never);
      env.state.eReplicas.set(`${hubB}:1`, { entityId: hubB, signerId: deriveSignerAddressSync(runtimeSeed, '1'), state: { ...state, entityId: hubB, profile: { ...state.profile, isHub: true } } } as never);
      env.state.eReplicas.set(`${peerNonHub}:1`, { entityId: peerNonHub, signerId: deriveSignerAddressSync(runtimeSeed, '1'), state: { ...state, entityId: peerNonHub, profile: { ...state.profile, isHub: false } } } as never);

      env.infrastructure = {
        liveJAdapters: new Map([
          [state.config.jurisdiction!.name, { provider: { send: rpcSend } } as never],
        ]),
      };

      const pageQueries: number[] = [];
      wsServer = startWsDaemonStub(wsPort, runtimeSeed, async (path, query) => {
        if (path === 'frame-receipts') {
          const from = Number(query?.['fromHeight'] ?? 1);
          return { fromHeight: from, toHeight: Math.max(0, from - 1), returned: 0, receipts: [] };
        }
        if (path.endsWith('/reserve-page')) {
          pageQueries.push(Number(query?.['fromHeight'] ?? 0));
        }
        return resolveRuntimeAdapterRead({ env }, path, query);
      });

      const origin = `http://127.0.0.1:${httpPort}`;
      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed, hubIds: [hubB] });
      const pinnedHealth = await waitForReserveCursor(origin, 9);
      expect(pinnedHealth.custody.reserveCutoverHeight).toBe(9);
      expect(pinnedHealth.custody.reserveCursorHeight).toBe(9);
      expect(pinnedHealth.custody.lastReserveSyncError).toBeNull();

      // Direct HTTP submission at height <= cutover (8 <= 9) is rejected loudly.
      const preCutoverRes = await fetch(`${origin}/api/reserve-deposit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ evidence: pre8Evidence, encodedBatch: r2rBatch }),
      });
      expect(preCutoverRes.status).toBe(400);
      expect(await preCutoverRes.json()).toMatchObject({ ok: false, error: 'CUSTODY_RESERVE_BEFORE_CUTOVER' });

      // Advance finalized tip to 12: blocks 10 (r2r) and 11 (authorized hubB r2c) sync; non-hub peerNonHub (12) is excluded.
      setFinalizedTip(12);
      await waitForReserveCursor(origin, 12);

      // Direct HTTP submission of non-hub peer R2C is rejected loudly.
      const badRes = await fetch(`${origin}/api/reserve-deposit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ evidence: badEvidence, encodedBatch: r2cBadBatch }),
      });
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toMatchObject({ ok: false, error: 'CUSTODY_RESERVE_COLLATERAL_PAIR' });

      // Stop cleanly with SIGTERM and inspect SQLite ledger.
      proc.kill('SIGTERM');
      await proc.exited;
      proc = null;

      store = new CustodyStore(dbPath, { requireReserveCutover: true });
      expect(reserveCutoverHeight(store)).toBe(9);
      expect(reserveCursorHeight(store)).toBe(12);
      // Pre-cutover height-7 balance preserved; height-8 row retained (no startup DELETE) and never claimed.
      expect(store.claimTaggedPendingDeposits(preUser)).toBe(0);
      expect(store.getBalanceAmount(preUser, 2)).toBe(amount);
      const unassigned = store.unassignedDeposits().map(row => JSON.parse(row.event).reserve.kind).sort();
      expect(unassigned).toEqual(['r2c', 'r2r', 'r2r']);
      store.close();

      // Advance finalized tip to 13 and restart on the same SQLite ledger: cutover stays 9, cursor resumes at 13.
      setFinalizedTip(13);
      const queriesBefore = pageQueries.length;
      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed, hubIds: [hubB] });
      await waitForReserveCursor(origin, 13);
      expect(pageQueries.slice(queriesBefore)[0]).toBe(13);
      proc.kill('SIGTERM');
      await proc.exited;
      proc = null;

      store = new CustodyStore(dbPath, { requireReserveCutover: true });
      expect(reserveCutoverHeight(store)).toBe(9);
      expect(reserveCursorHeight(store)).toBe(13);
      expect(store.getBalanceAmount(preUser, 2)).toBe(amount);
      expect(store.unassignedDeposits()).toHaveLength(4);
      store.close();
    } finally {
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  test('E2E Test B: ReserveDepositOutbox delivers across Custody downtime & advancing J tip and auto-credits pre-signup user once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-e2e-b-'));
    const dbPath = join(dir, 'custody.sqlite');
    const outboxPath = join(dir, 'outbox.sqlite');
    const runtimeSeed = 'test test test test test test test test test test test junk';
    const [wsPort, httpPort] = [await freePort(), await freePort()];
    let wsServer: ReturnType<typeof startWsDaemonStub> | null = null;
    let proc: ReturnType<typeof spawnCustodyService> | null = null;
    let outbox = new ReserveDepositOutbox(outboxPath);
    try {
      claimCustodyStoreIdentity(dbPath, custodyEntityPin('testnet', custodyEntityId, new DaemonRpcClient('', '', runtimeSeed).ownerRuntimeId!));
      // Custody previously pinned cutover at block 49 before going down; block 50 occurred during downtime.
      const pinnedStore = new CustodyStore(dbPath);
      ensureReserveCutoverHeight(pinnedStore, 49);
      pinnedStore.close();

      const encoded1 = encodeJBatch(single('r2r'));
      const fx1 = await fixture(encoded1, 401n, 50);
      const txHash1 = id('outbox-tx-1');
      const chain = await buildChainBlocks(1, 51, id('outbox-genesis'), new Map([
        [50, { txHash: txHash1, issuer: reserveExample.issuer, batchHash: fx1.receipt.batchHash, nonce: 401n, encodedBatch: encoded1 }],
      ]));
      const rpcSend: RpcSend = async (method, params) => {
        if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
        if (method === 'eth_getBlockReceipts') return chain.receipts.get(Number(params[0])) ?? null;
        if (method === 'eth_getTransactionByHash') return chain.txs.get(String(params[0]).toLowerCase()) ?? null;
        throw new Error(`unexpected rpc ${method}`);
      };

      const preUser = 'usr_outbox_presignup';
      const tag1 = await fx1.sign(`Outbox | uid:${preUser}`);
      const eventKey1 = outbox.enqueue({
        chainId, depository, payer: reserveExample.issuer, nonce: 401n,
        batchHash: fx1.receipt.batchHash, txHash: txHash1, blockNumber: 50, encodedBatch: encoded1, tag: tag1,
      });
      // Outbox refuses to reuse an existing tag for a different nonce or conflict on the same eventKey (including tag hanko).
      expect(() =>
        outbox.enqueue({
          chainId, depository, payer: reserveExample.issuer, nonce: 402n,
          batchHash: computeBatchHankoHash(BigInt(chainId), depository, reserveExample.issuer, encoded1, 402n),
          txHash: id('outbox-tx-2'), blockNumber: 50, encodedBatch: encoded1, tag: tag1,
        }),
      ).toThrow('CUSTODY_OUTBOX_TAG_REUSED');
      expect(() =>
        outbox.enqueue({
          chainId, depository, payer: reserveExample.issuer, nonce: 401n,
          batchHash: fx1.receipt.batchHash, txHash: txHash1, blockNumber: 50, encodedBatch: encoded1, tag: { ...tag1, description: 'uid:other' },
        }),
      ).toThrow('CUSTODY_OUTBOX_BINDING_CONFLICT');
      expect(() =>
        outbox.enqueue({
          chainId, depository, payer: reserveExample.issuer, nonce: 401n,
          batchHash: fx1.receipt.batchHash, txHash: txHash1, blockNumber: 50, encodedBatch: encoded1, tag: { ...tag1, hanko: '0x' + 'aa'.repeat(65) },
        }),
      ).toThrow('CUSTODY_OUTBOX_BINDING_CONFLICT');

      // Flush while Custody is DOWN -> fails cleanly, row remains pending across outbox reopen.
      const origin = `http://127.0.0.1:${httpPort}`;
      expect(await outbox.flush(origin, { tipHeight: 50, rpcSend })).toEqual({ delivered: 0, failed: 1 });
      outbox.close();
      outbox = new ReserveDepositOutbox(outboxPath);
      expect(outbox.pending().map(e => e.eventKey)).toEqual([eventKey1]);

      // Start WS daemon stub anchored at the ADVANCED tip (block 51) + real custody/server.ts.
      const env = createEmptyEnv(runtimeSeed);
      const state = cloneEntityState(fx1.context.observerState);
      state.lastFinalizedJHeight = 51;
      state.jHistoryFinality = { ...state.jHistoryFinality!, finalizedThroughHeight: 51, tipBlockHash: chain.tipHash };
      state.certifiedBoardState = { ...state.certifiedBoardState!, finalizedJHeight: 51, finalizedJBlockHash: chain.tipHash };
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

      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed });
      await waitForSync(origin);

      // Flush via real outbox.ts entrypoint against advanced tip (51): refreshes descendants [h51] and delivers!
      const sent = await enqueueAndFlushReserveTag({ outboxPath, custodyUrl: origin, tipHeight: 51, rpcSend });
      expect(sent).toMatchObject({ eventKey: null, delivered: 1, failed: 0, pendingCount: 0 });
      expect(outbox.pending()).toEqual([]);

      proc.kill('SIGTERM');
      await proc.exited;
      proc = null;

      // Pre-signup tagged deposit persisted cleanly across restart; opening wallet session auto-credits ONCE!
      const store = new CustodyStore(dbPath);
      expect(store.getBalanceAmount(preUser, 2)).toBe(0n);
      expect(store.unassignedDeposits()).toHaveLength(1);
      store.db.run('INSERT INTO wallet_owners(runtime_id,user_id) VALUES (?,?)', [walletA, preUser]);
      store.openWalletSession(walletA, 'late-session');
      expect(store.getBalanceAmount(preUser, 2)).toBe(amount);
      expect(store.unassignedDeposits()).toEqual([]);
      store.close();
    } finally {
      outbox.close();
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);
}
