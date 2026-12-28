import { createServer } from 'node:net';
import { join } from 'node:path';
import { Bloom } from '@ethereumjs/vm';
import { type Interface, getBytes, hexlify, id, toQuantity, ZeroHash } from 'ethers';
import { cloneEntityState } from '../../../core/__tests__/helpers/entity-account-map';
import { sealedHeader } from '../../../core/__tests__/helpers/jurisdiction/sealed-header';
import { ethereumHeaderHash } from '../../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import { createEmptyBatch, encodeJBatch } from '../../../core/jurisdiction/machine/batch';
import { computeCanonicalReceiptsRoot } from '../../../core/jurisdiction/machine/receipt-codec';
import { decodeRuntimeAdapterRequest, encodeRuntimeAdapterMessage } from '../../../core/node/api/runtime-adapter/codec';
import { signRuntimeAdapterServerIdentity } from '../../../core/node/api/runtime-adapter/security/server-identity-signer';
import { XLN_PROTOCOL_VERSION } from '../../../core/protocol/version';
import { createEmptyEnv } from '../../../core/runtime';
import { Depository__factory } from '../../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { type fixture, reserveExample } from '../../onchain/attribution.fixture';
import type { RpcSend } from '../../onchain/outbox';

export type ReserveSuite = Pick<typeof import('bun:test'), 'test' | 'expect'>;

export const { seed, custodyEntityId, hubEntityId, chainId, depository, amount } = reserveExample;
export const hubB = id('hub-b');
export const hubC = id('hub-c');
export const peerNonHub = id('peer-non-hub');
export const hubOtherJ = id('hub-other-j');
export const walletA = '0x' + '61'.repeat(20);
export const walletB = '0x' + '62'.repeat(20);
export const walletC = '0x' + '63'.repeat(20);
export const depositoryIface: Interface = Depository__factory.createInterface();

export const requireDepositoryEvent = (name: string) => {
  const fragment = depositoryIface.getEvent(name);
  if (!fragment) throw new Error(`missing Depository event fragment: ${name}`);
  return fragment;
};

export const withHubAllowlist = <T extends { hubEntityId?: string }>(observer: T, hubEntityIds: string[]) => {
  const { hubEntityId: _singleHub, ...rest } = observer;
  return { ...rest, hubEntityIds };
};

export const freePort = () =>
  new Promise<number>(resolve => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

export function encodedR2c(hub: string, target = custodyEntityId, value = amount) {
  const batch = createEmptyBatch();
  batch.reserveToCollateral.push({
    receivingEntity: target,
    tokenId: 2,
    pairs: [{ entity: hub, amount: value }],
  });
  return encodeJBatch(batch);
}

export function advanceTip(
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

export async function buildChainBlocks(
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
export function pagedEntity(base: Awaited<ReturnType<typeof fixture>>['context']['observerState'], first: Awaited<ReturnType<typeof buildChainBlocks>>) {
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

export function startWsDaemonStub(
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

export type CustodyHealth = {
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

export async function waitForHealth(origin: string): Promise<CustodyHealth> {
  for (let i = 0; i < 100; i++) {
    const res = await fetch(`${origin}/api/health`).catch(() => null);
    if (res?.ok) return (await res.json()) as CustodyHealth;
    await Bun.sleep(100);
  }
  throw new Error(`custody service not ready at ${origin}`);
}

export async function waitForSync(origin: string, minLastSyncOkAt = 1): Promise<CustodyHealth> {
  for (let i = 0; i < 100; i++) {
    const health = await waitForHealth(origin);
    if (health.custody.lastSyncOkAt !== null && health.custody.lastSyncOkAt >= minLastSyncOkAt && health.custody.stopped === null) return health;
    await Bun.sleep(100);
  }
  throw new Error(`custody journal sync did not complete at ${origin}`);
}

export async function waitForReserveCursor(origin: string, targetCursor: number): Promise<CustodyHealth> {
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

export function spawnCustodyService(opts: {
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
