import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bloom } from '@ethereumjs/vm';
import { Interface, getBytes, hexlify, id, toBeHex, toQuantity, ZeroHash } from 'ethers';
import { cloneEntityState } from '../../../core/__tests__/helpers/entity-account-map';
import { sealedHeader } from '../../../core/__tests__/helpers/jurisdiction/sealed-header';
import { deriveSignerAddressSync } from '../../../core/account/crypto';
import { signEntityHashes } from '../../../core/hanko/signing';
import { ethereumHeaderHash } from '../../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import { ANCESTOR_STEP, createAncestorWalk } from '../../../core/jurisdiction/adapter/receipt/ancestors';
import { computeBatchHankoHash, createEmptyBatch, decodeJBatch, encodeJBatch } from '../../../core/jurisdiction/machine/batch';
import { abiEncodeJBatch } from '../../../core/jurisdiction/machine/batch/codec';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
  hashCertifiedBoardNode,
  verifyCertifiedBoardProof,
} from '../../../core/jurisdiction/machine/board-registry';
import { computeCanonicalReceiptsRoot } from '../../../core/jurisdiction/machine/receipt-codec';
import {
  decodeRuntimeAdapterRequest,
  detachRuntimeAdapterPayload,
  encodeRuntimeAdapterMessage,
} from '../../../core/node/api/runtime-adapter/codec';
import {
  parseConfiguredHubIds,
  readReserveObserver,
  readReservePage,
} from '../../../core/node/api/runtime-adapter/read/reserve-observer';
import { resolveRuntimeAdapterRead } from '../../../core/node/api/runtime-adapter/resolve';
import { signRuntimeAdapterServerIdentity } from '../../../core/node/api/runtime-adapter/security/server-identity-signer';
import { XLN_PROTOCOL_VERSION } from '../../../core/protocol/version';
import { createEmptyEnv } from '../../../core/runtime';
import { Depository__factory } from '../../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { Listing } from '../../bridge/listing';
import { XLN_ASSETS } from '../../bridge/markets';
import { DaemonRpcClient } from '../../daemon-client';
import { claimCustodyStoreIdentity } from '../../identity/claim';
import { custodyEntityPin } from '../../identity/pin';
import {
  decodeVerifiedReserveTransfer,
  reserveAttributionDigest,
  verifyRecordedReserveAttribution,
  verifyReserveAttribution,
} from '../../onchain/attribution';
import { fixture, reserveExample, single } from '../../onchain/attribution.fixture';
import {
  assignSignedReserve,
  ensureReserveCutoverHeight,
  ingestReservePayment,
  receiveReservePayment,
  recordReserveTransfer,
  reserveCursorHeight,
  reserveCutoverHeight,
} from '../../onchain/ledger';
import { buildReserveEvidence, enqueueAndFlushReserveTag, ReserveDepositOutbox, type RpcSend } from '../../onchain/outbox';
import { localAnchor, verifyHankoBatchReceipt } from '../../onchain/receipt';
import { hankoReceiptFixture } from '../../onchain/receipt.fixture';
import { CustodyStore } from '../../store';
import { incomingStream } from '../../stream/incoming';

const { seed, custodyEntityId, hubEntityId, chainId, depository, amount } = reserveExample;
const hubB = id('hub-b');
const hubC = id('hub-c');
const peerNonHub = id('peer-non-hub');
const hubOtherJ = id('hub-other-j');
const walletA = '0x' + '61'.repeat(20);
const walletB = '0x' + '62'.repeat(20);
const walletC = '0x' + '63'.repeat(20);
const depositoryIface: Interface = Depository__factory.createInterface();

const requireDepositoryEvent = (name: string) => {
  const fragment = depositoryIface.getEvent(name);
  if (!fragment) throw new Error(`missing Depository event fragment: ${name}`);
  return fragment;
};

const withHubAllowlist = <T extends { hubEntityId?: string }>(observer: T, hubEntityIds: string[]) => {
  const { hubEntityId: _singleHub, ...rest } = observer;
  return { ...rest, hubEntityIds };
};

const freePort = () =>
  new Promise<number>(resolve => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

function encodedR2c(hub: string, target = custodyEntityId, value = amount) {
  const batch = createEmptyBatch();
  batch.reserveToCollateral.push({
    receivingEntity: target,
    tokenId: 2,
    pairs: [{ entity: hub, amount: value }],
  });
  return encodeJBatch(batch);
}

function advanceTip(
  base: Awaited<ReturnType<typeof fixture>>['context']['observerState'],
  parentHash: string,
  height: number,
  timestamp: number,
) {
  const next = cloneEntityState(base);
  const header = sealedHeader({ number: height, parentHash, stateRoot: id(`tip-${height}`) });
  header['timestamp'] = toQuantity(timestamp);
  header.hash = ethereumHeaderHash(header);
  next.timestamp = timestamp * 1000;
  next.lastFinalizedJHeight = height;
  next.jHistoryFinality = { ...next.jHistoryFinality!, finalizedThroughHeight: height, tipBlockHash: header.hash };
  next.certifiedBoardState = { ...next.certifiedBoardState!, finalizedJHeight: height, finalizedJBlockHash: header.hash };
  return { state: next, header };
}

function receiptObjectFromEvidence(
  txHash: string,
  blockNumber: number,
  blockHash: string,
  issuer: string,
  batchHash: string,
  nonce: bigint,
  dep = depository,
) {
  const reserveUpdated = requireDepositoryEvent('ReserveUpdated');
  const hankoBatchProcessed = requireDepositoryEvent('HankoBatchProcessed');
  const logs = [
    { address: dep, ...depositoryIface.encodeEventLog(reserveUpdated, [issuer, 1n, 10n]) },
    { address: dep, ...depositoryIface.encodeEventLog(hankoBatchProcessed, [issuer, batchHash, nonce]) },
  ];
  const bloom = new Bloom();
  for (const log of logs) for (const value of [log.address, ...log.topics]) bloom.add(getBytes(value));
  return {
    transactionHash: txHash,
    transactionIndex: toQuantity(0),
    blockNumber: toQuantity(blockNumber),
    blockHash,
    type: '0x2',
    status: '0x1',
    cumulativeGasUsed: toQuantity(100_000),
    logsBloom: hexlify(bloom.bitvector),
    logs: logs.map((log, idx) => ({ ...log, blockNumber: toQuantity(blockNumber), blockHash, transactionHash: txHash, transactionIndex: toQuantity(0), logIndex: toQuantity(idx) })),
  };
}

async function buildChainBlocks(
  from: number,
  to: number,
  initialParent: string,
  txByHeight: Map<number, { txHash: string; issuer: string; batchHash: string; nonce: bigint; encodedBatch: string }>,
) {
  const emptyRoot = await computeCanonicalReceiptsRoot([]);
  const headers = new Map<number, Record<string, unknown>>();
  const receipts = new Map<number, unknown[]>();
  const txs = new Map<string, { hash: string; transactionIndex: string; to: string; input: string; blockHash: string }>();
  let parent = initialParent;
  for (let h = from; h <= to; h++) {
    const entry = txByHeight.get(h);
    const rs = entry
      ? [receiptObjectFromEvidence(entry.txHash, h, ZeroHash, entry.issuer, entry.batchHash, entry.nonce)]
      : [];
    const root = rs.length > 0 ? await computeCanonicalReceiptsRoot(rs as never) : emptyRoot;
    const hdr = sealedHeader({ number: h, parentHash: parent, stateRoot: id(`st-${h}`), receiptsRoot: root });
    hdr['timestamp'] = toQuantity(h);
    hdr['logsBloom'] = rs.length > 0 ? (rs[0] as { logsBloom: string }).logsBloom : '0x' + '00'.repeat(256);
    hdr['transactions'] = entry ? [entry.txHash] : [];
    hdr['hash'] = ethereumHeaderHash(hdr);
    for (const r of rs as Array<{ blockHash: string; logs: Array<{ blockHash: string }> }>) {
      r.blockHash = String(hdr['hash']);
      for (const l of r.logs) l.blockHash = String(hdr['hash']);
    }
    if (entry) {
      txs.set(entry.txHash.toLowerCase(), {
        hash: entry.txHash.toLowerCase(),
        transactionIndex: toQuantity(0),
        to: depository,
        input: depositoryIface.encodeFunctionData('processBatch', [entry.issuer, entry.encodedBatch, '0x', entry.nonce]),
        blockHash: String(hdr['hash']),
      });
    }
    headers.set(h, hdr);
    receipts.set(h, rs);
    parent = String(hdr['hash']);
  }
  return { headers, receipts, txs, tipHash: parent };
}

/** One custody entity in a Runtime whose node serves `chain`. */
function pagedEntity(base: Awaited<ReturnType<typeof fixture>>['context']['observerState'], first: Awaited<ReturnType<typeof buildChainBlocks>>) {
  let chain = first;
  const send: RpcSend = async (method, params) => {
    if (method === 'eth_getBlockByNumber') return chain.headers.get(Number(params[0])) ?? null;
    if (method === 'eth_getBlockReceipts') return chain.receipts.get(Number(params[0])) ?? null;
    if (method === 'eth_getTransactionByHash') return chain.txs.get(String(params[0]).toLowerCase()) ?? null;
    throw new Error(`unexpected rpc ${method}`);
  };
  const env = createEmptyEnv('paged-entity');
  const state = cloneEntityState(base);
  state.accounts = new Map() as never;
  const finalize = ({ headers, tipHash }: typeof chain) => {
    const height = headers.size;
    state.lastFinalizedJHeight = height;
    state.jHistoryFinality = { ...state.jHistoryFinality!, finalizedThroughHeight: height, tipBlockHash: tipHash };
    state.certifiedBoardState = { ...state.certifiedBoardState!, finalizedJHeight: height, finalizedJBlockHash: tipHash };
  };
  finalize(first);
  env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: '0x' + '81'.repeat(20), state } as never);
  env.infrastructure = { liveJAdapters: new Map([[state.config.jurisdiction!.name, { provider: { send } } as never]]) };
  return { env, state, finalize, serve: (next: typeof chain) => { chain = next; } };
}

function startWsDaemonStub(
  port: number,
  daemonSeed: string,
  handler: (path: string, query?: Record<string, unknown>) => Promise<unknown>,
) {
  const env = createEmptyEnv(daemonSeed);
  return Bun.serve({
    hostname: '127.0.0.1',
    port,
    fetch(req, server) {
      if (server.upgrade(req)) return undefined;
      return new Response('upgrade required', { status: 426 });
    },
    websocket: {
      open() {},
      async message(ws, raw) {
        const req = decodeRuntimeAdapterRequest(raw);
        if (req.op === 'auth') {
          const identity = signRuntimeAdapterServerIdentity(env, req.challenge);
          ws.send(
            encodeRuntimeAdapterMessage({
              v: XLN_PROTOCOL_VERSION,
              inReplyTo: req.id,
              ok: true,
              payload: {
                authLevel: 'full',
                commandLaneKind: 'capability',
                expiresAtMs: Date.now() + 60_000,
                currentHeight: 1,
                commandReady: true,
                commandReadyReason: null,
                nextCommandSequence: 1,
                ...identity,
              },
            }),
          );
          return;
        }
        if (req.op === 'read') {
          try {
            const payload = await handler(req.path, req.query as Record<string, unknown> | undefined);
            ws.send(encodeRuntimeAdapterMessage({ v: XLN_PROTOCOL_VERSION, inReplyTo: req.id, ok: true, payload }));
          } catch (error) {
            ws.send(
              encodeRuntimeAdapterMessage({
                v: XLN_PROTOCOL_VERSION,
                inReplyTo: req.id,
                ok: false,
                error: { code: 'E_INTERNAL', message: error instanceof Error ? error.message : String(error), retryable: false },
              }),
            );
          }
        }
      },
    },
  });
}

type CustodyHealth = {
  ok: boolean;
  custody: {
    connected: boolean;
    lastSyncOkAt: number | null;
    stopped: string | null;
    reserveCursorHeight: number | null;
    reserveCutoverHeight: number | null;
    lastFinalizedJHeight: number | null;
    chainId: number | null;
    depository: string | null;
    lastReserveSyncOkAt: number | null;
    lastReserveSyncError: string | null;
  };
};

async function waitForHealth(origin: string): Promise<CustodyHealth> {
  for (let i = 0; i < 100; i++) {
    const res = await fetch(`${origin}/api/health`).catch(() => null);
    if (res?.ok) return (await res.json()) as CustodyHealth;
    await Bun.sleep(100);
  }
  throw new Error(`custody service not ready at ${origin}`);
}

async function waitForSync(origin: string, minLastSyncOkAt = 1): Promise<CustodyHealth> {
  for (let i = 0; i < 100; i++) {
    const health = await waitForHealth(origin);
    if (health.custody.lastSyncOkAt !== null && health.custody.lastSyncOkAt >= minLastSyncOkAt && health.custody.stopped === null) return health;
    await Bun.sleep(100);
  }
  throw new Error(`custody journal sync did not complete at ${origin}`);
}

async function waitForReserveCursor(origin: string, targetCursor: number): Promise<CustodyHealth> {
  for (let i = 0; i < 100; i++) {
    const health = await waitForHealth(origin);
    if (
      health.custody.reserveCursorHeight !== null &&
      health.custody.reserveCursorHeight >= targetCursor &&
      health.custody.lastReserveSyncOkAt !== null &&
      health.custody.lastReserveSyncError === null
    ) {
      return health;
    }
    await Bun.sleep(100);
  }
  throw new Error(`custody reserve cursor did not reach ${targetCursor} at ${origin}`);
}

function spawnCustodyService(opts: {
  port: number;
  wsPort: number;
  dbPath: string;
  entityId: string;
  runtimeSeed: string;
  hubIds?: string[];
}) {
  return Bun.spawn([process.execPath, join(import.meta.dir, '../../server.ts')], {
    env: {
      PATH: process.env['PATH'] ?? '',
      CUSTODY_HOST: '127.0.0.1',
      CUSTODY_PORT: String(opts.port),
      CUSTODY_HTTPS: '0',
      CUSTODY_DB_PATH: opts.dbPath,
      CUSTODY_DAEMON_WS: `ws://127.0.0.1:${opts.wsPort}/rpc`,
      CUSTODY_DAEMON_AUTH_AUDIENCE: '0x' + '61'.repeat(20),
      CUSTODY_ENTITY_ID: opts.entityId,
      CUSTODY_SIGNER_ID: '0x' + '81'.repeat(20),
      CUSTODY_JURISDICTION_ID: 'testnet',
      ...(opts.hubIds ? { CUSTODY_HUB_IDS: opts.hubIds.join(',') } : {}),
      XLN_CHILD_SECRET_FD: '0',
    },
    stdin: new Blob([JSON.stringify({ daemonRuntimeSeed: opts.runtimeSeed, daemonAuthSeed: opts.runtimeSeed })]),
    stdout: 'ignore',
    stderr: 'ignore',
  });
}

test('untagged r2r and multi-hub r2c survive restart as pending and ignore duplicate submission', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'custody-auto-1-'));
  const path = join(dir, 'ledger.db');
  let store = new CustodyStore(path);
  try {
    const user = store.openWalletSession(walletA, 'sess-a').userId;
    const r2rBatch = encodeJBatch(single('r2r'));
    const r2cBatch = encodedR2c(hubB);
    const r2r = await fixture(r2rBatch, 101n, 201);
    const r2c = await fixture(r2cBatch, 102n, 202);
    const multiHubObserver = withHubAllowlist(r2c.context, [hubEntityId, hubB]);

    expect(
      await ingestReservePayment(store, async () => r2r.context, { evidence: r2r.evidence, encodedBatch: r2rBatch }),
    ).toMatchObject({ ok: true, rail: 'r2r', status: 'pending', userId: null, credited: false });

    for (const badHubs of [[hubEntityId], [custodyEntityId], [ZeroHash]]) {
      await expect(
        ingestReservePayment(store, async () => withHubAllowlist(r2c.context, badHubs), {
          evidence: r2c.evidence,
          encodedBatch: r2cBatch,
        }),
      ).rejects.toThrow('CUSTODY_RESERVE_COLLATERAL_PAIR');
    }

    const r2cResult = await ingestReservePayment(store, async () => multiHubObserver, {
      evidence: r2c.evidence,
      encodedBatch: r2cBatch,
    });
    expect(r2cResult).toMatchObject({ ok: true, rail: 'r2c', status: 'pending', userId: null, credited: false });

    const transfer = decodeVerifiedReserveTransfer(r2c.receipt, r2cBatch, multiHubObserver);
    await expect(
      verifyReserveAttribution(transfer, await r2c.sign('uid:' + user), withHubAllowlist(r2c.context, [hubC])),
    ).rejects.toThrow('CUSTODY_RESERVE_OBSERVER');

    store.close();
    store = new CustodyStore(path);
    expect(store.getBalanceAmount(user, 2)).toBe(0n);
    expect(store.unassignedDeposits()).toHaveLength(2);
    const dup = await ingestReservePayment(store, async () => multiHubObserver, {
      evidence: r2c.evidence,
      encodedBatch: r2cBatch,
    });
    expect(dup).toMatchObject({ ok: true, eventKey: r2cResult.eventKey, rail: 'r2c', status: 'pending', credited: false });
    expect(store.unassignedDeposits()).toHaveLength(2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('late signed tag after restart credits exact user once and emits SSE incoming event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'custody-auto-2-'));
  const path = join(dir, 'ledger.db');
  let store = new CustodyStore(path);
  try {
    const session = store.openWalletSession(walletA, 'sess-sse');
    const encoded = encodedR2c(hubB);
    const fx = await fixture(encoded, 103n, 203);
    const observer = withHubAllowlist(fx.context, [hubEntityId, hubB]);
    const pending = await ingestReservePayment(store, async () => observer, { evidence: fx.evidence, encodedBatch: encoded });
    expect(pending.status).toBe('pending');
    store.close();
    store = new CustodyStore(path);
    expect(store.getBalanceAmount(session.userId, 2)).toBe(0n);

    const tag = await fx.sign('Order 42 | uid:' + session.userId);
    const credited = await ingestReservePayment(store, async () => observer, { evidence: fx.evidence, encodedBatch: encoded, tag });
    expect(credited).toMatchObject({ ok: true, eventKey: pending.eventKey, rail: 'r2c', status: 'credited', userId: session.userId, credited: true });
    expect(store.getBalanceAmount(session.userId, 2)).toBe(amount);

    const stream = incomingStream(new Request('http://localhost/api/incoming?after=0'), store, session);
    const reader = stream.body!.getReader();
    const chunk = new TextDecoder().decode((await reader.read()).value);
    expect(chunk).toStartWith('id: 1\nevent: deposit\n');
    expect(chunk).toContain(pending.eventKey);
    expect(chunk).toContain('"rail":"r2c"');
    await reader.cancel();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-signup signed tag preserves I1 on reopen, auto-claims on openWalletSession, and respects pause/unpause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'custody-auto-3-'));
  const path = join(dir, 'ledger.db');
  let store = new CustodyStore(path);
  try {
    const temp = store.openWalletSession(walletA, 'temp-a');
    const preUser = temp.userId;
    store.db.run('DELETE FROM sessions WHERE user_id=?', [preUser]);
    store.db.run('DELETE FROM wallet_owners WHERE user_id=?', [preUser]);
    const encoded = encodeJBatch(single('r2r'));
    const fx = await fixture(encoded, 104n, 204);
    const tag = await fx.sign('Prepaid | uid:' + preUser);
    const before = await ingestReservePayment(store, async () => fx.context, { evidence: fx.evidence, encodedBatch: encoded, tag });
    expect(before).toMatchObject({ ok: true, rail: 'r2r', status: 'pending', userId: null, credited: false });
    store.close();

    const bytesBefore = readFileSync(path);
    store = new CustodyStore(path);
    expect(readFileSync(path).equals(bytesBefore)).toBe(true);

    const assetSymbol = XLN_ASSETS.find(asset => asset.tokenId === 2)!.symbol;
    const listing = new Listing(store.db, false);
    listing.change(assetSymbol, { deposits: false }, { actor: 'ops', note: 'pause' });
    store.db.run('INSERT INTO wallet_owners(runtime_id,user_id) VALUES (?,?)', [walletA, preUser]);
    store.openWalletSession(walletA, 'sess-reopen');
    expect(store.unassignedDeposits()).toEqual([]);
    expect(store.getBalanceAmount(preUser, 2)).toBe(0n);
    expect(await ingestReservePayment(store, async () => fx.context, { evidence: fx.evidence, encodedBatch: encoded, tag })).toMatchObject({ status: 'held', userId: preUser, credited: false });
    listing.change(assetSymbol, { deposits: true }, { actor: 'ops', note: 'resume' });
    store.creditWaitingDeposits();
    expect(store.getBalanceAmount(preUser, 2)).toBe(amount);

    const encoded2 = encodeJBatch(single('r2r'));
    const fx2 = await fixture(encoded2, 105n, 205);
    const secondUser = 'usr_pre_signup_instant';
    await ingestReservePayment(store, async () => fx2.context, { evidence: fx2.evidence, encodedBatch: encoded2, tag: await fx2.sign('uid:' + secondUser) });
    store.db.run('INSERT INTO wallet_owners(runtime_id,user_id) VALUES (?,?)', [walletB, secondUser]);
    store.openWalletSession(walletB, 'sess-b');
    expect(store.getBalanceAmount(secondUser, 2)).toBe(amount);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestReservePayment uses ONE atomic observer snapshot even if a newer block arrives mid-request', async () => {
  const store = new CustodyStore(':memory:');
  try {
    const user = store.openWalletSession(walletA, 'one').userId;
    const encoded = encodeJBatch(single('r2r'));
    const fx = await fixture(encoded, 109n, 209);
    const tag = await fx.sign('SingleSnap | uid:' + user);
    const seenHints: Array<string | undefined> = [];
    let calls = 0;
    const result = await ingestReservePayment(
      store,
      async payerHint => {
        seenHints.push(payerHint);
        calls += 1;
        if (calls === 1) return fx.context;
        const advanced = advanceTip(fx.context.observerState, fx.evidence.header['hash'] as string, 210, 210);
        return { ...fx.context, observerState: advanced.state };
      },
      { evidence: fx.evidence, encodedBatch: encoded, tag },
    );
    expect(calls).toBe(1);
    expect(seenHints).toEqual([reserveExample.issuer]);
    expect(result).toMatchObject({ ok: true, status: 'credited', userId: user, credited: true });
    expect(store.getBalanceAmount(user, 2)).toBe(amount);
  } finally {
    store.close();
  }
});

test('duplicate/re-signed tags are idempotent while conflicting or post-manual tags reject with ALREADY_ASSIGNED', async () => {
  const store = new CustodyStore(':memory:');
  try {
    const one = store.openWalletSession(walletA, 'one').userId;
    const two = store.openWalletSession(walletB, 'two').userId;
    const three = store.openWalletSession(walletC, 'three').userId;
    const encoded1 = encodeJBatch(single('r2r'));
    const fx1 = await fixture(encoded1, 106n, 206);
    const first = await ingestReservePayment(store, async () => fx1.context, { evidence: fx1.evidence, encodedBatch: encoded1, tag: await fx1.sign('INV-1 | uid:' + one) });
    const replay = await ingestReservePayment(store, async () => fx1.context, { evidence: fx1.evidence, encodedBatch: encoded1, tag: await fx1.sign('INV-1 | uid:' + one) });
    expect(replay).toMatchObject({ eventKey: first.eventKey, status: 'credited', userId: one, credited: true });
    expect(store.getBalanceAmount(one, 2)).toBe(amount);

    await expect(ingestReservePayment(store, async () => fx1.context, { evidence: fx1.evidence, encodedBatch: encoded1, tag: await fx1.sign('INV-1 | uid:' + two) })).rejects.toThrow('CUSTODY_RESERVE_ALREADY_ASSIGNED');
    await expect(ingestReservePayment(store, async () => fx1.context, { evidence: fx1.evidence, encodedBatch: encoded1, tag: await fx1.sign('INV-2 | uid:' + one) })).rejects.toThrow('CUSTODY_RESERVE_ALREADY_ASSIGNED');

    const encoded2 = encodeJBatch(single('r2r'));
    const fx2 = await fixture(encoded2, 107n, 207);
    const key2 = await receiveReservePayment(store, fx2.context, fx2.evidence, encoded2);
    store.assignDeposit(key2, two);
    await expect(ingestReservePayment(store, async () => fx2.context, { evidence: fx2.evidence, encodedBatch: encoded2, tag: await fx2.sign('uid:' + three) })).rejects.toThrow('CUSTODY_RESERVE_ALREADY_ASSIGNED');
  } finally {
    store.close();
  }
});

test('ingestReservePayment rejects malformed payloads at the boundary', async () => {
  const store = new CustodyStore(':memory:');
  try {
    const encoded = encodeJBatch(single('r2r'));
    const fx = await fixture(encoded, 108n, 208);
    let resolverCalls = 0;
    const resolver = async () => { resolverCalls += 1; return fx.context; };
    const invalidPayloads: unknown[] = [
      null, [], 'x', {},
      { evidence: fx.evidence, encodedBatch: '0x123' },
      { evidence: fx.evidence, encodedBatch: encoded, extra: true },
      { evidence: null, encodedBatch: encoded },
      { evidence: { ...fx.evidence, extra: 1 }, encodedBatch: encoded },
      { evidence: { ...fx.evidence, proof: { ...fx.evidence.proof, transactionIndex: -1 } }, encodedBatch: encoded },
      { evidence: { ...fx.evidence, proof: { ...fx.evidence.proof, proofNodes: [123] } }, encodedBatch: encoded },
      { evidence: { ...fx.evidence, descendants: Array.from({ length: 257 }, () => ({})) }, encodedBatch: encoded },
      { evidence: fx.evidence, encodedBatch: encoded, tag: null },
      { evidence: fx.evidence, encodedBatch: encoded, tag: { description: 'uid:u1' } },
      { evidence: fx.evidence, encodedBatch: encoded, tag: { description: 'uid:u1', hanko: '0x00', extra: 1 } },
    ];
    for (const payload of invalidPayloads) {
      await expect(ingestReservePayment(store, resolver, payload)).rejects.toThrow('CUSTODY_RESERVE_PAYLOAD_INVALID');
    }
    expect(resolverCalls).toBe(0);
  } finally {
    store.close();
  }
});

test('readReserveObserver authorizes remote hubs only via hubIds allowlist and never trusts gossiped isHub', async () => {
  const env = createEmptyEnv(seed);
  const encoded = encodeJBatch(single('r2r'));
  const payer = toBeHex(1n, 32);
  const batchHash = computeBatchHankoHash(BigInt(chainId), depository, payer, encoded, 1n);
  const [observerState, evidence] = await hankoReceiptFixture({ issuer: payer, batchHash, nonce: 1n, chainId, depository, height: 123, observerEntityId: custodyEntityId });
  const jurisdiction = observerState.config.jurisdiction!;
  const signer = deriveSignerAddressSync(seed, '1').toLowerCase();
  const nodes = getCertifiedBoardNodeStore(env);
  const genesis = applyCertifiedBoardRegistryEvent(undefined, nodes, jurisdiction, {
    type: 'FoundationBootstrapped',
    blockNumber: 1,
    blockHash: id('first'),
    transactionHash: id('deploy'),
    logIndex: 0,
    data: { recipient: signer, boardHash: reserveExample.issuer, controlTokenId: '1', dividendTokenId: '1' },
  });
  cacheCertifiedBoardNodes(env, genesis.newNodes);
  observerState.certifiedBoardState!.boardRegistryRoot = genesis.state.boardRegistryRoot;
  const sameDomain = { chainId, depositoryAddress: depository };
  const otherDomain = { chainId: chainId + 1, depositoryAddress: '0x' + 'ee'.repeat(20) };

  observerState.accounts = new Map([
    [hubEntityId, { state: { domain: sameDomain } }],
    [hubB, { state: { domain: sameDomain } }],
    [peerNonHub, { state: { domain: sameDomain } }],
    [hubOtherJ, { state: { domain: otherDomain } }],
  ]) as never;

  env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: signer, state: observerState } as never);
  env.state.eReplicas.set(`${hubEntityId}:1`, {
    entityId: hubEntityId,
    signerId: signer,
    state: { ...observerState, entityId: hubEntityId, profile: { ...observerState.profile, isHub: true } },
  } as never);
  env.state.eReplicas.set(`${peerNonHub}:1`, {
    entityId: peerNonHub,
    signerId: signer,
    state: { ...observerState, entityId: peerNonHub, profile: { ...observerState.profile, isHub: false } },
  } as never);
  env.gossip = {
    getProfile: (entity: string) => {
      if (entity === hubB) return { metadata: { isHub: true, jurisdiction } };
      if (entity === hubOtherJ) return { metadata: { isHub: true, jurisdiction: { ...jurisdiction, ...otherDomain } } };
      if (entity === peerNonHub) return { metadata: { isHub: true, jurisdiction } };
      return undefined;
    },
  } as never;

  // Without hubIds allowlist, remote hubB is REJECTED even when gossip claims isHub: true.
  const withoutAllowlist = detachRuntimeAdapterPayload(readReserveObserver({ env }, custodyEntityId, { q: payer }));
  expect(withoutAllowlist.hubEntityIds).toEqual([hubEntityId]);
  expect(withoutAllowlist.hubEntityIds).not.toContain(hubB);
  expect(withoutAllowlist.hubEntityIds).not.toContain(peerNonHub);
  expect(withoutAllowlist.hubEntityIds).not.toContain(hubOtherJ);

  // With hubIds allowlist, remote hubB is authorized while local non-hub and cross-J hub stay rejected.
  const snapshot = detachRuntimeAdapterPayload(
    readReserveObserver({ env }, custodyEntityId, {
      q: payer,
      hubIds: `${hubEntityId},${hubB},${peerNonHub},${hubOtherJ}`,
    }),
  );
  expect(snapshot.hubEntityIds.sort()).toEqual([hubB, hubEntityId].sort());
  expect(snapshot.hubEntityIds).not.toContain(peerNonHub);
  expect(snapshot.hubEntityIds).not.toContain(hubOtherJ);

  // When hubIds names only remote hubB, local hubEntityId is filtered out as well.
  const remoteOnly = detachRuntimeAdapterPayload(readReserveObserver({ env }, custodyEntityId, { q: payer, hubIds: hubB }));
  expect(remoteOnly.hubEntityIds).toEqual([hubB]);

  const verifiedRecord = verifyCertifiedBoardProof(snapshot.certifiedBoardState!.boardRegistryRoot, snapshot.certifiedBoardProof!);
  expect(verifiedRecord?.entityId).toBe(payer);

  const clientNodes = new Map(snapshot.certifiedBoardProof!.nodes.map(node => [hashCertifiedBoardNode(node), node]));
  const clientObserver = {
    env: { infrastructure: { certifiedBoardNodes: clientNodes } } as never,
    observerState: {
      entityId: snapshot.entityId, timestamp: snapshot.timestamp, config: { ...snapshot.config },
      lastFinalizedJHeight: snapshot.lastFinalizedJHeight, jHistoryFinality: snapshot.jHistoryFinality!, certifiedBoardState: snapshot.certifiedBoardState!,
    } as never,
    custodyEntityId: snapshot.entityId,
    hubEntityIds: snapshot.hubEntityIds,
  };
  const nonHubR2c = await fixture(encodedR2c(peerNonHub), 2n, 123);
  expect(() =>
    decodeVerifiedReserveTransfer(
      nonHubR2c.receipt,
      encodedR2c(peerNonHub),
      withHubAllowlist(nonHubR2c.context, clientObserver.hubEntityIds),
    ),
  ).toThrow('CUSTODY_RESERVE_COLLATERAL_PAIR');
  const otherJR2c = await fixture(encodedR2c(hubOtherJ), 3n, 123);
  expect(() =>
    decodeVerifiedReserveTransfer(
      otherJR2c.receipt,
      encodedR2c(hubOtherJ),
      withHubAllowlist(otherJR2c.context, clientObserver.hubEntityIds),
    ),
  ).toThrow('CUSTODY_RESERVE_COLLATERAL_PAIR');

  const receipt = await verifyHankoBatchReceipt(clientObserver.observerState, evidence);
  const transfer = decodeVerifiedReserveTransfer(receipt, encoded, clientObserver);
  const [hanko] = await signEntityHashes(env, payer, '1', [reserveAttributionDigest(receipt, 'uid:usr_proof')], {
    ...observerState, entityId: payer, config: { ...observerState.config, validators: [signer], shares: { [signer]: 1n } },
  });
  expect((await verifyReserveAttribution(transfer, { description: 'uid:usr_proof', hanko: hanko! }, clientObserver)).userId).toBe('usr_proof');
});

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
