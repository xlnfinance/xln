import { PROOF_BODY_ABI } from '../../../protocol/dispute/proof-body';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AbiCoder, Interface, keccak256, solidityPacked } from 'ethers';

import { deriveSignerAddressSync } from '../../../account/crypto';
import {
  decodeStandardSolidityRevertData,
  isTransientRpcUnavailableError,
  readOptionalRpcBatchBigInt,
  readRequiredRpcBatchBigInt,
  resolveWatcherPollToBlock,
  shouldEmitExternalWalletAllowanceDelta,
  shouldEmitExternalWalletBalanceDelta,
} from '../../../jurisdiction/adapter/rpc-public';
import {
  applyJEventsToEnv,
  buildJEventsRuntimeInput,
  collectRelevantJEventReplicaKeys,
  findWatcherJurisdictionReplica,
  getWatcherStartBlock,
  getMinimumCommittedSignerJHeight,
  getMinimumScannedSignerJHeight,
  isWatcherJHistoryRangeDurable,
  processEventBatch,
  enqueueJHistoryRange,
  enqueueJHistoryRewindForReplicaKeys,
  isEntityReplicaRelevantToWatcher,
  rawEventToJEvents,
  rememberPendingWatcherJBlock,
  resolveCommittedWatcherCursor,
  setJEventIngressTransform,
  setJHistoryRangeIngressTransform,
  settleSeenLogs,
  stageSeenLogs,
  updateWatcherJurisdictionCursor,
} from '../../../jurisdiction/adapter/watcher';
import {
  collectWatcherCanonicalAudit,
  collectTargetedWatcherRewinds,
} from '../../../jurisdiction/adapter/watcher/observe/watcher-reconciliation';
import {
  nextWatcherPollWindow,
  watcherPollWindowLimit,
} from '../../../jurisdiction/adapter/watcher/observe/watcher-poll-policy';
import { enqueueRuntimeInput, isRuntimeMempoolCapacityError } from '../../../runtime/mempool/input-queue';
import { findReserveUpdatedEvidence } from '../../../jurisdiction/machine/events/event-evidence';
import { decodeAuthenticatedWatcherEvents } from '../../../jurisdiction/adapter/rpc-watcher-events';
import { Depository__factory } from '../../../../jurisdictions/typechain-types';
import { encodeInt512 } from '../../../protocol/crypto/abi-money';
import { safeStringify } from '../../../protocol/serialization';
import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { isRpcWatcherTransientError } from '../../../jurisdiction/adapter/rpc/rpc-adapter';
import { createWatchedErc20TokenReader } from '../../../jurisdiction/adapter/rpc-watcher-inputs';
import {
  canonicalJurisdictionEventsHash,
  getJEventJurisdictionRef,
} from '../../../jurisdiction/machine/event-observation';
import {
  buildLocalJPrefixAttestation,
  mergeJPrefixAttestations,
} from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { recordValidatorJHistory } from '../../../jurisdiction/machine/local-history';
import { createEmptyEnv } from '../../../runtime';
import { applyRuntimeTx } from '../../../runtime/tx/tx-handlers';
import type { EntityReplica, JurisdictionConfig } from '../../../entity/types';
import type { RuntimeInput, RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import { createCheckpointBarrierRuntimeTx } from '../../../runtime/checkpoint/barrier';
import { attachCarriedJScanTips } from '../../../runtime/mempool/j-scan-carry';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { emptyEntityAccountMap } from '../../helpers/entity-account-map';

const makeJReplica = (
  name: string,
  blockNumber: bigint,
  depositoryAddress: string,
  chainId = 31_337,
  entityRegistryAddress?: string,
): JReplica => ({
  name,
  blockNumber,
  chainId,
  contracts: {
    depository: depositoryAddress,
    ...(entityRegistryAddress !== undefined ? { entityRegistry: entityRegistryAddress } : {}),
  },
  stateRoot: new Uint8Array(32),
  mempool: [],
  blockDelayMs: 0,
  lastBlockTimestamp: 0,
  position: { x: 0, y: 0, z: 0 },
});

const makeJurisdiction = (name: string, chainId: number, depositoryAddress: string): JurisdictionConfig => ({
  name,
  address: `rpc://${name}`,
  chainId,
  depositoryAddress,
  entityRegistryAddress: `0x${(chainId % 256).toString(16).padStart(2, '0').repeat(20)}`,
});

const makeCursorEnv = (seed: string, replicas: JReplica[], activeJurisdiction?: string): RuntimeReplica => {
  const env = createEmptyEnv(seed);
  env.activeJurisdiction = activeJurisdiction;
  env.state.jReplicas = new Map(replicas.map(replica => [replica.name, replica]));
  return env;
};

const makeReplica = (entityId: string, signerId: string, isProposer: boolean): EntityReplica =>
  ({
    entityId,
    signerId,
    entityEncPubKey: '',
    mempool: [],
    isProposer,
    state: {
      entityId,
      height: 0,
      timestamp: 1_000,
      nonces: new Map(),
      proposals: new Map(),
      config: {
        mode: 'proposer-based',
        threshold: 1n,
        validators: [signerId],
        shares: { [signerId]: 1n },
      },
      reserves: new Map(),
      accounts: emptyEntityAccountMap(entityId),
      deferredAccountProposals: new Map(),
      lastFinalizedJHeight: 0,
      profile: {
        name: 'Replica',
        isHub: false,
        avatar: '',
        bio: '',
        website: '',
      },
      paybook: { entries: new Map(), feesEarned: 0n },
      swapTradingPairs: [],
    },
  }) as EntityReplica;

describe('JAdapter watcher ingress', () => {
  test('a local batch retains external reserve receipt evidence without widening Entity delivery', () => {
    const env = createEmptyEnv('external-reserve-receipt');
    const hub = `0x${'71'.repeat(32)}`;
    const recipient = `0x${'72'.repeat(32)}`;
    const unrelated = `0x${'73'.repeat(32)}`;
    const blockHash = `0x${'aa'.repeat(32)}`;
    const transactionHash = `0x${'ab'.repeat(32)}`;
    const otherTransaction = `0x${'ac'.repeat(32)}`;
    env.state.eReplicas.set(`${hub}:1`, makeReplica(hub, '1', true));
    const event = (name: string, args: Record<string, unknown>, logIndex: number, tx = transactionHash) => ({
      name,
      args,
      logIndex,
      blockNumber: 20,
      blockHash,
      transactionHash: tx,
    });
    const reserve = event('ReserveUpdated', { entity: hub, tokenId: 1n, newBalance: 900n }, 0);
    const batch = event('HankoBatchProcessed', { entityId: hub, batchHash: `0x${'bb'.repeat(32)}`, nonce: 3n }, 2);
    const run = (events: Parameters<typeof processEventBatch>[0]) =>
      processEventBatch(events, env, 20, blockHash, { value: 0 }, 'external-reserve-receipt', undefined, true);
    const expectedInput = run([reserve, batch]);
    const input = run([
      reserve,
      event('ReserveUpdated', { entity: recipient, tokenId: 1n, newBalance: 100n }, 1),
      batch,
      event('ReserveUpdated', { entity: unrelated, tokenId: 1n, newBalance: 999n }, 3, otherTransaction),
      event(
        'HankoBatchProcessed',
        { entityId: unrelated, batchHash: `0x${'bc'.repeat(32)}`, nonce: 1n },
        4,
        otherTransaction,
      ),
    ]);
    expect(input).toEqual(expectedInput);
    expect(env.state.eReplicas.size).toBe(1);
    expect(findReserveUpdatedEvidence(env, recipient, 1, 100n)).toMatchObject({
      transactionHash,
      blockHash,
      blockNumber: 20,
      args: { entity: recipient, tokenId: '1', newBalance: '100' },
    });
    expect(findReserveUpdatedEvidence(env, recipient, 1, 101n)).toBeNull();
    expect(findReserveUpdatedEvidence(env, unrelated, 1, 1n)).toBeNull();
  });

  test('pre-registration history stays durable without fencing the next bootstrap chunk', () => {
    const seed = 'numbered-bootstrap-history-chunk';
    const env = createEmptyEnv(seed);
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const entityId = `0x${'0'.repeat(63)}a`;
    const replicaKey = `${entityId}:${signerId}`;
    const jurisdiction = { ...makeJurisdiction('Bootstrap', 31337, `0x${'71'.repeat(20)}`), registrationBlock: 5 };
    const jurisdictionRef = `stack:${jurisdiction.chainId}:${jurisdiction.depositoryAddress}`;
    const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    const replica = makeReplica(entityId, signerId, true);
    replica.state.config.jurisdiction = jurisdiction;
    env.state.eReplicas.set(replicaKey, replica);
    const events = [
      {
        type: 'ReserveUpdated' as const,
        data: { entity: entityId, tokenId: 1, newBalance: '42' },
        blockNumber: 2,
        blockHash: blockHash(2),
        transactionHash: `0x${'72'.repeat(32)}`,
        logIndex: 0,
      },
    ];
    const observation = {
      type: 'observeJRange' as const,
      data: {
        entityId,
        signerId,
        jurisdictionRef,
        scannedThroughHeight: 2,
        tipBlockHash: blockHash(2),
        blocks: [
          {
            jurisdictionRef,
            jHeight: 2,
            jBlockHash: blockHash(2),
            eventsHash: canonicalJurisdictionEventsHash(events),
            events,
          },
        ],
      },
    };
    const range = enqueueJHistoryRange(
      env,
      [{ timestamp: 2, runtimeTxs: [observation], entityInputs: [] }],
      2,
      blockHash(2),
      undefined,
      [1, 2].map(jHeight => ({ jHeight, jBlockHash: blockHash(jHeight) })),
    );
    expect(range.scannedReplicaKeys).toEqual([replicaKey]);
    expect(range.finalityReplicaKeys).toEqual([]);
    expect(env.runtimeMempool?.runtimeTxs).toContainEqual(observation);
    expect(env.runtimeMempool?.entityInputs).toEqual([]);
  });

  test('receipt watcher refreshes the complete registry in bounded ordered batches', async () => {
    const erc20 = `0x${'41'.repeat(20)}`;
    const entityRegistry = `0x${'42'.repeat(20)}`;
    const iface = Depository__factory.createInterface();
    const entries: Array<readonly [string, bigint, bigint]> = [
      [`0x${'00'.repeat(20)}`, 0n, 0n],
      [erc20, 0n, 0n],
      [entityRegistry, 7n, 2n],
      [entityRegistry, 8n, 2n],
    ];
    const batches: number[][] = [];
    let lengthReads = 0;
    let failedToken = -1;
    let truncate = false;
    let transportFailure: Error | undefined;
    const failures: Record<string, unknown>[] = [];
    const readWatchedTokens = createWatchedErc20TokenReader(
      {
        getTokensLength: async () => {
          lengthReads += 1;
          return BigInt(entries.length);
        },
        getAddress: async () => entityRegistry,
        interface: iface,
      },
      async calls => {
        if (transportFailure) throw transportFailure;
        const ids = calls.map(call => {
          expect(call.method).toBe('eth_call');
          const [transaction, block] = call.params;
          expect(block).toBe('latest');
          if (
            !transaction ||
            typeof transaction !== 'object' ||
            !('data' in transaction) ||
            typeof transaction.data !== 'string'
          )
            throw new Error('TEST_TOKEN_CALL_INVALID');
          // -1 marks the registry length read inside an entry batch.
          if (transaction.data === iface.encodeFunctionData('getTokensLength')) return -1;
          return Number(iface.decodeFunctionData('_tokens', transaction.data)[0]);
        });
        batches.push(ids);
        const results = ids.map(tokenId => {
          if (tokenId === -1) {
            lengthReads += 1;
            return iface.encodeFunctionResult('getTokensLength', [entries.length]);
          }
          if (tokenId === failedToken) throw new Error(`TEST_TOKEN_READ_FAILED:${tokenId}`);
          const entry = entries[tokenId];
          if (!entry) throw new Error(`TEST_TOKEN_MISSING:${tokenId}`);
          return iface.encodeFunctionResult('_tokens', entry);
        });
        return truncate ? results.slice(1) : results;
      },
      payload => failures.push(payload),
    );
    expect(await readWatchedTokens()).toEqual([{ tokenId: 1, address: erc20 }]);
    expect(batches.splice(0)).toEqual([[1, 2, 3]]);
    expect(lengthReads).toBe(1);
    // An unchanged registry costs one batch: its length rides with the entries.
    expect(await readWatchedTokens()).toEqual([{ tokenId: 1, address: erc20 }]);
    expect(batches.splice(0)).toEqual([[-1, 1, 2, 3]]);
    expect(lengthReads).toBe(2);
    // A reorged-out entry fails the one-batch read; the exact read returns the
    // shorter registry instead of halting, and the next poll re-reads exactly.
    const reorgedOut = entries.pop();
    expect(await readWatchedTokens()).toEqual([{ tokenId: 1, address: erc20 }]);
    expect(batches.splice(0)).toEqual([[-1, 1, 2, 3], [1, 2]]);
    if (reorgedOut) entries.push(reorgedOut);
    expect(await readWatchedTokens()).toEqual([{ tokenId: 1, address: erc20 }]);
    expect(batches.splice(0)).toEqual([[-1, 1, 2], [1, 2, 3]]);
    expect(lengthReads).toBe(6);
    // A token registered after the first poll must be included on the next:
    // the changed length rejects the one-batch read and the exact read runs.
    for (let id = 4; id <= 130; id += 1) entries.push([`0x${id.toString(16).padStart(40, '0')}`, 0n, 0n]);
    const refreshed = await readWatchedTokens();
    expect(lengthReads).toBe(8);
    expect(refreshed.map(token => token.tokenId)).toEqual([1, ...Array.from({ length: 127 }, (_, i) => i + 4)]);
    expect(batches.shift()).toEqual([-1, 1, 2, 3]);
    expect(batches.map(batch => batch.length)).toEqual([128, 2]);
    expect(batches.flat()).toEqual(Array.from({ length: 130 }, (_, i) => i + 1));
    failedToken = 129;
    await expect(readWatchedTokens()).rejects.toThrow('J_WATCH_ERC20_REGISTRY_READ_FAILED:TEST_TOKEN_READ_FAILED:129');
    failedToken = -1;
    truncate = true;
    await expect(readWatchedTokens()).rejects.toThrow('J_TOKEN_REGISTRY_BATCH_LENGTH_MISMATCH');
    truncate = false;
    expect(await readWatchedTokens()).toEqual(refreshed);
    expect(lengthReads).toBe(11);
    expect(failures).toHaveLength(2);
    // The watcher must retain locally typed outages through the registry
    // context wrapper; permanent registry failures must still halt the poll.
    for (const failure of [
      new RpcTransportUnavailableError('RPC_BATCH_UNREACHABLE'),
      new Error('RPC_BATCH_INVALID_RESPONSE'),
    ]) {
      transportFailure = failure;
      const error = await readWatchedTokens().then(
        () => undefined,
        error => error,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error.cause).toBe(failure);
      expect(isRpcWatcherTransientError(error)).toBe(failure instanceof RpcTransportUnavailableError);
    }
    transportFailure = undefined;
    expect(await readWatchedTokens()).toEqual(refreshed);
  });

  test('no token log layout wedges wallet log projection', async () => {
    const env = createEmptyEnv('jadapter-custom-token-event');
    const tokenAddress = `0x${'61'.repeat(20)}`;
    const recipient = `0x${'72'.repeat(20)}`;
    const entityId = `0x${'51'.repeat(32)}`;
    const erc20 = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
    const transfer = erc20.encodeEventLog(erc20.getEvent('Transfer')!, [`0x${'71'.repeat(20)}`, recipient, 25n]);
    const baseLog = {
      address: tokenAddress,
      blockNumber: 10,
      blockHash: `0x${'81'.repeat(32)}`,
      transactionHash: `0x${'82'.repeat(32)}`,
    };
    const input = {
      env,
      watcherReplica: makeJReplica('test', 10n, `0x${'62'.repeat(20)}`),
      depositoryAddress: `0x${'62'.repeat(20)}`,
      entityRegistryAddress: `0x${'63'.repeat(20)}`,
      tokenByAddress: new Map([[tokenAddress, { tokenId: 3, address: tokenAddress }]]),
      trackedOwners: new Map([
        [
          recipient,
          [
            {
              entityId,
              watchAfterBlock: 0,
              balanceAfterBlockByToken: new Map([[tokenAddress, 0]]),
              allowanceAfterBlockByKey: new Map(),
            },
          ],
        ],
      ]),
      observedThroughHeight: 10,
      observedTipBlockHash: baseLog.blockHash,
      observedHeadHeight: 10,
      confirmationDepth: 0,
    };

    const decoded = await decodeAuthenticatedWatcherEvents({
      ...input,
      logs: [
        { ...baseLog, topics: [`0x${'99'.repeat(32)}`], data: '0x', index: 0 },
        { ...baseLog, topics: transfer.topics, data: transfer.data, index: 1 },
      ],
    });
    expect(decoded.events).toEqual([
      expect.objectContaining({
        name: 'ExternalWalletDelta',
        args: expect.objectContaining({ entityId, owner: recipient, balanceDelta: '25' }),
      }),
    ]);

    // ERC-721 shares the topic but indexes the third field; another token may
    // put any word or payload there. None is an ERC-20 transfer.
    const nonStandard = await decodeAuthenticatedWatcherEvents({
      ...input,
      logs: [
        { ...baseLog, topics: [...transfer.topics, `0x${'00'.repeat(31)}07`], data: '0x', index: 2 },
        { ...baseLog, topics: transfer.topics.slice(0, 1), data: `0x${'00'.repeat(96)}`, index: 3 },
        { ...baseLog, topics: [transfer.topics[0]!, `0x${'ff'.repeat(32)}`, transfer.topics[2]!], data: transfer.data, index: 4 },
        { ...baseLog, topics: transfer.topics, data: '0x01', index: 5 },
      ],
    });
    expect(nonStandard.events).toEqual([]);
  });

  test('J-event observation diagnostics use structured logging only', () => {
    const source = readFileSync(join(process.cwd(), 'core/jurisdiction/adapter/events/event-observation.ts'), 'utf8');

    expect(source).toContain("createStructuredLogger('jadapter.event-observation')");
    expect(source).toContain("log.info('j_event.deliver_settled'");
    expect(source).not.toContain('console.');
  });

  test('jadapter ingress depends on the machine queue, not the runtime facade', () => {
    const files = [
      'events/history-ingress.ts',
      'events/manual-event-ingress.ts',
      'watcher/observe/watcher-cursor.ts',
      'watcher/observe/watcher-event-batch.ts',
    ];
    const source = files
      .map(file => readFileSync(join(process.cwd(), 'core/jurisdiction/adapter', file), 'utf8'))
      .join('\n');

    expect(source).toContain("from '../../../runtime/mempool/input-queue'");
    expect(source).toContain("from '../../../../runtime/mempool/input-queue'");
    expect(source).not.toMatch(/from ['"](?:\.\.\/)+runtime(?:\.ts)?['"]/);
  });

  test('RPC wallet snapshot reads fail fast on partial RPC errors', () => {
    expect(readRequiredRpcBatchBigInt(new Map([[1, { id: 1, result: '0x2a' }]]), 1, 'balance')).toBe(42n);
    expect(() => readRequiredRpcBatchBigInt(new Map(), 1, 'balance')).toThrow(/EXTERNAL_WALLET_SNAPSHOT_RPC_MISSING/);
    expect(() =>
      readRequiredRpcBatchBigInt(new Map([[1, { id: 1, error: { message: 'boom' } }]]), 1, 'balance'),
    ).toThrow(/EXTERNAL_WALLET_SNAPSHOT_RPC_ERROR/);
    expect(() => readRequiredRpcBatchBigInt(new Map([[1, { id: 1, result: null }]]), 1, 'balance')).toThrow(
      /EXTERNAL_WALLET_SNAPSHOT_RPC_INVALID_RESULT/,
    );
    expect(() => readRequiredRpcBatchBigInt(new Map([[1, { id: 1, result: 'not-a-number' }]]), 1, 'balance')).toThrow(
      /EXTERNAL_WALLET_SNAPSHOT_RPC_INVALID_BIGINT/,
    );
    expect(readOptionalRpcBatchBigInt(new Map([[1, { id: 1, result: '0x' }]]), 1, 'balance')).toMatchObject({
      ok: false,
      error: expect.stringContaining('EXTERNAL_WALLET_SNAPSHOT_RPC_INVALID_BIGINT'),
    });
  });

  test('external wallet watcher gates deltas by committed per-key baselines only', () => {
    const tokenA = `0x${'61'.repeat(20)}`;
    const tokenB = `0x${'62'.repeat(20)}`;
    const spenderA = `0x${'71'.repeat(20)}`;
    const spenderB = `0x${'72'.repeat(20)}`;
    const tracked = {
      entityId: `0x${'51'.repeat(32)}`,
      watchAfterBlock: 100,
      balanceAfterBlockByToken: new Map([[tokenA, 80]]),
      allowanceAfterBlockByKey: new Map([[`${tokenA}:${spenderA}`, 80]]),
    };

    expect(shouldEmitExternalWalletBalanceDelta(tracked, tokenA, 90)).toBe(false);
    expect(shouldEmitExternalWalletBalanceDelta(tracked, tokenA, 101)).toBe(true);
    expect(shouldEmitExternalWalletBalanceDelta(tracked, tokenA, 80)).toBe(false);
    expect(shouldEmitExternalWalletBalanceDelta(tracked, tokenB, 101)).toBe(false);
    expect(shouldEmitExternalWalletAllowanceDelta(tracked, tokenA, spenderA, 90)).toBe(false);
    expect(shouldEmitExternalWalletAllowanceDelta(tracked, tokenA, spenderA, 101)).toBe(true);
    expect(shouldEmitExternalWalletAllowanceDelta(tracked, tokenA, spenderA, 80)).toBe(false);
    expect(shouldEmitExternalWalletAllowanceDelta(tracked, tokenA, spenderB, 101)).toBe(false);
  });

  test('RPC proxy upstream timeout is transient for the watcher', () => {
    const error = new Error(
      'server response 502 Bad Gateway (responseBody={"error":"PROXY_UPSTREAM_TIMEOUT:5000"}, code=SERVER_ERROR)',
    ) as Error & { code?: string; info?: unknown };
    error.code = 'SERVER_ERROR';
    error.info = {
      requestUrl: 'https://localhost:20364/rpc',
      responseStatus: '502 Bad Gateway',
      responseBody: '{"error":"PROXY_UPSTREAM_TIMEOUT:5000","upstream":"http://localhost:20360/"}',
    };

    expect(isTransientRpcUnavailableError(error)).toBe(true);
    expect(
      isTransientRpcUnavailableError(
        Object.assign(new Error('server response 500 Internal Server Error (code=SERVER_ERROR)'), {
          code: 'SERVER_ERROR',
          info: {
            requestUrl: 'https://localhost:20364/rpc2',
            responseStatus: '500 Internal Server Error',
            responseBody: 'Internal Server Error',
          },
        }),
      ),
    ).toBe(true);
    expect(isTransientRpcUnavailableError(new Error('RPC_BATCH_HTTP_500'))).toBe(true);
    expect(isTransientRpcUnavailableError(new Error('RPC_BATCH_TIMEOUT:5000'))).toBe(true);
    expect(isTransientRpcUnavailableError(new SyntaxError('Unexpected end of JSON input'))).toBe(true);
    expect(isTransientRpcUnavailableError(new Error('J_HISTORY_HEADER_MISSING:height=34 error=none'))).toBe(true);
    expect(isTransientRpcUnavailableError(new Error('J_HISTORY_FINALIZED_REORG:34'))).toBe(false);
    expect(isTransientRpcUnavailableError(new Error('EXTERNAL_WALLET_BASELINE_MISSING'))).toBe(false);
    expect(isTransientRpcUnavailableError(new Error('execution reverted: INSUFFICIENT_RESERVE'))).toBe(false);
  });

  test('RPC missing-block responses retry while malformed authority evidence remains fatal', () => {
    // Exact Sepolia incident: the provider announced a tip before serving its header.
    for (const message of [
      'J_HISTORY_HEADER_MISSING:height=11904945 error=block not found with number 0xb5a7b1',
      'J_RECEIPT_BATCH_CALL_FAILED:1:eth_getBlockByNumber:block not found with number 0x1',
    ])
      expect(isTransientRpcUnavailableError(new Error(message))).toBe(true);
    for (const message of [
      'J_HISTORY_HEADER_MISSING:height=11904945 error=invalid params',
      'J_HISTORY_HEADER_MISSING:height=11904945 error=block not found with number 0xwrong',
      'J_HISTORY_HEADER_NUMBER_MISMATCH:expected=11904945:actual=11904944',
      'J_HISTORY_HEADER_PARENT_MISMATCH:height=11904945',
      'J_HISTORY_FINALIZED_REORG:11904945',
      'J_RECEIPT_BATCH_CALL_FAILED:1:eth_call:block not found with number 0x1',
      'block not found with number 0xb5a7b1',
    ])
      expect(isTransientRpcUnavailableError(new Error(message))).toBe(false);
  });

  test('RPC watcher bounds historical catch-up without skipping the safe tip', () => {
    expect(resolveWatcherPollToBlock(1, 10_000, 256)).toBe(256);
    expect(resolveWatcherPollToBlock(1, 190_000)).toBe(8191);
    expect(resolveWatcherPollToBlock(257, 190_000)).toBe(8447);
    expect(resolveWatcherPollToBlock(189_900, 190_000)).toBe(190_000);
    expect(resolveWatcherPollToBlock(257, 10_000, 256)).toBe(512);
    expect(resolveWatcherPollToBlock(9_900, 10_000, 256)).toBe(10_000);
    expect(resolveWatcherPollToBlock(10_000, 10_000, 256)).toBe(10_000);
    expect(() => resolveWatcherPollToBlock(0, 10_000, 256)).toThrow(/J_WATCHER_FROM_BLOCK_INVALID/);
    expect(() => resolveWatcherPollToBlock(2, 1, 256)).toThrow(/J_WATCHER_SAFE_TO_BLOCK_INVALID/);
    expect(() => resolveWatcherPollToBlock(1, 10_000, 0)).toThrow(/J_WATCHER_BLOCK_RANGE_INVALID/);
  });

  test('RPC watcher treats mempool backpressure as a smaller window, never a process exit', () => {
    // A catch-up window can carry more runtime txs than the mempool holds; the
    // untyped capacity error exited the process and the restart re-read the
    // same window.
    const env = createEmptyEnv('jadapter-mempool-backpressure');
    const runtimeTxs = Array.from({ length: 10_001 }, () => ({ type: 'noop' }) as unknown as RuntimeTx);
    let capacity: unknown;
    try {
      enqueueRuntimeInput(env, { runtimeTxs, entityInputs: [] });
    } catch (error) {
      capacity = error;
    }
    expect(isRuntimeMempoolCapacityError(capacity)).toBe(true);
    expect(isRuntimeMempoolCapacityError(new Error('J_WATCHER_POLL', { cause: capacity }))).toBe(true);
    expect(nextWatcherPollWindow(256, false)).toBe(128);
    expect(nextWatcherPollWindow(1, false)).toBe(1);
    expect(nextWatcherPollWindow(128, true)).toBe(256);
    expect(nextWatcherPollWindow(256, true)).toBe(512);
    expect(nextWatcherPollWindow(512, true)).toBe(1024);
    expect(nextWatcherPollWindow(4096, true)).toBe(8191);
    expect(watcherPollWindowLimit('rpc')).toBe(8191);
    expect(watcherPollWindowLimit('tron')).toBe(255);
    expect(nextWatcherPollWindow(128, true, watcherPollWindowLimit('tron'))).toBe(255);
    expect(resolveWatcherPollToBlock(2, 1000, watcherPollWindowLimit('tron'))).toBe(256);
  });

  test('j-event ingress rejects during persistence quiesce before cursor or dedup mutation', () => {
    const env = createEmptyEnv('jadapter-quiesce-ingress');
    const source = makeJReplica('quiesce-source', 0n, `0x${'41'.repeat(20)}`, 31_337, `0x${'42'.repeat(20)}`);
    env.state.jReplicas.set(source.name, source);
    env.infrastructure = { persistenceQuiescing: true } as RuntimeReplica['infrastructure'];
    const entityId = `0x${'44'.repeat(32)}`;
    const owner = `0x${'55'.repeat(20)}`;
    const txCounter = { value: 0 } as { value: number; _seenLogs?: unknown };

    expect(() =>
      enqueueJHistoryRange(
        env,
        [],
        7,
        `0x${'66'.repeat(32)}`,
        source.depositoryAddress,
        [{ jHeight: 7, jBlockHash: `0x${'66'.repeat(32)}` }],
        source.chainId,
      ),
    ).toThrow(/J_EVENT_INGRESS_QUIESCING:history-range/);

    expect(() =>
      processEventBatch(
        [
          {
            name: 'ExternalWalletSnapshot',
            args: {
              entityId,
              owner,
              nativeBalance: '1',
              tokenBalances: [],
              allowances: [],
            },
            blockNumber: 7,
            blockHash: `0x${'66'.repeat(32)}`,
            transactionHash: `0x${'77'.repeat(32)}`,
          },
        ],
        env,
        7,
        `0x${'66'.repeat(32)}`,
        txCounter,
        'test-quiesce',
      ),
    ).toThrow(/J_EVENT_INGRESS_QUIESCING:test-quiesce/);

    expect(txCounter._seenLogs).toBeUndefined();
    expect(env.runtimeMempool?.entityInputs ?? []).toHaveLength(0);
    expect(env.infrastructure?.externalWalletWatchOwners).toBeUndefined();

    expect(() =>
      applyJEventsToEnv(
        env,
        [
          {
            name: 'ExternalWalletSnapshot',
            args: {
              entityId,
              owner,
              nativeBalance: '1',
              tokenBalances: [],
              allowances: [],
            },
            blockNumber: 8,
            blockHash: `0x${'68'.repeat(32)}`,
            transactionHash: 'external-wallet-snapshot:8',
          },
        ],
        'manual-snapshot',
        source,
      ),
    ).toThrow(/J_EVENT_INGRESS_QUIESCING:manual-snapshot/);

    expect(env.runtimeMempool?.entityInputs ?? []).toHaveLength(0);
    expect(env.infrastructure?.externalWalletWatchOwners).toBeUndefined();
  });

  test('external wallet snapshot normalization rejects missing financial fields', () => {
    const entityId = `0x${'44'.repeat(32)}`;
    const owner = `0x${'55'.repeat(20)}`;
    const tokenAddress = `0x${'61'.repeat(20)}`;
    const spender = `0x${'71'.repeat(20)}`;

    expect(() =>
      rawEventToJEvents(
        {
          name: 'ExternalWalletSnapshot',
          args: {
            entityId,
            owner,
            tokenBalances: [{ tokenAddress }],
          },
        } as any,
        entityId,
      ),
    ).toThrow(/EXTERNAL_WALLET_SNAPSHOT_BALANCE_MISSING/);

    expect(() =>
      rawEventToJEvents(
        {
          name: 'ExternalWalletSnapshot',
          args: {
            entityId,
            owner,
            allowances: [{ tokenAddress, spender }],
          },
        } as any,
        entityId,
      ),
    ).toThrow(/EXTERNAL_WALLET_SNAPSHOT_ALLOWANCE_MISSING/);
  });

  test('uses matching jReplica blockNumber as watcher cursor source', () => {
    const env = makeCursorEnv(
      'jadapter-cursor-match',
      [makeJReplica('Arrakis', 17n, '0xaaa'), makeJReplica('Wakanda', 44n, '0xbbb')],
      'Arrakis',
    );

    expect(getWatcherStartBlock(env, '0xaaa')).toBe(18);
  });

  test('falls back to active jurisdiction block when no depository address is provided', () => {
    const env = makeCursorEnv(
      'jadapter-cursor-active',
      [makeJReplica('Arrakis', 22n, '0xaaa'), makeJReplica('Wakanda', 19n, '0xbbb')],
      'Wakanda',
    );

    expect(getWatcherStartBlock(env)).toBe(20);
  });

  test('falls back to genesis when no jurisdiction replica is present', () => {
    const env = makeCursorEnv('jadapter-cursor-empty', []);

    expect(getWatcherStartBlock(env)).toBe(1);
  });

  test('watcher cursor advances only when its authenticated RuntimeTx is applied', async () => {
    const env = makeCursorEnv('jadapter-cursor-update', [makeJReplica('Arrakis', 100n, '0xaaa')], 'Arrakis');

    expect(getWatcherStartBlock(env, '0xaaa')).toBe(101);
    updateWatcherJurisdictionCursor(env, 120, '0xaaa');
    expect(getWatcherStartBlock(env, '0xaaa')).toBe(101);
    const cursorTx = env.runtimeMempool?.runtimeTxs.find(tx => tx.type === 'advanceJWatcherCursor');
    if (!cursorTx) throw new Error('J_WATCHER_CURSOR_RUNTIME_TX_MISSING');
    await applyRuntimeTx(env, cursorTx);
    expect(getWatcherStartBlock(env, '0xaaa')).toBe(121);
    updateWatcherJurisdictionCursor(env, 30, '0xaaa');
    expect(getWatcherStartBlock(env, '0xaaa')).toBe(121);
  });

  test('watcher cursor RuntimeTx is exact-stack scoped and rejects external ingress', async () => {
    const sharedDepository = `0x${'ab'.repeat(20)}`;
    const arrakis = makeJReplica('Arrakis', 100n, sharedDepository, 31337);
    const wakanda = makeJReplica('Wakanda', 200n, sharedDepository, 31338);
    const env = makeCursorEnv('jadapter-cursor-runtime-tx-scope', [arrakis, wakanda], 'Arrakis');

    updateWatcherJurisdictionCursor(env, 120, sharedDepository, 31337);
    const cursorTx = env.runtimeMempool?.runtimeTxs.find(tx => tx.type === 'advanceJWatcherCursor');
    if (!cursorTx) throw new Error('J_WATCHER_CURSOR_RUNTIME_TX_MISSING');
    await applyRuntimeTx(env, cursorTx);

    expect(arrakis.blockNumber).toBe(120n);
    expect(wakanda.blockNumber).toBe(200n);
    await expect(
      applyRuntimeTx(env, {
        type: 'advanceJWatcherCursor',
        data: { depositoryAddress: sharedDepository, chainId: 31337, blockNumber: 121 },
      }),
    ).rejects.toThrow(/J_AUTHORITY_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED:advanceJWatcherCursor/);
  });

  test('watcher start block is capped by committed signer j-blocks when present', () => {
    const env = makeCursorEnv('jadapter-cursor-signer-jblock', [makeJReplica('Arrakis', 120n, '0xaaa')], 'Arrakis');
    const entityId = `0x${'64'.repeat(32)}`;
    const left = makeReplica(entityId, '1', true);
    const right = makeReplica(entityId, '2', false);
    left.state.lastFinalizedJHeight = 40;
    right.state.lastFinalizedJHeight = 45;
    env.state.eReplicas.set(`${entityId}:1`, left);
    env.state.eReplicas.set(`${entityId}:2`, right);

    expect(getMinimumCommittedSignerJHeight(env)).toBe(40);
    expect(getWatcherStartBlock(env, '0xaaa')).toBe(41);

    updateWatcherJurisdictionCursor(env, 30, '0xaaa');
    expect(getWatcherStartBlock(env, '0xaaa')).toBe(41);

    updateWatcherJurisdictionCursor(env, 200, '0xaaa');
    expect(getWatcherStartBlock(env, '0xaaa')).toBe(41);
  });

  test('durably rewinds only the restored pre-anchor replica whose registration base changed', async () => {
    const jurisdiction = {
      ...makeJurisdiction('Pre-anchor rewind', 31_337, `0x${'a1'.repeat(20)}`),
      entityRegistryDeploymentBlock: 11,
      registrationBlock: 12,
    };
    const watcher = makeJReplica(
      jurisdiction.name,
      10n,
      jurisdiction.depositoryAddress!,
      jurisdiction.chainId,
      jurisdiction.entityRegistryAddress,
    );
    const env = makeCursorEnv('jadapter-pre-anchor-rewind', [watcher], jurisdiction.name);
    const entityId = `0x${'65'.repeat(32)}`;
    const replica = makeReplica(entityId, '1', true);
    replica.state.config.jurisdiction = jurisdiction;
    replica.state.lastFinalizedJHeight = 10;
    const jurisdictionRef = `stack:${jurisdiction.chainId}:${jurisdiction.depositoryAddress}`;
    replica.jHistory = {
      jurisdictionRef,
      scannedThroughHeight: 10,
      contiguousThroughHeight: 10,
      tipBlockHash: `0x${'10'.repeat(32)}`,
      eventBlocks: new Map(),
      blockHashes: new Map([[10, `0x${'10'.repeat(32)}`]]),
    };
    const replicaKey = `${entityId}:1`;
    env.state.eReplicas.set(replicaKey, replica);
    const healthyEntityId = `0x${'66'.repeat(32)}`;
    const healthy = makeReplica(healthyEntityId, '2', true);
    healthy.state.config.jurisdiction = jurisdiction;
    healthy.state.lastFinalizedJHeight = 10;
    healthy.jHistory = {
      jurisdictionRef,
      scannedThroughHeight: 10,
      contiguousThroughHeight: 10,
      tipBlockHash: `0x${'20'.repeat(32)}`,
      eventBlocks: new Map(),
      blockHashes: new Map([[10, `0x${'20'.repeat(32)}`]]),
    };
    const healthyReplicaKey = `${healthyEntityId}:2`;
    env.state.eReplicas.set(healthyReplicaKey, healthy);

    expect(
      enqueueJHistoryRewindForReplicaKeys(
        env,
        10,
        `0x${'20'.repeat(32)}`,
        [replicaKey],
        jurisdiction.depositoryAddress,
        jurisdiction.chainId,
      ),
    ).toEqual([replicaKey]);
    expect(env.runtimeMempool?.runtimeTxs).toHaveLength(1);
    expect(env.runtimeMempool?.runtimeTxs[0]?.type).toBe('rewindJHistory');
    await applyRuntimeTx(env, env.runtimeMempool!.runtimeTxs[0]!);
    expect(replica.jHistory).toBeUndefined();
    expect(healthy.jHistory?.tipBlockHash).toBe(`0x${'20'.repeat(32)}`);
    expect(Array.from(env.overlay?.values() ?? [])).toContainEqual({ family: 'entity', entityId });
  });

  test('watcher start block ignores signer j-blocks from unrelated jurisdictions', () => {
    const arrakis = makeJurisdiction('Arrakis', 31337, `0x${'aa'.repeat(20)}`);
    const wakanda = makeJurisdiction('Wakanda', 31338, `0x${'bb'.repeat(20)}`);
    const env = makeCursorEnv(
      'jadapter-cursor-jurisdiction-scope',
      [
        makeJReplica(arrakis.name, 120n, arrakis.depositoryAddress, arrakis.chainId, arrakis.entityRegistryAddress),
        makeJReplica(wakanda.name, 80n, wakanda.depositoryAddress, wakanda.chainId, wakanda.entityRegistryAddress),
      ],
      arrakis.name,
    );
    const arrakisEntity = `0x${'66'.repeat(32)}`;
    const wakandaEntity = `0x${'67'.repeat(32)}`;
    const arrakisLeft = makeReplica(arrakisEntity, '1', true);
    const arrakisRight = makeReplica(arrakisEntity, '2', false);
    const wakandaLeft = makeReplica(wakandaEntity, '1', true);
    const wakandaRight = makeReplica(wakandaEntity, '2', false);
    arrakisLeft.state.config.jurisdiction = arrakis;
    arrakisRight.state.config.jurisdiction = arrakis;
    wakandaLeft.state.config.jurisdiction = wakanda;
    wakandaRight.state.config.jurisdiction = wakanda;
    arrakisLeft.state.lastFinalizedJHeight = 100;
    arrakisRight.state.lastFinalizedJHeight = 110;
    wakandaLeft.state.lastFinalizedJHeight = 5;
    wakandaRight.state.lastFinalizedJHeight = 7;
    env.state.eReplicas.set(`${arrakisEntity}:1`, arrakisLeft);
    env.state.eReplicas.set(`${arrakisEntity}:2`, arrakisRight);
    env.state.eReplicas.set(`${wakandaEntity}:1`, wakandaLeft);
    env.state.eReplicas.set(`${wakandaEntity}:2`, wakandaRight);

    expect(getMinimumCommittedSignerJHeight(env)).toBe(5);
    expect(getWatcherStartBlock(env, arrakis.depositoryAddress)).toBe(101);
    expect(getWatcherStartBlock(env, wakanda.depositoryAddress)).toBe(6);
  });

  test('late replica catch-up starts after its contiguous authenticated prefix, not a sparse tip', () => {
    const jurisdiction = makeJurisdiction('Late replica', 31337, `0x${'ad'.repeat(20)}`);
    const watcher = makeJReplica(
      jurisdiction.name,
      436n,
      jurisdiction.depositoryAddress!,
      jurisdiction.chainId,
      jurisdiction.entityRegistryAddress,
    );
    const env = makeCursorEnv('jadapter-late-replica-contiguous-prefix', [watcher], jurisdiction.name);
    const replica = makeReplica(`0x${'70'.repeat(32)}`, '1', true);
    replica.state.config.jurisdiction = jurisdiction;
    replica.state.lastFinalizedJHeight = 44;
    const jurisdictionRef = `stack:${jurisdiction.chainId}:${jurisdiction.depositoryAddress}`;
    const headerHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    replica.state.jHistoryFinality = {
      jurisdictionRef,
      finalizedThroughHeight: 44,
      tipBlockHash: headerHash(44),
      eventHistoryRoot: `0x${'00'.repeat(32)}`,
    };
    replica.jHistory = {
      jurisdictionRef,
      scannedThroughHeight: 436,
      contiguousThroughHeight: 44,
      tipBlockHash: headerHash(436),
      eventBlocks: new Map(),
      blockHashes: new Map([
        [44, headerHash(44)],
        ...Array.from({ length: 6 }, (_, index) => {
          const height = 431 + index;
          return [height, headerHash(height)] as const;
        }),
      ]),
    };
    env.state.eReplicas.set(`${replica.entityId}:1`, replica);

    expect(getMinimumScannedSignerJHeight(env, watcher)).toBe(44);

    replica.jHistory = recordValidatorJHistory(
      replica.jHistory,
      {
        jurisdictionRef,
        scannedThroughHeight: 108,
        tipBlockHash: headerHash(108),
        headers: Array.from({ length: 64 }, (_, index) => ({
          jHeight: 45 + index,
          jBlockHash: headerHash(45 + index),
        })),
        blocks: [],
      },
      replica.state,
    );
    expect(getMinimumScannedSignerJHeight(env, watcher)).toBe(108);
  });

  test('watcher identity includes chainId when deterministic deployments share an address', () => {
    const sharedDepository = `0x${'aa'.repeat(20)}`;
    const arrakis = makeJurisdiction('Arrakis', 31337, sharedDepository);
    const wakanda = makeJurisdiction('Wakanda', 31338, sharedDepository);
    const arrakisJ = makeJReplica(arrakis.name, 120n, sharedDepository, arrakis.chainId, arrakis.entityRegistryAddress);
    const wakandaJ = makeJReplica(wakanda.name, 80n, sharedDepository, wakanda.chainId, wakanda.entityRegistryAddress);
    const env = makeCursorEnv('jadapter-cursor-shared-address', [arrakisJ, wakandaJ], arrakis.name);
    const arrakisEntity = makeReplica(`0x${'68'.repeat(32)}`, '1', true);
    const wakandaEntity = makeReplica(`0x${'69'.repeat(32)}`, '2', true);
    arrakisEntity.state.config.jurisdiction = arrakis;
    wakandaEntity.state.config.jurisdiction = wakanda;
    arrakisEntity.state.lastFinalizedJHeight = 100;
    wakandaEntity.state.lastFinalizedJHeight = 5;
    env.state.eReplicas.set(`${arrakisEntity.entityId}:1`, arrakisEntity);
    env.state.eReplicas.set(`${wakandaEntity.entityId}:2`, wakandaEntity);

    expect(isEntityReplicaRelevantToWatcher(env, arrakisEntity, arrakisJ)).toBe(true);
    expect(isEntityReplicaRelevantToWatcher(env, arrakisEntity, wakandaJ)).toBe(false);
    expect(isEntityReplicaRelevantToWatcher(env, wakandaEntity, arrakisJ)).toBe(false);
    expect(isEntityReplicaRelevantToWatcher(env, wakandaEntity, wakandaJ)).toBe(true);
    expect(getWatcherStartBlock(env, sharedDepository, 31337)).toBe(101);
    expect(getWatcherStartBlock(env, sharedDepository, 31338)).toBe(6);
    expect(() => getWatcherStartBlock(env, sharedDepository)).toThrow(/J_WATCHER_JURISDICTION_AMBIGUOUS/);
    expect(() => getWatcherStartBlock(env, sharedDepository, 31339)).toThrow(
      /J_WATCHER_JURISDICTION_NOT_FOUND:start-block/,
    );
    expect(() =>
      enqueueJHistoryRange(
        env,
        [],
        121,
        `0x${'12'.repeat(32)}`,
        sharedDepository,
        [{ jHeight: 121, jBlockHash: `0x${'12'.repeat(32)}` }],
        31339,
      ),
    ).toThrow(/J_WATCHER_JURISDICTION_NOT_FOUND:history-range/);
    expect(arrakisEntity.jHistory).toBeUndefined();
    expect(wakandaEntity.jHistory).toBeUndefined();
  });

  test('watcher excludes a retired local board replica after handover', () => {
    const seed = 'jadapter-retired-board-replica';
    const env = createEmptyEnv(seed);
    const entityId = `0x${'6a'.repeat(32)}`;
    const retiredSignerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const currentSignerId = deriveSignerAddressSync(seed, '2').toLowerCase();
    const jurisdiction = makeJurisdiction('Board handover', 31337, `0x${'6b'.repeat(20)}`);
    const watcher = makeJReplica(
      jurisdiction.name,
      100n,
      jurisdiction.depositoryAddress!,
      jurisdiction.chainId,
      jurisdiction.entityRegistryAddress,
    );
    env.state.jReplicas = new Map([[watcher.name, watcher]]);

    const current = makeReplica(entityId, currentSignerId, true);
    current.state.config.jurisdiction = jurisdiction;
    const retired = makeReplica(entityId, retiredSignerId, false);
    retired.state.config = structuredClone(current.state.config);
    retired.state.config.jurisdiction = jurisdiction;
    env.state.eReplicas.set(`${entityId}:${retiredSignerId}`, retired);
    env.state.eReplicas.set(`${entityId}:${currentSignerId}`, current);

    expect(isEntityReplicaRelevantToWatcher(env, retired, watcher)).toBe(false);
    expect(isEntityReplicaRelevantToWatcher(env, current, watcher)).toBe(true);
    expect(getMinimumCommittedSignerJHeight(env, watcher)).toBe(current.state.lastFinalizedJHeight);
  });

  test('watcher rejects a replica whose exact chain identity is missing', () => {
    const sharedDepository = `0x${'ac'.repeat(20)}`;
    const incomplete = makeJReplica('Incomplete', 40n, sharedDepository);
    delete incomplete.chainId;
    const env = makeCursorEnv('jadapter-cursor-missing-chain', [incomplete], incomplete.name);

    expect(findWatcherJurisdictionReplica(env, sharedDepository, 31337)).toBeNull();
    expect(() => getWatcherStartBlock(env, sharedDepository, 31337)).toThrow(
      /J_WATCHER_JURISDICTION_NOT_FOUND:start-block/,
    );
    expect(() => updateWatcherJurisdictionCursor(env, 41, sharedDepository)).toThrow(
      'J_WATCHER_CHAIN_ID_MISSING:cursor-update',
    );
  });

  test('watcher cursor waits for relevant signer replicas to finalize their j-block', () => {
    const env = createEmptyEnv('jadapter-cursor-pending-jblock');
    const entityId = `0x${'65'.repeat(32)}`;
    const proposerSignerId = '1';
    const validatorSignerId = '2';
    const proposer = makeReplica(entityId, proposerSignerId, true);
    const validator = makeReplica(entityId, validatorSignerId, false);
    proposer.state.lastFinalizedJHeight = 8;
    validator.state.lastFinalizedJHeight = 8;
    env.state.eReplicas.set(`${entityId}:${proposerSignerId}`, proposer);
    env.state.eReplicas.set(`${entityId}:${validatorSignerId}`, validator);

    const rawEvents = [
      {
        name: 'ReserveUpdated',
        args: {
          entity: entityId,
          tokenId: 2,
          newBalance: 123n,
        },
        blockNumber: 10,
        blockHash: `0x${'66'.repeat(32)}`,
        transactionHash: `0x${'77'.repeat(32)}`,
        logIndex: 0,
      },
    ];
    const replicaKeys = collectRelevantJEventReplicaKeys(env, rawEvents);
    const pending = new Map<number, Set<string>>();

    expect(replicaKeys).toEqual([`${entityId}:${proposerSignerId}`, `${entityId}:${validatorSignerId}`]);
    rememberPendingWatcherJBlock(pending, 10, replicaKeys);
    expect(resolveCommittedWatcherCursor(env, pending, 20, 8)).toBe(9);
    expect(pending.has(10)).toBe(true);

    proposer.state.lastFinalizedJHeight = 10;
    expect(resolveCommittedWatcherCursor(env, pending, 20, 9)).toBe(9);
    expect(pending.has(10)).toBe(true);

    validator.state.lastFinalizedJHeight = 10;
    expect(resolveCommittedWatcherCursor(env, pending, 20, 9)).toBe(20);
    expect(pending.has(10)).toBe(false);
  });

  test('a registry reveal names nobody: only an Entity whose committed route has that slot reads it', () => {
    const env = createEmptyEnv('jadapter-hash-ladder-account-scope');
    const hub = `0x${'67'.repeat(32)}`;
    const user = `0x${'68'.repeat(32)}`;
    const targetUser = `0x${'69'.repeat(32)}`;
    const unrelated = `0x${'6a'.repeat(32)}`;
    const sourceJ = makeJurisdiction('Source', 1, `0x${'76'.repeat(20)}`);
    const targetJ = makeJurisdiction('Target', 2, `0x${'77'.repeat(20)}`);
    const stack = (jurisdiction: typeof sourceJ) => `stack:${jurisdiction.chainId}:${jurisdiction.depositoryAddress}`;
    const ladder = { fullHash: `0x${'73'.repeat(32)}`, partialRoot: `0x${'74'.repeat(32)}` };
    const ladderHash = keccak256(solidityPacked(['bytes32', 'bytes32'], [ladder.fullHash, ladder.partialRoot]));
    const route = {
      source: { jurisdiction: stack(sourceJ), entityId: user, counterpartyEntityId: hub },
      target: { jurisdiction: stack(targetJ), entityId: hub, counterpartyEntityId: targetUser },
      sourcePull: { ...ladder, deadline: 4_600 },
      targetPull: { ...ladder, deadline: 8_200 },
    } as never;
    for (const [entityId, signerId, jurisdiction, routes] of [
      [hub, '1', sourceJ, [route]],
      [user, '2', sourceJ, [route]],
      [targetUser, '3', targetJ, [route]],
      [unrelated, '4', sourceJ, []],
    ] as const) {
      const replica = makeReplica(entityId, signerId, true);
      replica.state.config.jurisdiction = jurisdiction;
      replica.state.crossJurisdictionSwaps = new Map(routes.map((entry, index) => [`route-${index}`, entry]));
      env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
    }
    const readers = (deadline: bigint, hash = ladderHash) => collectRelevantJEventReplicaKeys(env, [
      {
        name: 'HashLadderRevealRegistered',
        args: { ladderHash: hash, deadline, fillRatio: 1 },
        blockNumber: 10,
        blockHash: `0x${'71'.repeat(32)}`,
        transactionHash: `0x${'72'.repeat(32)}`,
        logIndex: 0,
      },
    ]);

    // One ladder, two deadlines: each leg has its own slot on its own chain.
    expect(readers(4_600n)).toEqual([`${hub}:1`, `${user}:2`]);
    expect(readers(8_200n)).toEqual([`${targetUser}:3`]);
    // Anyone may write any slot, so a slot no route names wakes nobody up.
    for (const deadline of [0n, 4_601n, 2n ** 64n + 4_600n, 2n ** 256n - 1n]) expect(readers(deadline)).toEqual([]);
    expect(readers(4_600n, `0x${'75'.repeat(32)}`)).toEqual([]);
  });

  test('semantic watcher event holds finality when its validator already signed the current round', () => {
    const seed = 'jadapter-current-round-finality-hold';
    const env = createEmptyEnv(seed);
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const entityId = `0x${'75'.repeat(32)}`;
    const replicaKey = `${entityId}:${signerId}`;
    const jurisdiction = makeJurisdiction('Current round hold', 31337, `0x${'76'.repeat(20)}`);
    const jurisdictionRef = `stack:${jurisdiction.chainId}:${jurisdiction.depositoryAddress}`;
    const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    const replica = makeReplica(entityId, signerId, true);
    replica.state.config.jurisdiction = jurisdiction;
    replica.jHistory = recordValidatorJHistory(
      undefined,
      {
        jurisdictionRef,
        scannedThroughHeight: 1,
        tipBlockHash: blockHash(1),
        headers: [{ jHeight: 1, jBlockHash: blockHash(1) }],
        blocks: [],
      },
      replica.state,
    );
    env.state.eReplicas.set(replicaKey, replica);

    const signedHead = buildLocalJPrefixAttestation(env, replica);
    if (!signedHead) throw new Error('TEST_CURRENT_J_PREFIX_ATTESTATION_MISSING');
    replica.jPrefixRound = mergeJPrefixAttestations(env, replica.state, undefined, new Map([[signerId, signedHead]]));

    const jurisdictionEvents = [
      {
        type: 'ReserveUpdated' as const,
        data: { entity: entityId, tokenId: 1, newBalance: '42' },
        blockNumber: 2,
        blockHash: blockHash(2),
        transactionHash: `0x${'78'.repeat(32)}`,
        logIndex: 0,
      },
    ];
    const observedEvent = {
      type: 'observeJRange' as const,
      data: {
        entityId,
        signerId,
        jurisdictionRef,
        scannedThroughHeight: 2,
        tipBlockHash: blockHash(2),
        blocks: [
          {
            jurisdictionRef,
            jHeight: 2,
            jBlockHash: blockHash(2),
            eventsHash: canonicalJurisdictionEventsHash(jurisdictionEvents),
            events: jurisdictionEvents,
          },
        ],
      },
    };
    const range = enqueueJHistoryRange(
      env,
      [{ timestamp: 2, runtimeTxs: [observedEvent], entityInputs: [] }],
      2,
      blockHash(2),
      undefined,
      [{ jHeight: 2, jBlockHash: blockHash(2) }],
    );

    expect(range.scannedReplicaKeys).toEqual([replicaKey]);
    expect(range.finalityReplicaKeys).toEqual([replicaKey]);
    expect(env.runtimeMempool?.runtimeTxs).toEqual([observedEvent]);
    // A signer cannot replace its own current-round head. The independent
    // finality fence remains until the next round certifies this event block.
    expect(env.runtimeMempool?.entityInputs).toEqual([]);
    const pending = new Map<number, Set<string>>();
    rememberPendingWatcherJBlock(pending, 2, range.finalityReplicaKeys);
    expect(resolveCommittedWatcherCursor(env, pending, 2, 0)).toBe(1);
    expect(pending.has(2)).toBe(true);

    replica.state.lastFinalizedJHeight = 2;
    expect(resolveCommittedWatcherCursor(env, pending, 2, 1)).toBe(2);
    expect(pending.has(2)).toBe(false);
  });

  test('authenticated empty watcher progress never creates a global Entity-finality fence', () => {
    const seed = 'jadapter-empty-page-no-global-finality';
    const env = createEmptyEnv(seed);
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const entityId = `0x${'79'.repeat(32)}`;
    const replicaKey = `${entityId}:${signerId}`;
    const jurisdiction = makeJurisdiction('Empty page', 31337, `0x${'7a'.repeat(20)}`);
    const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    const replica = makeReplica(entityId, signerId, true);
    replica.state.config.jurisdiction = jurisdiction;
    env.state.eReplicas.set(replicaKey, replica);

    const range = enqueueJHistoryRange(
      env,
      [],
      100,
      blockHash(100),
      undefined,
      Array.from({ length: 100 }, (_, index) => ({
        jHeight: index + 1,
        jBlockHash: blockHash(index + 1),
      })),
    );

    expect(range.scannedReplicaKeys).toEqual([replicaKey]);
    expect(range.finalityReplicaKeys).toEqual([]);
    expect(env.runtimeMempool?.entityInputs ?? []).toEqual([]);
    const pending = new Map<number, Set<string>>();
    rememberPendingWatcherJBlock(pending, 100, range.finalityReplicaKeys);
    expect(resolveCommittedWatcherCursor(env, pending, 100, 0)).toBe(100);
  });

  test('idle Entity carries empty scan progress and checkpoints it once per interval, not every poll', () => {
    const env = createEmptyEnv('idle-scan-checkpoint-interval');
    const entityId = `0x${'7b'.repeat(32)}`;
    const signerId = deriveSignerAddressSync('idle-scan-checkpoint-interval', '1').toLowerCase();
    const replica = makeReplica(entityId, signerId, true);
    replica.state.config.jurisdiction = makeJurisdiction('Idle interval', 31337, `0x${'7c'.repeat(20)}`);
    env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
    const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    replica.jHistory = {
      jurisdictionRef: getJEventJurisdictionRef(replica.state.config.jurisdiction),
      scannedThroughHeight: 100,
      contiguousThroughHeight: 100,
      tipBlockHash: blockHash(100),
      eventBlocks: new Map(),
      blockHashes: new Map(Array.from({ length: 100 }, (_, i) => [i + 1, blockHash(i + 1)])),
    };
    for (const height of [101, 150, 199]) {
      const result = enqueueJHistoryRange(
        env,
        [],
        height,
        blockHash(height),
        undefined,
        Array.from({ length: height - 100 }, (_, i) => ({ jHeight: i + 101, jBlockHash: blockHash(i + 101) })),
      );
      expect(result.scannedReplicaKeys).toEqual([]);
      expect(env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
      expect(env.runtimeMempool?.entityInputs ?? []).toEqual([]);
      expect(env.infrastructure?.wakeRequested).not.toBe(true);
      // Only the newest page is carried; it covers every older one.
      const carried = [...(env.infrastructure?.carriedJScanTips?.values() ?? [])];
      expect(carried.map(tx => tx.data.scannedThroughHeight)).toEqual([height]);
    }
    const due = enqueueJHistoryRange(
      env,
      [],
      200,
      blockHash(200),
      undefined,
      Array.from({ length: 100 }, (_, i) => ({ jHeight: i + 101, jBlockHash: blockHash(i + 101) })),
    );
    expect(due.scannedReplicaKeys).toEqual([`${entityId}:${signerId}`]);
    expect(due.finalityReplicaKeys).toEqual([]);
    expect(env.runtimeMempool?.runtimeTxs.map(tx => tx.type)).toEqual(['observeJRange']);
    expect(env.infrastructure?.carriedJScanTips?.size ?? 0).toBe(0);

    // A sparse receipt ahead of the authenticated prefix must not suppress
    // catch-up pages. Only contiguous recorded progress resets the interval.
    replica.jHistory = {
      ...replica.jHistory,
      scannedThroughHeight: 1_000,
      contiguousThroughHeight: 0,
      tipBlockHash: blockHash(1_000),
      blockHashes: new Map([[1_000, blockHash(1_000)]]),
    };
    const catchup = enqueueJHistoryRange(
      env,
      [],
      256,
      blockHash(256),
      undefined,
      Array.from({ length: 256 }, (_, i) => ({ jHeight: i + 1, jBlockHash: blockHash(i + 1) })),
    );
    expect(catchup.scannedReplicaKeys).toEqual([`${entityId}:${signerId}`]);
  });

  describe('idempotent authenticated scan admission', () => {
    const hash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    const setup = async () => {
      const env = createEmptyEnv('committed-scan-retry');
      const id = `0x${'7b'.repeat(32)}`;
      const signer = deriveSignerAddressSync('committed-scan-retry', '1').toLowerCase();
      const replica = makeReplica(id, signer, true);
      replica.state.config.jurisdiction = makeJurisdiction('Scan retry', 31338, `0x${'7c'.repeat(20)}`);
      const key = `${id}:${signer}`;
      env.state.eReplicas.set(key, replica);
      const commit = async () => {
        const input: RuntimeInput = {
          runtimeTxs: [...env.runtimeMempool!.runtimeTxs],
          entityInputs: [{ entityId: id, signerId: signer, entityTxs: [] }],
        };
        attachCarriedJScanTips(env, input);
        for (const tx of input.runtimeTxs) await applyRuntimeTx(env, tx);
        env.runtimeMempool!.runtimeTxs = [];
      };
      enqueueJHistoryRange(
        env,
        [],
        10,
        hash(10),
        undefined,
        [1, 10].map(jHeight => ({ jHeight, jBlockHash: hash(jHeight) })),
      );
      await commit();
      return { env, key, commit };
    };

    test('committed header retry never enqueues another Runtime frame', async () => {
      const { env, key } = await setup();
      const history = env.state.eReplicas.get(key)!.jHistory;
      const result = enqueueJHistoryRange(env, [], 10, hash(10), undefined, [{ jHeight: 10, jBlockHash: hash(10) }]);
      expect(result).toEqual({ scannedReplicaKeys: [], finalityReplicaKeys: [] });
      expect(env.runtimeMempool!.runtimeTxs).toEqual([]);
      expect(env.runtimeMempool!.entityInputs).toEqual([]);
      expect(env.state.eReplicas.get(key)!.jHistory).toBe(history);
    });

    test('older implicit tip and gap headers remain new evidence until committed', async () => {
      const { env, key, commit } = await setup();
      expect(enqueueJHistoryRange(env, [], 5, hash(5)).scannedReplicaKeys).toEqual([]);
      expect(env.infrastructure?.carriedJScanTips?.has(key)).toBe(true);
      await commit();
      const history = env.state.eReplicas.get(key)!.jHistory!;
      expect(history.scannedThroughHeight).toBe(10);
      expect(history.contiguousThroughHeight).toBe(1);
      expect(history.blockHashes.get(5)).toBe(hash(5));
      expect(enqueueJHistoryRange(env, [], 5, hash(5)).scannedReplicaKeys).toEqual([]);
      expect(env.runtimeMempool!.runtimeTxs).toEqual([]);
      expect(
        enqueueJHistoryRange(env, [], 5, hash(5), undefined, [{ jHeight: 3, jBlockHash: hash(3) }]).scannedReplicaKeys,
      ).toEqual([]);
      expect(env.infrastructure?.carriedJScanTips?.has(key)).toBe(true);
      await commit();
      expect(env.state.eReplicas.get(key)!.jHistory!.blockHashes.get(3)).toBe(hash(3));
    });

    test('known scan retries still reject conflicting and malformed headers', async () => {
      const { env } = await setup();
      expect(() =>
        enqueueJHistoryRange(env, [], 10, hash(10), undefined, [{ jHeight: 10, jBlockHash: hash(11) }]),
      ).toThrow('J_HISTORY_LOCAL_REORG_AT_BLOCK:10');
      expect(() =>
        enqueueJHistoryRange(env, [], 10, hash(10), undefined, [{ jHeight: Number.NaN, jBlockHash: hash(10) }]),
      ).toThrow('J_HISTORY_LOCAL_HEADER_HEIGHT_INVALID');
      expect(env.runtimeMempool!.runtimeTxs).toEqual([]);
    });
  });

  test('authenticated empty watcher progress below liveness is carried, not Runtime work', () => {
    const seed = 'jadapter-empty-page-no-runtime-frame';
    const env = createEmptyEnv(seed);
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const entityId = `0x${'7b'.repeat(32)}`;
    const jurisdiction = makeJurisdiction('Empty page deferred', 31337, `0x${'7c'.repeat(20)}`);
    const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    const replica = makeReplica(entityId, signerId, true);
    replica.state.config.jurisdiction = jurisdiction;
    env.state.eReplicas.set(`${entityId}:${signerId}`, replica);

    const range = enqueueJHistoryRange(
      env,
      [],
      99,
      blockHash(99),
      undefined,
      Array.from({ length: 99 }, (_, index) => ({
        jHeight: index + 1,
        jBlockHash: blockHash(index + 1),
      })),
    );

    expect(range).toEqual({ scannedReplicaKeys: [], finalityReplicaKeys: [] });
    expect(env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
    expect(env.runtimeMempool?.entityInputs ?? []).toEqual([]);
    expect(env.infrastructure?.wakeRequested).not.toBe(true);
    expect([...(env.infrastructure?.carriedJScanTips?.keys() ?? [])]).toEqual([`${entityId}:${signerId}`]);
  });

  // Counterexample for 924bd1c97: an idle wallet must not commit one frame per
  // poll, yet a payment after 90 idle blocks must not price its 50-block lock
  // from a scan 90 blocks old. The carried page rides the payment's frame first.
  test('carried scan page rides only a frame addressing its replica, never wakes or joins a barrier, and dies on rewind', async () => {
    const seed = 'jadapter-carried-scan-piggyback';
    const env = createEmptyEnv(seed);
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const entityId = `0x${'7d'.repeat(32)}`;
    const replicaKey = `${entityId}:${signerId}`;
    const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    const replica = makeReplica(entityId, signerId, true);
    replica.state.config.jurisdiction = makeJurisdiction('Carried page', 31337, `0x${'7e'.repeat(20)}`);
    env.state.eReplicas.set(replicaKey, replica);
    const carryThrough = (height: number): void => {
      enqueueJHistoryRange(
        env,
        [],
        height,
        blockHash(height),
        undefined,
        Array.from({ length: height }, (_, i) => ({ jHeight: i + 1, jBlockHash: blockHash(i + 1) })),
      );
    };
    carryThrough(90);

    const empty: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    attachCarriedJScanTips(env, empty);
    expect(empty.runtimeTxs).toEqual([]);
    const barrier: RuntimeInput = { runtimeTxs: [createCheckpointBarrierRuntimeTx()], entityInputs: [] };
    attachCarriedJScanTips(env, barrier);
    expect(barrier.runtimeTxs.map(tx => tx.type)).toEqual(['checkpointBarrier']);

    // A sibling's frame does not advance this replica's local scan.
    const sibling: RuntimeInput = {
      runtimeTxs: [],
      entityInputs: [{ entityId: `0x${'7f'.repeat(32)}`, signerId, entityTxs: [] }],
    };
    attachCarriedJScanTips(env, sibling);
    expect(sibling.runtimeTxs).toEqual([]);

    const work: RuntimeInput = {
      runtimeTxs: [],
      entityInputs: [{ entityId: entityId.toUpperCase().replace('0X', '0x'), signerId, entityTxs: [] }],
    };
    attachCarriedJScanTips(env, work);
    expect(work.runtimeTxs.map(tx => tx.type)).toEqual(['observeJRange']);
    expect(env.infrastructure?.carriedJScanTips?.size).toBe(0);
    // The attached object keeps its local J authority mark.
    for (const tx of work.runtimeTxs) await applyRuntimeTx(env, tx);
    expect(env.state.eReplicas.get(replicaKey)?.jHistory?.contiguousThroughHeight).toBe(90);

    carryThrough(95);
    expect(env.infrastructure?.carriedJScanTips?.size).toBe(1);
    enqueueJHistoryRewindForReplicaKeys(env, 95, blockHash(95), [replicaKey]);
    expect(env.infrastructure?.carriedJScanTips?.size).toBe(0);
  });

  test('pressure-sized carried pages advance the watcher and join one contiguous durable observation', async () => {
    const seed = 'jadapter-carried-pressure-pages';
    const env = createEmptyEnv(seed);
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const entityId = `0x${'7a'.repeat(32)}`;
    const replicaKey = `${entityId}:${signerId}`;
    const replica = makeReplica(entityId, signerId, true);
    replica.state.config.jurisdiction = makeJurisdiction('Pressure pages', 31337, `0x${'7e'.repeat(20)}`);
    env.state.eReplicas.set(replicaKey, replica);
    const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    const readPage = (from: number, through: number) =>
      enqueueJHistoryRange(
        env,
        [],
        through,
        blockHash(through),
        undefined,
        Array.from({ length: through - from + 1 }, (_, i) => ({
          jHeight: from + i,
          jBlockHash: blockHash(from + i),
        })),
      );
    expect(readPage(1, 64).scannedReplicaKeys).toEqual([]);
    expect(replica.jHistory).toBeUndefined();
    expect(env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
    expect(getMinimumScannedSignerJHeight(env)).toBe(64);
    expect(readPage(65, 128).scannedReplicaKeys).toEqual([replicaKey]);
    const txs = env.runtimeMempool?.runtimeTxs ?? [];
    expect(txs.map(tx => tx.type)).toEqual(['observeJRange']);
    for (const tx of txs) await applyRuntimeTx(env, tx);
    expect(env.state.eReplicas.get(replicaKey)?.jHistory?.contiguousThroughHeight).toBe(128);
    expect(env.infrastructure?.carriedJScanTips?.size).toBe(0);
  });

  test('carried-only frontier is audited and discarded on reorg without fabricating durable history', () => {
    const seed = 'jadapter-carried-reorg';
    const env = createEmptyEnv(seed);
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const entityId = `0x${'79'.repeat(32)}`;
    const key = `${entityId}:${signerId}`;
    const replica = makeReplica(entityId, signerId, true);
    const jurisdiction = makeJurisdiction('Carried reorg', 31337, `0x${'7e'.repeat(20)}`);
    replica.state.config.jurisdiction = jurisdiction;
    const watcher = makeJReplica(
      jurisdiction.name,
      0n,
      jurisdiction.depositoryAddress!,
      jurisdiction.chainId,
      jurisdiction.entityRegistryAddress,
    );
    env.state.jReplicas.set(jurisdiction.name, watcher);
    env.state.eReplicas.set(key, replica);
    const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    const headers = Array.from({ length: 64 }, (_, i) => ({ jHeight: i + 1, jBlockHash: blockHash(i + 1) }));
    enqueueJHistoryRange(env, [], 64, blockHash(64), undefined, headers);
    enqueueJHistoryRange(env, [], 64, blockHash(64), undefined, headers);
    expect(env.infrastructure?.carriedJScanTips?.get(key)?.data.headers).toHaveLength(64);
    expect(replica.jHistory).toBeUndefined();
    const audit = collectWatcherCanonicalAudit(env, watcher, 64);
    expect(audit.auditHeights).toEqual([64]);
    expect(audit.localFrontiers.map(frontier => [frontier.replicaKey, frontier.height, frontier.hash])).toEqual([
      [key, 64, blockHash(64)],
    ]);
    const replacement = `0x${'fe'.repeat(32)}`;
    const rewinds = collectTargetedWatcherRewinds(audit, new Map([[64, replacement]]), 31337);
    expect(rewinds.size).toBe(1);
    for (const rewind of rewinds.values()) {
      expect(enqueueJHistoryRewindForReplicaKeys(env, rewind.height, rewind.canonicalHash, rewind.replicaKeys)).toEqual(
        [],
      );
    }
    expect(env.infrastructure?.carriedJScanTips?.size).toBe(0);
    expect(env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
    expect(getMinimumScannedSignerJHeight(env)).toBe(0);
    expect(replica.jHistory).toBeUndefined();
    expect(replica.state.lastFinalizedJHeight).toBe(0);
  });

  test('watcher does not enqueue the next authenticated page before the prior local scan is durable', () => {
    const env = createEmptyEnv('jadapter-pending-local-scan');
    const entityId = `0x${'45'.repeat(32)}`;
    const replica = makeReplica(entityId, '1', true);
    const replicaKey = `${entityId}:1`;
    env.state.eReplicas.set(replicaKey, replica);
    const pending = {
      fromBlock: 1,
      toBlock: 10,
      tipBlockHash: `0x${'10'.repeat(32)}`,
      replicaKeys: new Set([replicaKey]),
    };
    expect(isWatcherJHistoryRangeDurable(env, pending)).toBe(false);

    replica.jHistory = {
      jurisdictionRef: 'chain:31337:0xdepository',
      scannedThroughHeight: 9,
      contiguousThroughHeight: 9,
      tipBlockHash: `0x${'09'.repeat(32)}`,
      eventBlocks: new Map(),
      blockHashes: new Map([[9, `0x${'09'.repeat(32)}`]]),
    };
    expect(isWatcherJHistoryRangeDurable(env, pending)).toBe(false);

    replica.jHistory.scannedThroughHeight = 100;
    replica.jHistory.tipBlockHash = `0x${'64'.repeat(32)}`;
    replica.jHistory.blockHashes.set(100, `0x${'64'.repeat(32)}`);
    expect(isWatcherJHistoryRangeDurable(env, pending)).toBe(false);

    replica.jHistory.blockHashes.set(10, `0x${'10'.repeat(32)}`);
    expect(isWatcherJHistoryRangeDurable(env, pending)).toBe(true);

    expect(() =>
      isWatcherJHistoryRangeDurable(env, {
        ...pending,
        tipBlockHash: `0x${'11'.repeat(32)}`,
      }),
    ).toThrow(/J_WATCHER_PENDING_SCAN_TIP_CONFLICT:10/);
  });

  test('watcher releases a pending page superseded by a higher Entity-certified anchor', () => {
    const env = createEmptyEnv('jadapter-pending-page-certified-past-tip');
    const entityId = `0x${'46'.repeat(32)}`;
    const replica = makeReplica(entityId, '1', true);
    const replicaKey = `${entityId}:1`;
    const jurisdictionRef = 'stack:31337:0xdepository';
    replica.state.lastFinalizedJHeight = 20;
    replica.state.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 20,
      tipBlockHash: `0x${'20'.repeat(32)}`,
      eventHistoryRoot: `0x${'00'.repeat(32)}`,
      proposerSignerId: '1',
      proposerSignature: '0xtest',
      entityHeight: 1,
    };
    replica.jHistory = {
      jurisdictionRef,
      scannedThroughHeight: 100,
      contiguousThroughHeight: 20,
      tipBlockHash: `0x${'64'.repeat(32)}`,
      eventBlocks: new Map(),
      blockHashes: new Map([
        [20, `0x${'20'.repeat(32)}`],
        [100, `0x${'64'.repeat(32)}`],
      ]),
    };
    env.state.eReplicas.set(replicaKey, replica);

    expect(
      isWatcherJHistoryRangeDurable(env, {
        fromBlock: 1,
        toBlock: 10,
        tipBlockHash: `0x${'10'.repeat(32)}`,
        replicaKeys: new Set([replicaKey]),
      }),
    ).toBe(true);
  });

  test('a watcher window that never reaches the mempool redelivers its events on retry', () => {
    // Dedup kept the keys of a window whose enqueue failed, paused or was
    // cancelled. The retry starts at the same block and is not historical
    // catch-up, so those events were dropped for good.
    const env = createEmptyEnv('jadapter-dedup-rollback');
    env.state.timestamp = 1_000;
    env.quietRuntimeLogs = true;
    const entityId = `0x${'44'.repeat(32)}`;
    env.state.eReplicas.set(`${entityId}:1`, makeReplica(entityId, '1', true));
    const counter: Parameters<typeof processEventBatch>[4] = { value: 0 };
    const blockHash = `0x${'66'.repeat(32)}`;
    const ingest = () =>
      processEventBatch(
        [
          {
            name: 'ReserveUpdated',
            args: { entity: entityId, tokenId: 2, newBalance: 123n },
            blockNumber: 7,
            blockHash,
            transactionHash: `0x${'77'.repeat(32)}`,
            logIndex: 0,
          },
        ],
        env,
        7,
        blockHash,
        counter,
        'test',
        undefined,
        true,
      );

    stageSeenLogs(counter);
    expect(ingest()).not.toBeNull();
    settleSeenLogs(counter, false);

    stageSeenLogs(counter);
    expect(ingest()).not.toBeNull();
    settleSeenLogs(counter, true);

    stageSeenLogs(counter);
    expect(ingest()).toBeNull();
    settleSeenLogs(counter, false);
  });

  test('processEventBatch durably fans out sparse observations and defers unsigned prefix heads', () => {
    const env = createEmptyEnv('jadapter-helper-delivery-seed');
    env.state.timestamp = 1_000;
    env.quietRuntimeLogs = true;

    const entityId = `0x${'44'.repeat(32)}`;
    const proposerSignerId = '1';
    const validatorSignerId = '2';
    const proposer = makeReplica(entityId, proposerSignerId, true);
    const validator = makeReplica(entityId, validatorSignerId, false);
    const board = {
      mode: 'proposer-based' as const,
      threshold: 2n,
      validators: [proposerSignerId, validatorSignerId],
      shares: { [proposerSignerId]: 1n, [validatorSignerId]: 1n },
    };
    proposer.state.config = board;
    validator.state.config = board;
    env.state.eReplicas.set(`${entityId}:${proposerSignerId}`, proposer);
    env.state.eReplicas.set(`${entityId}:${validatorSignerId}`, validator);

    processEventBatch(
      [
        {
          name: 'ReserveUpdated',
          args: {
            entity: entityId,
            tokenId: 2,
            newBalance: 123n,
          },
          blockNumber: 7,
          blockHash: `0x${'66'.repeat(32)}`,
          transactionHash: `0x${'77'.repeat(32)}`,
          logIndex: 0,
        },
      ],
      env,
      7,
      `0x${'66'.repeat(32)}`,
      { value: 0 },
      'test',
    );

    const observations = env.runtimeMempool?.runtimeTxs.filter(tx => tx.type === 'observeJRange') ?? [];
    expect(observations).toHaveLength(2);
    expect(observations.map(tx => tx.data.entityId)).toEqual([entityId, entityId]);
    expect(observations.map(tx => tx.data.signerId)).toEqual([proposerSignerId, validatorSignerId]);
    expect(observations.map(tx => tx.data.scannedThroughHeight)).toEqual([7, 7]);
    expect(observations.map(tx => tx.data.blocks[0]?.events[0]?.logIndex)).toEqual([0, 0]);
    // H7 without authenticated H1..H6 is durable local evidence, but it is
    // not a signable exact prefix. Validators must not invent the gap.
    expect(env.runtimeMempool?.entityInputs ?? []).toEqual([]);
    expect(env.infrastructure?.wakeRequested).toBe(true);
  });

  test('deferred watcher event stays out of the mempool until its authenticated prefix is queued atomically', async () => {
    const env = createEmptyEnv('jadapter-deferred-event-prefix-atomicity');
    env.state.timestamp = 1_000;
    env.quietRuntimeLogs = true;
    const entityId = `0x${'48'.repeat(32)}`;
    const signerId = '1';
    env.state.eReplicas.set(`${entityId}:${signerId}`, makeReplica(entityId, signerId, true));
    const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;

    const observedInput = processEventBatch(
      [
        {
          name: 'ReserveUpdated',
          args: { entity: entityId, tokenId: 2, newBalance: 123n },
          blockNumber: 7,
          blockHash: blockHash(7),
          transactionHash: `0x${'79'.repeat(32)}`,
          logIndex: 0,
        },
      ],
      env,
      7,
      blockHash(7),
      { value: 0 },
      'rpc-atomic-prefix',
      undefined,
      true,
      'chain',
    );

    expect(observedInput).not.toBeNull();
    expect(env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
    expect(env.runtimeMempool?.entityInputs ?? []).toEqual([]);

    enqueueJHistoryRange(
      env,
      [observedInput!],
      7,
      blockHash(7),
      undefined,
      Array.from({ length: 7 }, (_, index) => ({
        jHeight: index + 1,
        jBlockHash: blockHash(index + 1),
      })),
    );

    const observations = env.runtimeMempool?.runtimeTxs.filter(tx => tx.type === 'observeJRange') ?? [];
    expect(observations).toHaveLength(2);
    expect(observations[0]?.data.blocks[0]?.jHeight).toBe(7);
    expect(observations[1]?.data.headers?.map(header => header.jHeight)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const attestation = env.runtimeMempool?.entityInputs[0]?.jPrefixAttestations?.get(signerId);
    expect(attestation?.scannedThroughHeight).toBe(7);
    expect(attestation?.headers.map(header => header.jHeight)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(env.infrastructure?.wakeRequested).toBe(true);

    for (const tx of env.runtimeMempool?.runtimeTxs ?? []) await applyRuntimeTx(env, tx);
    const history = env.state.eReplicas.get(`${entityId}:${signerId}`)?.jHistory;
    expect(history?.contiguousThroughHeight).toBe(7);
    expect(history?.eventBlocks.get(7)?.events[0]?.type).toBe('ReserveUpdated');
  });

  test('sparse semantic event waits for its exact contiguous prefix instead of certifying empty catch-up pages', async () => {
    const env = createEmptyEnv('jadapter-sparse-event-no-empty-entity-wal');
    env.state.timestamp = 1_000;
    env.quietRuntimeLogs = true;
    const entityId = `0x${'58'.repeat(32)}`;
    const signerId = '1';
    env.state.eReplicas.set(`${entityId}:${signerId}`, makeReplica(entityId, signerId, true));
    const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;

    const observedInput = processEventBatch(
      [
        {
          name: 'ReserveUpdated',
          args: { entity: entityId, tokenId: 2, newBalance: 123n },
          blockNumber: 7,
          blockHash: blockHash(7),
          transactionHash: `0x${'89'.repeat(32)}`,
          logIndex: 0,
        },
      ],
      env,
      7,
      blockHash(7),
      { value: 0 },
      'rpc-sparse-prefix',
      undefined,
      true,
      'chain',
    );
    if (!observedInput) throw new Error('TEST_SPARSE_EVENT_OBSERVATION_MISSING');

    enqueueJHistoryRange(
      env,
      [observedInput],
      3,
      blockHash(3),
      undefined,
      [1, 2, 3].map(jHeight => ({ jHeight, jBlockHash: blockHash(jHeight) })),
    );

    expect(
      env.runtimeMempool?.entityInputs ?? [],
      'H1..H3 are empty catch-up headers; the semantic H7 event is not attestable yet',
    ).toEqual([]);
    for (const tx of env.runtimeMempool?.runtimeTxs ?? []) await applyRuntimeTx(env, tx);
    env.runtimeMempool!.runtimeTxs = [];
    env.runtimeMempool!.entityInputs = [];
    const partialHistory = env.state.eReplicas.get(`${entityId}:${signerId}`)?.jHistory;
    expect(partialHistory?.contiguousThroughHeight).toBe(3);
    expect(partialHistory?.eventBlocks.has(7)).toBe(true);

    enqueueJHistoryRange(
      env,
      [],
      7,
      blockHash(7),
      undefined,
      [4, 5, 6, 7].map(jHeight => ({ jHeight, jBlockHash: blockHash(jHeight) })),
    );
    const attestation = env.runtimeMempool?.entityInputs[0]?.jPrefixAttestations?.get(signerId);
    expect(attestation?.scannedThroughHeight).toBe(7);
    expect(attestation?.blocks.map(block => block.blockNumber)).toEqual([7]);
  });

  test('chain watcher rejects a Solidity event that lost its EVM log index', () => {
    const env = createEmptyEnv('jadapter-chain-log-order');
    const entityId = `0x${'49'.repeat(32)}`;
    env.state.eReplicas.set(`${entityId}:1`, makeReplica(entityId, '1', true));

    expect(() =>
      processEventBatch(
        [
          {
            name: 'ReserveUpdated',
            args: { entity: entityId, tokenId: 2, newBalance: 123n },
            blockNumber: 7,
            blockHash: `0x${'66'.repeat(32)}`,
            transactionHash: `0x${'77'.repeat(32)}`,
          },
        ],
        env,
        7,
        `0x${'66'.repeat(32)}`,
        { value: 0 },
        'rpc-test',
        undefined,
        false,
        'chain',
      ),
    ).toThrow('J_EVENT_CHAIN_LOG_INDEX_MISSING:rpc-test:ReserveUpdated');
  });

  test('J-event ingress transform replaces external block identity before durable observation', () => {
    const env = createEmptyEnv('jadapter-helper-trace-transform');
    const entityId = `0x${'46'.repeat(32)}`;
    env.state.eReplicas.set(`${entityId}:1`, makeReplica(entityId, '1', true));
    const recordedBlockHash = `0x${'88'.repeat(32)}`;
    const restore = setJEventIngressTransform(batch => ({
      ...batch,
      blockNumber: 70,
      blockHash: recordedBlockHash,
      events: batch.events.map(event => ({
        ...event,
        blockNumber: 70,
        blockHash: recordedBlockHash,
      })),
    }));

    try {
      processEventBatch(
        [
          {
            name: 'ReserveUpdated',
            args: { entity: entityId, tokenId: 2, newBalance: 123n },
            blockNumber: 7,
            blockHash: `0x${'66'.repeat(32)}`,
            transactionHash: `0x${'77'.repeat(32)}`,
            logIndex: 0,
          },
        ],
        env,
        7,
        `0x${'66'.repeat(32)}`,
        { value: 0 },
        'trace-test',
      );
    } finally {
      restore();
    }

    const observation = env.runtimeMempool?.runtimeTxs?.find(tx => tx.type === 'observeJRange');
    expect(observation?.type).toBe('observeJRange');
    if (observation?.type !== 'observeJRange') throw new Error('transformed J observation missing');
    expect(observation.data.blocks[0]?.jHeight).toBe(70);
    expect(observation.data.blocks[0]?.jBlockHash).toBe(recordedBlockHash);
    expect(observation.data.scannedThroughHeight).toBe(70);
    expect(observation.data.tipBlockHash).toBe(recordedBlockHash);
    expect(env.runtimeMempool?.entityInputs ?? []).toEqual([]);
  });

  test('J-history range ingress transform replaces external tip identity before signing', () => {
    const env = createEmptyEnv('jadapter-range-trace-transform');
    const entityId = `0x${'47'.repeat(32)}`;
    env.state.eReplicas.set(`${entityId}:1`, makeReplica(entityId, '1', true));
    const recordedTipHash = `0x${'99'.repeat(32)}`;
    const restore = setJHistoryRangeIngressTransform(() => ({
      scannedThroughHeight: 180,
      tipBlockHash: recordedTipHash,
      headers: [{ jHeight: 180, jBlockHash: recordedTipHash }],
    }));

    try {
      enqueueJHistoryRange(env, [], 180, `0x${'77'.repeat(32)}`);
    } finally {
      restore();
    }

    const observation = env.runtimeMempool?.runtimeTxs?.find(tx => tx.type === 'observeJRange');
    expect(observation?.type).toBe('observeJRange');
    if (observation?.type !== 'observeJRange') throw new Error('transformed J range observation missing');
    expect(observation.data.scannedThroughHeight).toBe(180);
    expect(observation.data.tipBlockHash).toBe(recordedTipHash);
    expect(observation.data.headers).toEqual([{ jHeight: 180, jBlockHash: recordedTipHash }]);
    const localHistory = env.state.eReplicas.get(`${entityId}:1`)?.jHistory;
    expect(localHistory?.blockHashes.get(180)).toBeUndefined();
    expect(env.runtimeMempool?.entityInputs ?? []).toEqual([]);
  });

  test('buildJEventsRuntimeInput returns durable sparse observations without enqueueing', () => {
    const env = createEmptyEnv('jadapter-helper-build-input-seed');
    env.state.timestamp = 1_000;
    env.quietRuntimeLogs = true;
    const jurisdiction = makeJurisdiction('build-input', 31_337, `0x${'46'.repeat(20)}`);
    const source = makeJReplica(
      jurisdiction.name,
      0n,
      jurisdiction.depositoryAddress!,
      jurisdiction.chainId,
      jurisdiction.entityRegistryAddress,
    );
    env.state.jReplicas.set(source.name, source);

    const entityId = `0x${'45'.repeat(32)}`;
    const proposerSignerId = '1';
    const validatorSignerId = '2';
    const proposer = makeReplica(entityId, proposerSignerId, true);
    const validator = makeReplica(entityId, validatorSignerId, false);
    const board = {
      mode: 'proposer-based' as const,
      threshold: 2n,
      validators: [proposerSignerId, validatorSignerId],
      shares: { [proposerSignerId]: 1n, [validatorSignerId]: 1n },
    };
    proposer.state.config = { ...board, jurisdiction };
    validator.state.config = { ...board, jurisdiction };
    env.state.eReplicas.set(`${entityId}:${proposerSignerId}`, proposer);
    env.state.eReplicas.set(`${entityId}:${validatorSignerId}`, validator);

    const event = {
      name: 'ReserveUpdated',
      args: {
        entity: entityId,
        tokenId: 2,
        newBalance: 456n,
      },
      blockNumber: 8,
      blockHash: `0x${'67'.repeat(32)}`,
      transactionHash: `0x${'78'.repeat(32)}`,
      logIndex: 0,
    };
    const input = buildJEventsRuntimeInput(env, [event], 'test-build', source);
    env.state.timestamp = 9_999;
    const rebuiltInput = buildJEventsRuntimeInput(env, [event], 'test-build', source);

    expect(input?.timestamp).toBe(8);
    expect(rebuiltInput?.timestamp).toBe(8);
    const observations = input?.runtimeTxs.filter(tx => tx.type === 'observeJRange') ?? [];
    const rebuiltObservations = rebuiltInput?.runtimeTxs.filter(tx => tx.type === 'observeJRange') ?? [];
    expect(observations).toHaveLength(2);
    expect(observations.map(tx => tx.data.entityId)).toEqual([entityId, entityId]);
    expect(observations.map(tx => tx.data.signerId)).toEqual([proposerSignerId, validatorSignerId]);
    expect(observations.map(tx => tx.data.blocks[0]?.jHeight)).toEqual([8, 8]);
    expect(rebuiltObservations.map(tx => tx.data.blocks[0]?.jHeight)).toEqual([8, 8]);
    expect(input?.entityInputs).toEqual([]);
    expect(rebuiltInput?.entityInputs).toEqual([]);
    expect(env.runtimeMempool?.entityInputs ?? []).toEqual([]);
    expect(env.infrastructure?.wakeRequested).not.toBe(true);
  });

  test('receipt events never advance an unobserved entity on another jurisdiction', () => {
    const sharedDepository = `0x${'aa'.repeat(20)}`;
    const testnet = makeJurisdiction('Testnet', 31337, sharedDepository);
    const tron = makeJurisdiction('Tron', 31338, sharedDepository);
    const testnetSource = makeJReplica(
      testnet.name,
      120n,
      sharedDepository,
      testnet.chainId,
      testnet.entityRegistryAddress,
    );
    const tronSource = makeJReplica(tron.name, 120n, sharedDepository, tron.chainId, tron.entityRegistryAddress);
    const env = makeCursorEnv('jadapter-receipt-jurisdiction-scope', [testnetSource, tronSource]);
    const testnetEntityId = `0x${'73'.repeat(32)}`;
    const tronEntityId = `0x${'74'.repeat(32)}`;
    const testnetReplica = makeReplica(testnetEntityId, '1', true);
    const tronReplica = makeReplica(tronEntityId, '2', true);
    testnetReplica.state.config.jurisdiction = testnet;
    tronReplica.state.config.jurisdiction = tron;
    env.state.eReplicas.set(`${testnetEntityId}:1`, testnetReplica);
    env.state.eReplicas.set(`${tronEntityId}:2`, tronReplica);

    const input = buildJEventsRuntimeInput(
      env,
      [
        {
          name: 'ReserveUpdated',
          args: { entity: testnetEntityId, tokenId: 1, newBalance: 10n },
          blockNumber: 120,
          blockHash: `0x${'37'.repeat(32)}`,
          transactionHash: `0x${'75'.repeat(32)}`,
          logIndex: 0,
        },
      ],
      'testnet-receipt',
      testnetSource,
    );

    const observed = input?.runtimeTxs.filter(tx => tx.type === 'observeJRange') ?? [];
    expect(observed.map(tx => tx.data.entityId)).toEqual([testnetEntityId]);
    expect(input?.entityInputs).toEqual([]);
    expect(observed.some(tx => tx.data.entityId === tronEntityId)).toBe(false);
  });

  test('watcher reserve evidence survives unrelated two-jurisdiction traffic', () => {
    const env = createEmptyEnv('jadapter-helper-reserve-evidence-seed');
    env.state.timestamp = 1_000;
    env.quietRuntimeLogs = true;

    const entityA = `0x${'71'.repeat(32)}`;
    const entityB = `0x${'72'.repeat(32)}`;
    const signerA = '1';
    const signerB = '2';
    env.state.eReplicas.set(`${entityA}:${signerA}`, makeReplica(entityA, signerA, true));
    env.state.eReplicas.set(`${entityB}:${signerB}`, makeReplica(entityB, signerB, true));

    processEventBatch(
      [
        {
          name: 'ReserveUpdated',
          args: {
            entity: entityA,
            tokenId: 2,
            newBalance: 500n,
          },
          blockNumber: 20,
          blockHash: `0x${'aa'.repeat(32)}`,
          transactionHash: `0x${'ab'.repeat(32)}`,
          logIndex: 0,
        },
      ],
      env,
      20,
      `0x${'aa'.repeat(32)}`,
      { value: 0 },
      'jurisdiction-a',
    );

    processEventBatch(
      Array.from({ length: 1_100 }, (_, index) => ({
        name: 'ReserveUpdated',
        args: {
          entity: entityB,
          tokenId: 2,
          newBalance: BigInt(index + 1),
        },
        blockNumber: 21,
        blockHash: `0x${'bb'.repeat(32)}`,
        transactionHash: `0x${(index + 1).toString(16).padStart(64, '0')}`,
        logIndex: index,
      })),
      env,
      21,
      `0x${'bb'.repeat(32)}`,
      { value: 0 },
      'jurisdiction-b',
    );

    const reserveEvent = findReserveUpdatedEvidence(env, entityA, 2, 500n);
    expect(reserveEvent?.transactionHash).toBe(`0x${'ab'.repeat(32)}`);
    expect(findReserveUpdatedEvidence(env, entityA, 2, 501n)).toBeNull();
  });

  test('malformed standard Solidity reverts log selector and payload length', () => {
    const warnings: Array<{ event: string; details: Record<string, unknown> }> = [];
    const log = { warn: (event: string, details: Record<string, unknown>) => warnings.push({ event, details }) };

    expect(decodeStandardSolidityRevertData('0x08c379a0ff', log)).toBe('');
    expect(decodeStandardSolidityRevertData('0x4e487b71ff', log)).toBe('');
    expect(warnings).toEqual([
      {
        event: 'revert.error_string_decode_failed',
        details: expect.objectContaining({ selector: '0x08c379a0', payloadBytes: 5 }),
      },
      {
        event: 'revert.panic_decode_failed',
        details: expect.objectContaining({ selector: '0x4e487b71', payloadBytes: 5 }),
      },
    ]);

    const validError = `0x08c379a0${AbiCoder.defaultAbiCoder().encode(['string'], ['denied']).slice(2)}`;
    expect(decodeStandardSolidityRevertData(validError, log)).toBe(' reason="denied"');
    expect(warnings).toHaveLength(2);
  });

  test('processEventBatch keeps same ERC20 transfer log deltas for both tracked external owners', () => {
    const env = createEmptyEnv('jadapter-helper-external-delta-dedup');
    env.state.timestamp = 1_000;
    env.quietRuntimeLogs = true;

    const leftEntityId = `0x${'51'.repeat(32)}`;
    const rightEntityId = `0x${'52'.repeat(32)}`;
    const leftSignerId = '1';
    const rightSignerId = '2';
    const tokenAddress = `0x${'61'.repeat(20)}`;
    const leftOwner = `0x${'71'.repeat(20)}`;
    const rightOwner = `0x${'72'.repeat(20)}`;
    env.state.eReplicas.set(`${leftEntityId}:${leftSignerId}`, makeReplica(leftEntityId, leftSignerId, true));
    env.state.eReplicas.set(`${rightEntityId}:${rightSignerId}`, makeReplica(rightEntityId, rightSignerId, true));

    processEventBatch(
      [
        {
          name: 'ExternalWalletDelta',
          args: {
            entityId: leftEntityId,
            owner: leftOwner,
            tokenAddress,
            tokenId: 3,
            balanceDelta: '-100',
          },
          blockNumber: 8,
          blockHash: `0x${'68'.repeat(32)}`,
          transactionHash: `0x${'78'.repeat(32)}`,
          logIndex: 4,
        },
        {
          name: 'ExternalWalletDelta',
          args: {
            entityId: rightEntityId,
            owner: rightOwner,
            tokenAddress,
            tokenId: 3,
            balanceDelta: '100',
          },
          blockNumber: 8,
          blockHash: `0x${'68'.repeat(32)}`,
          transactionHash: `0x${'78'.repeat(32)}`,
          logIndex: 4,
        },
      ],
      env,
      8,
      `0x${'68'.repeat(32)}`,
      { value: 0 },
      'test',
    );

    const observations = env.runtimeMempool?.runtimeTxs.filter(tx => tx.type === 'observeJRange') ?? [];
    expect(observations).toHaveLength(2);
    expect(observations.map(tx => tx.data.entityId).sort()).toEqual([leftEntityId, rightEntityId].sort());
    expect(observations.map(tx => tx.data.blocks[0]?.events[0]?.logIndex)).toEqual([4, 4]);
    expect(env.runtimeMempool?.entityInputs ?? []).toEqual([]);
  });

  test('only served disputes decode bodies for watcher delivery', async () => {
    const env = createEmptyEnv('jadapter-foreign-dispute-calldata');
    env.quietRuntimeLogs = true;
    const jurisdiction = makeJurisdiction('dispute-audience', 31_337, `0x${'47'.repeat(20)}`);
    const depository = jurisdiction.depositoryAddress!;
    const watcherReplica = makeJReplica(jurisdiction.name, 0n, depository, 31_337, jurisdiction.entityRegistryAddress);
    env.state.jReplicas.set(watcherReplica.name, watcherReplica);
    const local = `0x${'a1'.repeat(32)}`;
    const replica = makeReplica(local, '1', true);
    replica.state.config = { ...replica.state.config, jurisdiction };
    env.state.eReplicas.set(`${local}:1`, replica);
    const body = {
      watchSeed: `0x${'44'.repeat(32)}`,
      leftResponseSeconds: 10,
      rightResponseSeconds: 10,
      offdeltas: [encodeInt512(5n)],
      tokenIds: [1n],
      transformers: [],
    };
    const encodedBody = AbiCoder.defaultAbiCoder().encode([PROOF_BODY_ABI], [body]);
    const depositoryEvents = Depository__factory.createInterface();
    const blockHash = `0x${'81'.repeat(32)}`;
    const disputeLog = (sender: string, counterentity: string, index: number) => ({
      ...depositoryEvents.encodeEventLog('DisputeStarted', [
        sender,
        counterentity,
        7n,
        true,
        keccak256(encodedBody),
        body.watchSeed,
        '0x',
        '0x',
        `0x${'00'.repeat(32)}`,
        120n,
        100n,
        10n,
        10n,
        encodedBody,
      ]),
      address: depository,
      blockNumber: 9,
      blockHash,
      authenticatedBlockHash: blockHash,
      transactionHash: `0x${(90 + index).toString(16).repeat(32)}`,
      index,
    });
    const foreign = disputeLog(`0x${'b2'.repeat(32)}`, `0x${'c3'.repeat(32)}`, 0);
    const served = disputeLog(`0x${'b2'.repeat(32)}`, local, 1);
    const input = {
      env,
      watcherReplica,
      depositoryAddress: depository,
      entityRegistryAddress: jurisdiction.entityRegistryAddress!.toLowerCase(),
      tokenByAddress: new Map(),
      trackedOwners: new Map(),
      observedThroughHeight: 9,
      observedTipBlockHash: blockHash,
      observedHeadHeight: 9,
      confirmationDepth: 0,
    };
    const decoded = await decodeAuthenticatedWatcherEvents({ ...input, logs: [foreign, served] });
    expect(decoded.events.map(event => event.transactionHash)).toEqual([served.transactionHash]);
    expect(decoded.events.map(event => event.args['initialProofbody'])).toEqual([body]);
    const observe = (events: typeof decoded.events) =>
      processEventBatch(
        events,
        env,
        9,
        blockHash,
        { value: 0 },
        'rpc',
        depository,
        true,
        'chain',
        31_337,
      )?.runtimeTxs.filter(tx => tx.type === 'observeJRange');
    const gated = observe(decoded.events);
    expect(gated).toHaveLength(1);
    expect(gated?.[0]?.data.blocks[0]?.events).toHaveLength(1);
    expect(safeStringify(gated)).toBe(safeStringify(observe(decoded.events.filter(event => event.transactionHash === served.transactionHash))));
  });
});

test('wallet snapshots reject present non-array collections', async () => {
  const { walletEventNormalizers } = await import('../../../jurisdiction/machine/event-normalizers-wallet');
  const base = { entityId: `0x${'11'.repeat(32)}`, owner: `0x${'22'.repeat(20)}` };
  expect(walletEventNormalizers.ExternalWalletSnapshot(base)).not.toBeNull();
  for (const field of ['tokenBalances', 'allowances']) {
    for (const value of [null, {}, 'bad', false]) {
      expect(walletEventNormalizers.ExternalWalletSnapshot({ ...base, [field]: value })).toBeNull();
    }
  }
});

test('H12 manual event ingress preserves disputeFinalizationEvidence', () => {
  const env = createEmptyEnv('manual-finalization-evidence');
  const entityId = `0x${'11'.repeat(32)}`;
  const counterentity = `0x${'22'.repeat(32)}`;
  const signerId = '1';
  const depository = `0x${'33'.repeat(20)}`;
  const jurisdiction = makeJurisdiction('j1', 31_337, depository);
  const jReplica = makeJReplica('j1', 1n, depository, 31_337, jurisdiction.entityRegistryAddress);
  env.state.jReplicas.set('j1', jReplica);
  const replica = makeReplica(entityId, signerId, true);
  replica.state.config.jurisdiction = jurisdiction;
  env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
  const finalProofbody = {
    watchSeed: `0x${'44'.repeat(32)}`,
    leftResponseSeconds: 10,
    rightResponseSeconds: 10,
    offdeltas: [encodeInt512(5n)],
    tokenIds: [1n],
    transformers: [],
  };
  const bodyHash = keccak256(AbiCoder.defaultAbiCoder().encode([PROOF_BODY_ABI], [finalProofbody]));
  const evidence = {
    sender: entityId,
    counterentity,
    initialNonce: '1',
    finalNonce: '2',
    initialProofbodyHash: bodyHash,
    finalProofbodyHash: bodyHash,
    proposerIsLeft: true,
    leftArguments: '0x',
    rightArguments: '0x',
    startedByLeft: true,
    sig: '0x01',
  };
  const input = buildJEventsRuntimeInput(
    env,
    [
      {
        name: 'DisputeFinalized',
        args: {
          sender: entityId,
          counterentity,
          initialNonce: 1n,
          initialProofbodyHash: bodyHash,
          finalProofbodyHash: bodyHash,
          finalizationEvidenceHash: `0x${'66'.repeat(32)}`,
          finalProofbody,
        },
        blockNumber: 5,
        blockHash: `0x${'44'.repeat(32)}`,
        transactionHash: `0x${'55'.repeat(32)}`,
        logIndex: 0,
        disputeFinalizationEvidence: evidence,
      },
    ],
    'manual-test',
    jReplica,
  );
  const rangeTx = input?.runtimeTxs.find(tx => tx.type === 'observeJRange');
  expect(rangeTx?.data.blocks[0]?.disputeFinalizationEvidence).toEqual([evidence]);
});
