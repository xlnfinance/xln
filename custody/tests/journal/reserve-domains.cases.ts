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
import { fixture, reserveExample, single } from '../../onchain/attribution.fixture';
import { ensureReserveCutoverHeight, reserveCursorHeight } from '../../onchain/ledger';
import { enqueueAndFlushReserveTag, ReserveDepositOutbox, type RpcSend } from '../../onchain/outbox';
import { CustodyStore } from '../../store';
import {
  type ReserveSuite, custodyEntityId, chainId, depository, freePort, buildChainBlocks,
  startWsDaemonStub, type CustodyHealth, waitForHealth, waitForSync, spawnCustodyService,
} from './reserve-fixtures';

export function registerDomains({ expect, test }: ReserveSuite): void {
  test('Astra P1 #1: outbox rejects implicit singleton domain on finalized flush and rejects CLI domain conflict before touching pending entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-astra-p1-1-'));
    const outboxPath = join(dir, 'outbox.sqlite');
    const chainA = 31337;
    const chainB = 31338;
    const depA = depository.toLowerCase();
    const depB = '0x' + 'bb'.repeat(20);
    const outboxCliPath = join(import.meta.dir, '../../onchain/outbox.ts');
    let outbox = new ReserveDepositOutbox(outboxPath);
    const healthStub = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === '/api/health') {
          return new Response(
            JSON.stringify({
              ok: true,
              custody: { lastFinalizedJHeight: 51, chainId: chainB, depository: depB },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: false, error: 'UNEXPECTED_ROUTE' }), { status: 404 });
      },
    });
    try {
      const r2rBatch = encodeJBatch(single('r2r'));
      const noopRpc: RpcSend = async method => {
        throw new Error(`unexpected rpc ${method}`);
      };
      const entryB = {
        chainId: chainB,
        depository: depB,
        payer: reserveExample.issuer,
        nonce: 1401n,
        batchHash: computeBatchHankoHash(BigInt(chainB), depB, reserveExample.issuer, r2rBatch, 1401n),
        txHash: id('astra-p1-1-tx-b'),
        blockNumber: 50,
        encodedBatch: r2rBatch,
        tag: { description: 'Astra P1-1 B | uid:usr_b', hanko: '0x' + 'ee'.repeat(65) },
      };
      const keyB = outbox.enqueue(entryB);
      const origin = `http://127.0.0.1:${healthStub.port}`;

      // 1) Direct flush with tipConfirmedFinalized: true and omitted chainId/depository must throw and leave chainB pending.
      await expect(outbox.flush(origin, { tipHeight: 307, tipConfirmedFinalized: true, rpcSend: noopRpc })).rejects.toThrow(
        'CUSTODY_OUTBOX_DOMAIN_REQUIRED',
      );
      const afterDirect = outbox.db
        .query<{ failed_at: number | null; attempts: number }, [string]>(
          'SELECT failed_at, attempts FROM reserve_outbox WHERE event_key = ?',
        )
        .get(keyB);
      expect(afterDirect?.failed_at).toBeNull();
      expect(afterDirect?.attempts).toBe(0);
      expect(outbox.pending().map(row => row.eventKey)).toEqual([keyB]);
      outbox.close();

      // 2) Flush-only CLI with chainA domain flags against chainB Custody must exit nonzero with CUSTODY_OUTBOX_DOMAIN_CONFLICT.
      const cli = Bun.spawn(
        [
          process.execPath,
          outboxCliPath,
          '--outbox',
          outboxPath,
          '--custody-url',
          origin,
          '--rpc-url',
          'http://127.0.0.1:1',
          '--chain-id',
          String(chainA),
          '--depository',
          depA,
          '--tip-height',
          '307',
          '--tip-finalized',
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      const [exitCode, stderr] = await Promise.all([cli.exited, new Response(cli.stderr).text()]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain('CUSTODY_OUTBOX_DOMAIN_CONFLICT');

      outbox = new ReserveDepositOutbox(outboxPath);
      const afterCli = outbox.db
        .query<{ failed_at: number | null; attempts: number }, [string]>(
          'SELECT failed_at, attempts FROM reserve_outbox WHERE event_key = ?',
        )
        .get(keyB);
      expect(afterCli?.failed_at).toBeNull();
      expect(afterCli?.attempts).toBe(0);
      expect(outbox.pending().map(row => row.eventKey)).toEqual([keyB]);
      expect(outbox.enqueue(entryB)).toBe(keyB);
    } finally {
      outbox.close();
      healthStub.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  test('Astra P2 #2 & #3: syncReserveDeposits rejects discontinuous reserve page fromHeight without advancing cursor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-astra-p2-'));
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
      const pinned = new CustodyStore(dbPath);
      ensureReserveCutoverHeight(pinned, 49);
      pinned.close();

      const r2rBatch = encodeJBatch(single('r2r'));
      const fx51 = await fixture(r2rBatch, 1501n, 51);
      const chain = await buildChainBlocks(1, 51, id('astra-p2-genesis'), new Map());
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

      wsServer = startWsDaemonStub(wsPort, runtimeSeed, async (path, query) => {
        if (path === 'frame-receipts') {
          const from = Number(query?.['fromHeight'] ?? 1);
          return { fromHeight: from, toHeight: Math.max(0, from - 1), returned: 0, receipts: [] };
        }
        if (path.endsWith('/reserve-page')) {
          const observer = await resolveRuntimeAdapterRead({ env }, `entity/${custodyEntityId}/reserve-observer`, undefined);
          return { observer, fromHeight: 51, toHeight: 51, anchor: { height: 51, blockHash: chain.tipHash }, items: [] };
        }
        return resolveRuntimeAdapterRead({ env }, path, query);
      });

      const origin = `http://127.0.0.1:${httpPort}`;
      proc = spawnCustodyService({ port: httpPort, wsPort, dbPath, entityId: custodyEntityId, runtimeSeed });
      await waitForSync(origin);

      let failedHealth: CustodyHealth | null = null;
      for (let i = 0; i < 100; i++) {
        const h = await waitForHealth(origin);
        if (h.custody.lastReserveSyncError?.includes('CUSTODY_RESERVE_PAGE_RANGE_INVALID')) {
          failedHealth = h;
          break;
        }
        await Bun.sleep(100);
      }
      expect(failedHealth).not.toBeNull();
      expect(failedHealth?.custody.lastReserveSyncError).toContain('CUSTODY_RESERVE_PAGE_RANGE_INVALID:49:51:51:51');
      expect(failedHealth?.custody.reserveCursorHeight).toBe(49);
      expect(failedHealth?.custody.lastReserveSyncOkAt).toBeNull();

      proc.kill('SIGTERM');
      await proc.exited;
      proc = null;

      const store = new CustodyStore(dbPath, { requireReserveCutover: true });
      expect(reserveCursorHeight(store)).toBe(49);
      store.close();
    } finally {
      proc?.kill('SIGKILL');
      await proc?.exited;
      wsServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  test('Astra 6.3 P1 #1: enqueueAndFlushReserveTag checks entry domain against custody health before mutating pending rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-astra63-p1-1-'));
    const outboxPath = join(dir, 'outbox.sqlite');
    const outbox = new ReserveDepositOutbox(outboxPath);
    const chainA = chainId;
    const chainB = chainId + 1;
    try {
      const r2rBatch = encodeJBatch(single('r2r'));
      const noopRpc: RpcSend = async method => {
        throw new Error(`unexpected rpc ${method}`);
      };
      const entryA = {
        chainId: chainA,
        depository,
        payer: reserveExample.issuer,
        nonce: 1601n,
        batchHash: computeBatchHankoHash(BigInt(chainA), depository, reserveExample.issuer, r2rBatch, 1601n),
        txHash: id('astra63-p1-1-tx-a'),
        blockNumber: 50,
        encodedBatch: r2rBatch,
        tag: { description: 'A63 A | uid:usr_a', hanko: '0x' + '1a'.repeat(65) },
      };
      const entryB = {
        chainId: chainB,
        depository,
        payer: reserveExample.issuer,
        nonce: 1602n,
        batchHash: computeBatchHankoHash(BigInt(chainB), depository, reserveExample.issuer, r2rBatch, 1602n),
        txHash: id('astra63-p1-1-tx-b'),
        blockNumber: 50,
        encodedBatch: r2rBatch,
        tag: { description: 'A63 B | uid:usr_b', hanko: '0x' + '1b'.repeat(65) },
      };
      const keyB = outbox.enqueue(entryB);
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

      await expect(
        enqueueAndFlushReserveTag({
          outboxPath,
          custodyUrl: 'http://127.0.0.1:2',
          rpcSend: noopRpc,
          tipHeight: 307,
          tipConfirmedFinalized: true,
          fetchImpl: fetchChainB,
        }),
      ).rejects.toThrow('CUSTODY_OUTBOX_DOMAIN_REQUIRED');

      await expect(
        enqueueAndFlushReserveTag({
          outboxPath,
          custodyUrl: 'http://127.0.0.1:2',
          rpcSend: noopRpc,
          tipHeight: 307,
          tipConfirmedFinalized: true,
          entry: entryA,
          fetchImpl: fetchChainB,
        }),
      ).rejects.toThrow('CUSTODY_OUTBOX_DOMAIN_CONFLICT');

      expect(outbox.pending().map(row => row.eventKey)).toEqual([keyB]);
      const rowB = outbox.db
        .query<{ failed_at: number | null; attempts: number }, [string]>(
          'SELECT failed_at, attempts FROM reserve_outbox WHERE event_key = ?',
        )
        .get(keyB);
      expect(rowB?.failed_at).toBeNull();
      expect(rowB?.attempts).toBe(0);
    } finally {
      outbox.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Astra 6.3 P1 #2: outbox reconciles reorged pending block on re-enqueue and flush at finalized tip', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-astra63-p1-2-'));
    const outboxPath = join(dir, 'outbox.sqlite');
    const outbox = new ReserveDepositOutbox(outboxPath);
    try {
      const r2rBatch = encodeJBatch(single('r2r'));
      const fx51 = await fixture(r2rBatch, 1611n, 51);
      const txHash = id('astra63-reorg-tx');
      const chain = await buildChainBlocks(50, 307, id('astra63-reorg-parent'), new Map([
        [51, { txHash, issuer: reserveExample.issuer, batchHash: fx51.receipt.batchHash, nonce: 1611n, encodedBatch: r2rBatch }],
      ]));
      const entry50 = {
        chainId,
        depository,
        payer: reserveExample.issuer,
        nonce: 1611n,
        batchHash: fx51.receipt.batchHash,
        txHash,
        blockNumber: 50,
        encodedBatch: r2rBatch,
        tag: { description: 'Reorg | uid:usr_reorg', hanko: '0x' + '2a'.repeat(65) },
      };

      const key = outbox.enqueue(entry50);
      expect(outbox.enqueue({ ...entry50, blockNumber: 51 })).toBe(key);
      expect(
        outbox.db.query<{ block_number: number }, [string]>('SELECT block_number FROM reserve_outbox WHERE event_key = ?').get(key)
          ?.block_number,
      ).toBe(51);

      // Reset back to stale pre-reorg block 50 and verify flush reconciles 50 -> 51 via receipt instead of expiring.
      outbox.db.run('UPDATE reserve_outbox SET block_number = 50 WHERE event_key = ?', [key]);
      let receiptOutage = true;
      const rpcSend: RpcSend = async (method, params) => {
        if (method === 'eth_getTransactionReceipt') {
          if (receiptOutage) throw new Error('RPC_OUTAGE');
          return chain.receipts.get(51)?.[0] ?? null;
        }
        if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
        if (method === 'eth_getBlockReceipts') return chain.receipts.get(Number(params[0])) ?? null;
        throw new Error(`unexpected rpc ${method}`);
      };
      let recordedInCustody = false;
      const fetchOk = (async (_input: string | URL | Request, init?: RequestInit) => {
        const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
        if (Object.hasOwn(payload, 'eventKey') && !Object.hasOwn(payload, 'evidence') && !recordedInCustody) {
          return new Response(JSON.stringify({ ok: false, error: 'CUSTODY_RESERVE_NOT_RECORDED' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      expect(
        await outbox.flush('http://127.0.0.1:2', {
          tipHeight: 307,
          tipConfirmedFinalized: true,
          chainId,
          depository,
          rpcSend,
          fetchImpl: fetchOk,
        }),
      ).toEqual({ delivered: 0, failed: 1 });
      expect(
        outbox.db.query<{ failed_at: number | null }, [string]>('SELECT failed_at FROM reserve_outbox WHERE event_key = ?').get(key)
          ?.failed_at,
      ).toBeNull();

      receiptOutage = false;
      expect(
        await outbox.flush('http://127.0.0.1:2', {
          tipHeight: 307,
          tipConfirmedFinalized: true,
          chainId,
          depository,
          rpcSend,
          fetchImpl: fetchOk,
        }),
      ).toEqual({ delivered: 1, failed: 0 });
      const row = outbox.db
        .query<{ block_number: number; delivered_at: number | null; failed_at: number | null }, [string]>(
          'SELECT block_number, delivered_at, failed_at FROM reserve_outbox WHERE event_key = ?',
        )
        .get(key);
      expect(row?.block_number).toBe(51);
      expect(row?.delivered_at).not.toBeNull();
      expect(row?.failed_at).toBeNull();
      expect(() => outbox.enqueue({ ...entry50, blockNumber: 52 })).toThrow('CUSTODY_OUTBOX_BINDING_CONFLICT');
      const prunedKey = outbox.enqueue({
        ...entry50,
        nonce: 1612n,
        batchHash: computeBatchHankoHash(BigInt(chainId), depository, reserveExample.issuer, r2rBatch, 1612n),
        txHash: id('astra63-pruned-tx'),
        blockNumber: 50,
        tag: { description: 'Reorg pruned | uid:usr_reorg', hanko: '0x' + '2b'.repeat(65) },
      });
      receiptOutage = true;
      recordedInCustody = true;
      expect(
        await outbox.flush('http://127.0.0.1:2', {
          tipHeight: 307,
          tipConfirmedFinalized: true,
          chainId,
          depository,
          rpcSend,
          fetchImpl: fetchOk,
        }),
      ).toEqual({ delivered: 1, failed: 0 });
      expect(
        outbox.db.query<{ delivered_at: number | null }, [string]>('SELECT delivered_at FROM reserve_outbox WHERE event_key = ?').get(prunedKey)
          ?.delivered_at,
      ).not.toBeNull();
      // Delivered entry still rejects hanko rotation.
      expect(() => outbox.enqueue({
        ...entry50,
        tag: { description: entry50.tag.description, hanko: '0x' + '2c'.repeat(65) },
      })).toThrow('CUSTODY_OUTBOX_BINDING_CONFLICT');
      // Undelivered entry permits hanko replacement on board rotation for identical payment + description.
      const rotEntry = {
        ...entry50,
        nonce: 1613n,
        batchHash: computeBatchHankoHash(BigInt(chainId), depository, reserveExample.issuer, r2rBatch, 1613n),
        txHash: id('rc9-rot-tx'),
        blockNumber: 50,
        tag: { description: 'Board rot | uid:usr_rot', hanko: '0x' + '3a'.repeat(65) },
      };
      const rotKey = outbox.enqueue(rotEntry);
      const freshHanko = '0x' + '3b'.repeat(65);
      expect(() => outbox.enqueue({ ...rotEntry, tag: { description: rotEntry.tag.description, hanko: freshHanko } }))
        .toThrow('CUSTODY_OUTBOX_BINDING_CONFLICT');
      expect(outbox.enqueue({ ...rotEntry, replaceHanko: true, tag: { description: rotEntry.tag.description, hanko: freshHanko } })).toBe(rotKey);
      expect(
        outbox.db.query<{ tag_hanko: string }, [string]>('SELECT tag_hanko FROM reserve_outbox WHERE event_key = ?').get(rotKey)
          ?.tag_hanko,
      ).toBe(freshHanko);
      outbox.db.run('UPDATE reserve_outbox SET last_error = ? WHERE event_key = ?', [
        'HTTP_400:CUSTODY_RESERVE_TAG_SIGNATURE',
        rotKey,
      ]);
      const refreshedHanko = '0x' + '3d'.repeat(65);
      expect(outbox.enqueue({ ...rotEntry, tag: { description: rotEntry.tag.description, hanko: refreshedHanko } })).toBe(rotKey);
      expect(
        outbox.db.query<{ tag_hanko: string; last_error: string | null }, [string]>(
          'SELECT tag_hanko, last_error FROM reserve_outbox WHERE event_key = ?',
        ).get(rotKey),
      ).toEqual({ tag_hanko: refreshedHanko, last_error: null });
      expect(() => outbox.enqueue({ ...rotEntry, replaceHanko: true, tag: { description: 'Changed desc | uid:usr_rot', hanko: '0x' + '3c'.repeat(65) } }))
        .toThrow('CUSTODY_OUTBOX_BINDING_CONFLICT');
    } finally {
      outbox.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
