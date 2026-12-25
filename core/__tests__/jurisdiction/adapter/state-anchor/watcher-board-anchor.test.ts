import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { ethers } from 'ethers';

import { deriveSignerAddressSync, getSignerPrivateKey } from '../../../../account/crypto';
import { encodeSingleSignerBoard, generateLazyEntityId, hashBoard } from '../../../../entity/factory';
import { buildSingleSignerHanko, prepareSignedBatch } from '../../../../hanko/batch';
import { hashBoardProposalHankoPayload, hashCancelEntityRegistryActionHankoPayload } from '../../../../hanko/onchain-domain';
import { createJAdapter, type JAdapter } from '../../../../jurisdiction/adapter';
import { assertEntityOutDebtsMatchAnchor } from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-debt-anchor';
import { HISTORY_STORAGE_ADDRESS } from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-debt-provenance';
import { readDepositoryAnchorBase } from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-depository-base';
import { ethereumHeaderHash } from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import {
  buildEntityProvenValuesFromFold,
  readEntityProvenValuesFromStorage,
} from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-proven-values-root';
import { assertEntityReservesMatchAnchor } from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-reserve-anchor';
import { createEmptyBatch } from '../../../../jurisdiction/machine/batch';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardHash,
} from '../../../../jurisdiction/machine/board-registry';
import { safeStringify } from '../../../../protocol/serialization';
import { createEmptyEnv } from '../../../../runtime';
import { attachLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import { reconnectJurisdiction } from '../../../../runtime/recovery/j-adapter-restore';
import { replaceJurisdictionRpc } from '../../../../runtime/recovery/j-rpc-replace';
import { createTestEntityImportRuntimeTx } from '../../../../qa/entity-creation-fixture';
import { createJReplica, createJurisdictionConfig } from '../../../../scenarios/harness/boot';
import {
  commitRuntimeInput,
  ensureSignerKeysFromSeed,
  processJEvents,
  setScenarioStorageEnabled,
} from '../../../../scenarios/harness/helpers';
import { startShortfallDispute } from '../../../fixtures/jurisdiction/real-dispute-shortfall';
import { startLocalChain } from '../../../helpers/jurisdiction/local-chain';

// The production RPC watcher proves each finalized certified-board registry
// against EntityRegistry storage (eth_getProof, header-hash-bound stateRoot)
// during its canonical audit, on a real chain with a signed A->B rotation. The
// same audit proves the Entity's reserves after a signed R2R and its non-empty
// out-debt queue after a real dispute shortfall.
const CHAIN_ID = 31_337;
const RUNTIME_SEED = 'watcher-board-anchor';
const SIGNER_ID = deriveSignerAddressSync(RUNTIME_SEED, '2').toLowerCase();
const CREDITOR_SIGNER_ID = deriveSignerAddressSync(RUNTIME_SEED, '3').toLowerCase();
const BOARD_AUTHORITY = 0; // ProposerType.BOARD
const ONE_DAY = 86_400;

let anvil: ChildProcess | null = null;
let adapter: JAdapter | null = null;
let rpcUrl = '';

beforeAll(async () => {
  const chain = await startLocalChain(CHAIN_ID);
  anvil = chain.process;
  rpcUrl = chain.rpcUrl;
  adapter = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl, watchPollMs: 100 });
  await adapter.deployStack();
}, 60_000);

afterAll(async () => {
  await adapter?.stopWatchingAndWait();
  await adapter?.close();
  anvil?.kill('SIGKILL');
});

const mined = async (tx: Promise<ethers.ContractTransactionResponse>): Promise<number> =>
  Number((await (await tx).wait())!.blockNumber);

const JURISDICTION_NAME = 'Watcher Board Anchor';

// A runtime that follows the chain through `jAdapter`'s watcher.
const followChain = (jAdapter: JAdapter, signerIndexes: string[]) => {
  const env = createEmptyEnv(RUNTIME_SEED);
  env.scenarioMode = true;
  env.state.timestamp = 1;
  setScenarioStorageEnabled(env, false);
  ensureSignerKeysFromSeed(env, signerIndexes, RUNTIME_SEED);
  const jReplica = createJReplica(env, JURISDICTION_NAME, jAdapter.addresses.depository);
  jReplica.chainId = CHAIN_ID;
  jReplica.watcherConfirmationDepth = 0;
  jReplica.rpcs = [rpcUrl];
  jReplica.contracts = { ...jAdapter.addresses };
  attachLiveJAdapter(env, JURISDICTION_NAME, jAdapter);
  const jurisdiction = createJurisdictionConfig(
    JURISDICTION_NAME,
    jAdapter.addresses.depository,
    jAdapter.addresses.entityRegistry,
    rpcUrl,
    CHAIN_ID,
  );
  return { env, jReplica, jurisdiction };
};

// Imports the single-signer lazy Entity of `signerId` and returns its id.
const importEntity = async (
  env: ReturnType<typeof createEmptyEnv>,
  jurisdiction: ReturnType<typeof createJurisdictionConfig>,
  signerId: string,
): Promise<string> => {
  const signerAddress = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(env, signerId))).address;
  const entityId = generateLazyEntityId([signerAddress], 1n).toLowerCase();
  await commitRuntimeInput(env, {
    runtimeTxs: [
      createTestEntityImportRuntimeTx(env, {
        entityId,
        signerId,
        data: {
          isProposer: true,
          config: {
            mode: 'proposer-based',
            threshold: 1n,
            validators: [signerId],
            shares: { [signerId]: 1n },
            jurisdiction,
          },
        },
      }),
    ],
    entityInputs: [],
  });
  return entityId;
};

const replicaState = (env: ReturnType<typeof createEmptyEnv>, entityId: string, signerId: string) => {
  const replica = env.state.eReplicas.get(`${entityId}:${signerId}`);
  if (!replica) throw new Error(`WATCHER_ANCHOR_REPLICA_MISSING:${entityId}:${signerId}`);
  return replica.state;
};

// Runs one poll with process exit and the debug channel captured, as the
// watcher's fail-closed halt reports through both.
const captureFatalPoll = async (env: ReturnType<typeof createEmptyEnv>, poll: () => Promise<void>): Promise<string[]> => {
  const fatal: string[] = [];
  const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    fatal.push(`exit:${code}`);
  }) as typeof process.exit);
  const infrastructure = env.infrastructure as { p2p?: unknown };
  const previousP2p = infrastructure.p2p;
  if ((previousP2p ?? null) !== null) throw new Error('WATCHER_ANCHOR_P2P_UNEXPECTED');
  infrastructure.p2p = { sendDebugEvent: (payload: unknown) => fatal.push(safeStringify(payload)) };
  try {
    await poll();
  } finally {
    exitSpy.mockRestore();
    infrastructure.p2p = previousP2p;
  }
  return fatal;
};

// Records, without altering, every header batch the watcher sends: a JSON-RPC
// array of eth_getBlockByNumber whose ids are the requested heights.
const observeHeaderBatches = async (run: () => Promise<void>): Promise<number[][]> => {
  const batches: number[][] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    type BatchItem = { method?: unknown; id?: unknown; params?: unknown[] } | null;
    const parsed: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    const body: BatchItem[] = Array.isArray(parsed) ? parsed as BatchItem[] : [];
    if (body.length > 0 && body.every(item =>
      item?.method === 'eth_getBlockByNumber' && item.id === Number(item.params?.[0]))) {
      batches.push(body.map(item => Number(item?.id)));
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
  return batches;
};

test('watcher canonical audit proves the finalized registry against storage and halts on a forged root', async () => {
  const jAdapter = adapter!;
  const ep = jAdapter.entityRegistry;
  const provider = jAdapter.provider as ethers.JsonRpcProvider;

  // Observe, never alter, the watcher's state-proof reads.
  const proofCalls: Array<{ address: string; blockNumber: number; ms: number }> = [];
  const sequentialCalls = new Map<string, number>();
  const originalSend = provider.send.bind(provider);
  provider.send = async (method: string, params: unknown[] | Record<string, unknown>) => {
    sequentialCalls.set(method, (sequentialCalls.get(method) ?? 0) + 1);
    if (method !== 'eth_getProof') return originalSend(method, params);
    const startedAt = performance.now();
    const result = await originalSend(method, params);
    proofCalls.push({
      address: String((params as unknown[])[0]).toLowerCase(),
      blockNumber: Number((params as unknown[])[2]),
      ms: performance.now() - startedAt,
    });
    return result;
  };

  // A numbered entity rotates A->B with its own signed BOARD Hanko.
  const signerA = ethers.Wallet.createRandom();
  const signerB = ethers.Wallet.createRandom();
  const boardA = encodeSingleSignerBoard(signerA.address);
  const boardB = encodeSingleSignerBoard(signerB.address);
  const hashB = hashBoard(boardB).toLowerCase();
  await mined(ep.registerNumberedEntity(boardA));
  const rotatedEntityId = ethers.toBeHex((await ep.nextNumber()) - 1n, 32).toLowerCase();
  const digest = hashBoardProposalHankoPayload(
    { chainId: CHAIN_ID, entityRegistryAddress: jAdapter.addresses.entityRegistry, boardEpoch: 0n },
    { entityId: rotatedEntityId, newBoardHash: hashB, authority: BOARD_AUTHORITY, actionNonce: 1n },
  );
  await mined(ep.proposeBoard(rotatedEntityId, boardB, BOARD_AUTHORITY, [
    buildSingleSignerHanko(rotatedEntityId, digest, signerA.privateKey),
  ]));
  await provider.send('evm_increaseTime', [ONE_DAY]);
  await provider.send('evm_mine', []);
  const rotatedAt = await mined(ep.activateBoard(rotatedEntityId));

  // A runtime with one imported Entity follows the chain through the watcher.
  const { env, jReplica, jurisdiction } = followChain(jAdapter, ['2', '3']);
  jAdapter.startWatching(env);
  const entityId = await importEntity(env, jurisdiction, SIGNER_ID);
  await processJEvents(env);
  const replica = env.state.eReplicas.get(`${entityId}:${SIGNER_ID}`);
  if (!replica) throw new Error('WATCHER_BOARD_ANCHOR_REPLICA_MISSING');
  const registry = () => replica.state.certifiedBoardState!;
  expect(registry().finalizedJHeight).toBeGreaterThanOrEqual(rotatedAt);
  expect(resolveObserverCertifiedBoardHash(replica.state, getCertifiedBoardNodeStore(env), rotatedEntityId)).toBe(hashB);

  // A new head makes the canonical audit due; the finalized registry is proven.
  const auditedHeight = registry().finalizedJHeight;
  const auditedRoot = registry().boardRegistryRoot;
  const headerBatches = await observeHeaderBatches(async () => {
    await provider.send('evm_mine', []);
    await processJEvents(env);
  });
  // The audit reads the head (authority check) and its local audit heights in
  // one header batch; the audited height is not read again in this poll.
  const auditHead = await provider.getBlockNumber();
  const auditBatches = headerBatches.filter(heights => heights.includes(auditedHeight));
  expect(auditBatches).toHaveLength(1);
  expect(auditBatches[0]).toContain(auditHead);
  const proven = proofCalls.filter(call => call.blockNumber === auditedHeight);
  expect(proven.length).toBeGreaterThan(0);
  console.log(`[watcher-board-anchor] audit height=${auditedHeight} getProof=${proven.length} ` +
    `ms=${proven.map(call => call.ms.toFixed(1)).join(',')} total=${proofCalls.length}`);

  // An unchanged registry is not re-proven on the next audit.
  const beforeIdleAudit = proofCalls.length;
  const unchangedKey = `${registry().finalizedJHeight}:${registry().boardRegistryRoot}`;
  await provider.send('evm_mine', []);
  await processJEvents(env);
  const reproven = proofCalls.slice(beforeIdleAudit);
  console.log(`[watcher-board-anchor] next audit key=${unchangedKey} newGetProof=${reproven.length} ` +
    `heights=${reproven.map(call => call.blockNumber).join(',')}`);
  for (const call of reproven) expect(call.blockNumber).not.toBe(auditedHeight);

  // E1: reserves minted and moved by the Entity's own signed R2R (one token
  // fully drained) are finalized by the watcher fold and proven equal to
  // Depository storage on the next audit.
  const payee = ethers.hexlify(ethers.randomBytes(32)).toLowerCase();
  await jAdapter.debugFundReserves(entityId, 1, 1_000n);
  await jAdapter.debugFundReserves(entityId, 2, 500n);
  const r2r = createEmptyBatch();
  r2r.reserveToReserve.push({ receivingEntity: payee, tokenId: 1, amount: 300n });
  r2r.reserveToReserve.push({ receivingEntity: payee, tokenId: 2, amount: 500n });
  const signedR2r = prepareSignedBatch(
    r2r, entityId, ethers.hexlify(getSignerPrivateKey(env, SIGNER_ID)), BigInt(CHAIN_ID), jAdapter.addresses.depository, 0n,
  );
  await jAdapter.processBatch(entityId, signedR2r.encodedBatch, signedR2r.hankoData, signedR2r.nextNonce);
  const movedAt = Number(await provider.getBlockNumber());
  const liveState = () => env.state.eReplicas.get(`${entityId}:${SIGNER_ID}`)!.state;
  for (let attempt = 0; attempt < 10 && Number(liveState().lastFinalizedJHeight) < movedAt; attempt += 1) {
    await provider.send('evm_mine', []);
    await processJEvents(env);
  }
  expect(Number(liveState().lastFinalizedJHeight)).toBeGreaterThanOrEqual(movedAt);
  expect(liveState().reserves.get(1)).toBe(700n);
  expect(liveState().reserves.get(2)).toBe(0n);
  const reserveHeight = Number(liveState().lastFinalizedJHeight);
  const beforeReserveAudit = proofCalls.length;
  await provider.send('evm_mine', []);
  await processJEvents(env);
  const reserveProofs = proofCalls.slice(beforeReserveAudit).filter(call => call.blockNumber === reserveHeight);
  const depository = jAdapter.addresses.depository.toLowerCase();
  const reserveProofsAll = proofCalls.filter(call => call.blockNumber === reserveHeight && call.address === depository);
  console.log(`[watcher-reserve-anchor] audit height=${reserveHeight} getProof=${reserveProofsAll.length} ` +
    `ms=${reserveProofsAll.map(call => call.ms.toFixed(1)).join(',')} lateGetProof=${reserveProofs.length}`);
  // One shared Depository._tokens.length proof for the audit height, then one
  // reserve chunk and one out-debt queue-head proof; empty queues need no entry pass.
  expect(reserveProofsAll.length).toBe(3);
  expect(jAdapter.isWatching()).toBe(true);

  // The same finalized block with a stale pre-R2R balance is refused.
  const reserveHash = (await provider.getBlock(reserveHeight))!.hash!;
  const provenReserves = await assertEntityReservesMatchAnchor({
    send: (method, params) => originalSend(method, params),
    jurisdiction: { depositoryAddress: jAdapter.addresses.depository },
    blockNumber: reserveHeight,
    authenticatedBlockHash: reserveHash,
    entities: [{ entityId, reserves: liveState().reserves }],
  });
  expect(provenReserves.reserves.get(entityId)).toEqual(new Map([[1, 700n]]));
  await expect(assertEntityReservesMatchAnchor({
    send: (method, params) => originalSend(method, params),
    jurisdiction: { depositoryAddress: jAdapter.addresses.depository },
    blockNumber: reserveHeight,
    authenticatedBlockHash: reserveHash,
    entities: [{ entityId, reserves: new Map([[1, 1_000n], [2, 500n]]) }],
  })).rejects.toThrow('RESERVE_ANCHOR_MISMATCH');
  // A shared base proven at another block cannot stand in for this one.
  const otherBlock = (await provider.getBlock(reserveHeight - 1))!;
  const otherBase = await readDepositoryAnchorBase({
    send: (method, params) => originalSend(method, params),
    depositoryAddress: jAdapter.addresses.depository,
    blockNumber: otherBlock.number,
    authenticatedBlockHash: otherBlock.hash!,
    fail: (code, detail = '') => { throw new Error(`TEST_BASE_${code}:${detail}`); },
  });
  await expect(assertEntityReservesMatchAnchor({
    send: (method, params) => originalSend(method, params),
    jurisdiction: { depositoryAddress: jAdapter.addresses.depository },
    blockNumber: reserveHeight,
    authenticatedBlockHash: reserveHash,
    base: otherBase,
    entities: [{ entityId, reserves: liveState().reserves }],
  })).rejects.toThrow('RESERVE_ANCHOR_BASE_MISMATCH');

  // D2: a real dispute shortfall makes the imported Entity a debtor of a second
  // imported Entity. Its 700 token-1 reserve goes to the creditor and 300 is
  // booked as debt; the watcher folds DebtCreated into both ledgers and the next
  // audit proves the non-empty queue and the creditor's in-count in-runtime.
  const creditorId = await importEntity(env, jurisdiction, CREDITOR_SIGNER_ID);
  expect(creditorId > entityId).toBe(true);
  await processJEvents(env);
  const creditorState = () => replicaState(env, creditorId, CREDITOR_SIGNER_ID);
  expect(creditorState().inDebtsByToken).toBeUndefined();
  const finalizeShortfall = await startShortfallDispute(
    jAdapter,
    CHAIN_ID,
    { wallet: { privateKey: ethers.hexlify(getSignerPrivateKey(env, SIGNER_ID)) }, entityId },
    { wallet: { privateKey: ethers.hexlify(getSignerPrivateKey(env, CREDITOR_SIGNER_ID)) }, entityId: creditorId },
    -1_000n,
    'd2',
  );
  await provider.send('evm_increaseTime', [120]);
  await provider.send('evm_mine', []);
  await finalizeShortfall();
  const debtAt = Number(await provider.getBlockNumber());
  const debtFinalized = () => Math.min(Number(liveState().lastFinalizedJHeight), Number(creditorState().lastFinalizedJHeight));
  for (let attempt = 0; attempt < 10 && debtFinalized() < debtAt; attempt += 1) {
    await provider.send('evm_mine', []);
    await processJEvents(env);
  }
  expect(debtFinalized()).toBeGreaterThanOrEqual(debtAt);
  expect(liveState().reserves.get(1)).toBe(0n);
  expect([...(liveState().outDebtsByToken?.get(1)?.values() ?? [])].map(entry => [entry.creditor, entry.remainingAmount, entry.createdDebtIndex]))
    .toEqual([[creditorId, 300n, 0]]);
  // The watcher delivered the same DebtCreated to the creditor side.
  const creditorInDebts = () => [...(creditorState().inDebtsByToken?.get(1)?.values() ?? [])]
    .map(entry => [entry.direction, entry.debtor, entry.creditor, entry.remainingAmount, entry.createdDebtIndex]);
  expect(creditorInDebts()).toEqual([['in', entityId, creditorId, 300n, 0]]);
  expect(creditorState().outDebtsByToken).toBeUndefined();
  const debtHeight = Number(liveState().lastFinalizedJHeight);
  await provider.send('evm_mine', []);
  await processJEvents(env);
  // The watcher's own per-Entity proven-values roots from this audit.
  const watcherProven = jAdapter.getWatcherProvenValues?.() ?? [];
  const debtProofs = proofCalls.filter(call => call.blockNumber === debtHeight && call.address === depository);
  console.log(`[watcher-debt-anchor] audit height=${debtHeight} getProof=${debtProofs.length} ` +
    `ms=${debtProofs.map(call => call.ms.toFixed(1)).join(',')}`);
  // One shared _tokens.length proof, one reserve chunk, then one out-debt
  // queue-head proof and one entry pass for the open queue.
  expect(debtProofs.length).toBe(4);
  // The same audit linked the open debt's creation block to its certified
  // anchor through the EIP-2935 history slot and proved its creation receipt.
  const historyProofs = proofCalls.filter(call => call.address === HISTORY_STORAGE_ADDRESS.toLowerCase());
  expect(historyProofs.length).toBeGreaterThanOrEqual(1);
  expect(historyProofs.every(call => call.blockNumber > debtAt - 1)).toBe(true);
  // The creation proof ran, and read the block's raw transactions through the
  // authenticated batch transport rather than one provider round trip each.
  expect(sequentialCalls.get('eth_getBlockTransactionCountByHash') ?? 0).toBeGreaterThanOrEqual(1);
  expect(sequentialCalls.get('eth_getRawTransactionByBlockHashAndIndex') ?? 0).toBe(0);
  expect(jAdapter.isWatching()).toBe(true);

  // The same finalized block proves the live ledger and refuses one without the debt.
  const debtBlock = await provider.getBlock(debtHeight);
  if (!debtBlock?.hash) throw new Error('WATCHER_DEBT_ANCHOR_BLOCK_MISSING');
  const debtCommon = {
    send: (method: string, params: unknown[]) => originalSend(method, params),
    jurisdiction: { depositoryAddress: jAdapter.addresses.depository },
    blockNumber: debtHeight,
    authenticatedBlockHash: debtBlock.hash,
  };
  const provenDebts = await assertEntityOutDebtsMatchAnchor({ ...debtCommon, entities: [{ entityId, outDebtsByToken: liveState().outDebtsByToken }] });
  expect(provenDebts.debtors.get(entityId)?.byToken.get(1))
    .toEqual({ cursor: 0n, length: 1n, outstanding: 300n, entries: [{ index: 0, creditor: creditorId, amount: 300n }] });
  await expect(assertEntityOutDebtsMatchAnchor({ ...debtCommon, entities: [{ entityId, outDebtsByToken: undefined }] }))
    .rejects.toThrow('DEBT_ANCHOR_MISMATCH');
  // The creditor's open in-entries match inActiveDebts; a ledger without them does not.
  const creditorLedgers = { entityId: creditorId, outDebtsByToken: creditorState().outDebtsByToken };
  const provenCredits = await assertEntityOutDebtsMatchAnchor({
    ...debtCommon,
    entities: [{ ...creditorLedgers, inDebtsByToken: creditorState().inDebtsByToken }],
  });
  expect(provenCredits.debtors.get(creditorId)?.inActiveDebts).toBe(1n);
  expect(provenCredits.debtors.get(creditorId)?.activeDebts).toBe(0n);
  await expect(assertEntityOutDebtsMatchAnchor({ ...debtCommon, entities: [{ ...creditorLedgers, inDebtsByToken: undefined }] }))
    .rejects.toThrow('DEBT_ANCHOR_IN_ACTIVE_COUNT_MISMATCH');
  // Count-equal in-ledgers whose single entry is not the debtor's stored one.
  const genuineCredit = [...(creditorState().inDebtsByToken?.get(1)?.values() ?? [])];
  expect(genuineCredit.length).toBe(1);
  const forgedCredits = (patch: Partial<(typeof genuineCredit)[number]>) =>
    new Map([[1, new Map(genuineCredit.map(entry => [entry.debtId, { ...entry, ...patch }]))]]);
  for (const patch of [{ remainingAmount: 299n }, { createdDebtIndex: 1 }, { createdSeq: genuineCredit[0]?.createdSeq === 1n ? 2n : 1n }]) {
    await expect(assertEntityOutDebtsMatchAnchor({ ...debtCommon, entities: [{ ...creditorLedgers, inDebtsByToken: forgedCredits(patch) }] }))
      .rejects.toThrow('DEBT_ANCHOR_IN_ENTRY_MISMATCH');
  }

  // One proven-values root per Entity over B1+E1+D+nonces at its own certified
  // block: the fold side equals the storage-only side; dropping any component
  // moves it. The debtor's signed R2R advanced its Depository batch nonce.
  expect(liveState().jBatchState?.entityNonce ?? 0).toBeGreaterThan(0);
  const anchorJurisdiction = {
    chainId: CHAIN_ID,
    depositoryAddress: jAdapter.addresses.depository,
    entityRegistryAddress: jAdapter.addresses.entityRegistry,
  };
  const provenSides = [
    { id: entityId, state: liveState(), inDebtors: [] as string[] },
    { id: creditorId, state: creditorState(), inDebtors: [entityId] },
  ];
  for (const { id, state, inDebtors } of provenSides) {
    const registryAt = state.certifiedBoardState;
    if (!registryAt) throw new Error('WATCHER_PROVEN_VALUES_REGISTRY_MISSING');
    const anchorHash = (await provider.getBlock(registryAt.finalizedJHeight))?.hash;
    if (!anchorHash) throw new Error('WATCHER_PROVEN_VALUES_BLOCK_MISSING');
    expect(anchorHash.toLowerCase()).toBe(registryAt.finalizedJBlockHash.toLowerCase());
    const storageSide = await readEntityProvenValuesFromStorage({
      send: (method, params) => originalSend(method, params),
      jurisdiction: anchorJurisdiction,
      entityId: id,
      blockNumber: registryAt.finalizedJHeight,
      authenticatedBlockHash: anchorHash,
      inDebtorIds: inDebtors,
    });
    const foldSide = buildEntityProvenValuesFromFold(state, anchorJurisdiction, storageSide.tokenCount);
    expect(foldSide).toEqual(storageSide.values);
    const mutants = [
      { ...state, certifiedBoardState: { ...registryAt, boardRegistryRoot: ethers.keccak256(ethers.toUtf8Bytes('forged-registry')) } },
      { ...state, reserves: new Map([[1, 1n]]) },
      { ...state, outDebtsByToken: new Map(), inDebtsByToken: new Map() },
      // A stale batch nonce, and an action nonce the chain never confirmed.
      ...(state.jBatchState ? [{ ...state, jBatchState: { ...state.jBatchState, entityNonce: state.jBatchState.entityNonce - 1 } }] : []),
      {
        ...state,
        entityRegistryActionState: {
          version: 1 as const,
          confirmedNonce: (state.entityRegistryActionState?.confirmedNonce ?? 0n) + 1n,
          generation: state.entityRegistryActionState?.generation ?? 0,
        },
      },
    ];
    for (const mutant of mutants) {
      expect(buildEntityProvenValuesFromFold(mutant, anchorJurisdiction, storageSide.tokenCount).root).not.toBe(storageSide.values.root);
    }
  }
  // Without the fold's debtor hint the storage side cannot enumerate the
  // creditor's in-debt; inActiveDebts stays in the root, so it cannot match.
  const creditorAt = creditorState().certifiedBoardState;
  if (!creditorAt) throw new Error('WATCHER_PROVEN_VALUES_REGISTRY_MISSING');
  const unhinted = await readEntityProvenValuesFromStorage({
    send: (method, params) => originalSend(method, params),
    jurisdiction: anchorJurisdiction,
    entityId: creditorId,
    blockNumber: creditorAt.finalizedJHeight,
    authenticatedBlockHash: creditorAt.finalizedJBlockHash,
    inDebtorIds: [],
  });
  expect(unhinted.values.root).not.toBe(buildEntityProvenValuesFromFold(creditorState(), anchorJurisdiction, unhinted.tokenCount).root);

  // In-runtime: the canonical audit built each Entity's root from the proofs it
  // already read (debtHeight stays at 4 proofs) and checked fold == storage.
  // Every root it reported after the debt equals an independent storage read.
  const reported = watcherProven.map(values => ({ id: values.entityId, height: values.blockNumber, root: values.root }));
  expect(reported.some(entry => entry.id === entityId.toLowerCase() && entry.height === debtHeight)).toBe(true);
  expect(reported.some(entry => entry.id === creditorId.toLowerCase() && entry.height >= debtAt)).toBe(true);
  for (const entry of reported) {
    const block = await provider.getBlock(entry.height);
    if (!block?.hash) throw new Error('WATCHER_PROVEN_VALUES_BLOCK_MISSING');
    const independent = await readEntityProvenValuesFromStorage({
      send: (method, params) => originalSend(method, params),
      jurisdiction: anchorJurisdiction,
      entityId: entry.id,
      blockNumber: entry.height,
      authenticatedBlockHash: block.hash,
      inDebtorIds: entry.id === creditorId.toLowerCase() ? [entityId] : [],
    });
    expect(entry.root).toBe(independent.values.root);
  }

  // A real signed EntityRegistry action on the imported wallet Entity: an
  // external cancel advances entityActionNonces to 1. The fold confirms it and
  // the watcher's proven root (own slot-5 audit) equals an independent read.
  expect(liveState().entityRegistryActionState?.confirmedNonce ?? 0n).toBe(0n);
  const cancelledActionHash = ethers.keccak256(ethers.toUtf8Bytes('nonce-anchor-external-cancel'));
  const cancelDigest = hashCancelEntityRegistryActionHankoPayload(
    { chainId: CHAIN_ID, entityRegistryAddress: jAdapter.addresses.entityRegistry, boardEpoch: 0n },
    { entityNumber: BigInt(entityId), actionNonce: 1n, cancelledActionHash, cancelledActionKind: 0 },
  );
  const cancelledAt = await mined(ep.cancelEntityRegistryAction(BigInt(entityId), cancelledActionHash, 0, buildSingleSignerHanko(
    entityId, cancelDigest, ethers.hexlify(getSignerPrivateKey(env, SIGNER_ID)),
  )));
  for (let attempt = 0; attempt < 10 && Number(liveState().lastFinalizedJHeight) < cancelledAt; attempt += 1) {
    await provider.send('evm_mine', []);
    await processJEvents(env);
  }
  expect(Number(liveState().lastFinalizedJHeight)).toBeGreaterThanOrEqual(cancelledAt);
  expect(liveState().entityRegistryActionState?.confirmedNonce).toBe(1n);
  await provider.send('evm_mine', []);
  await processJEvents(env);
  const actionProven = (jAdapter.getWatcherProvenValues?.() ?? []).find(values => values.entityId === entityId.toLowerCase());
  if (!actionProven) throw new Error('WATCHER_PROVEN_VALUES_ACTION_MISSING');
  expect(actionProven.blockNumber).toBeGreaterThanOrEqual(cancelledAt);
  const actionBlock = await provider.getBlock(actionProven.blockNumber);
  if (!actionBlock?.hash) throw new Error('WATCHER_PROVEN_VALUES_BLOCK_MISSING');
  const actionStorage = await readEntityProvenValuesFromStorage({
    send: (method, params) => originalSend(method, params),
    jurisdiction: anchorJurisdiction,
    entityId,
    blockNumber: actionProven.blockNumber,
    authenticatedBlockHash: actionBlock.hash,
    inDebtorIds: [],
  });
  expect(actionProven.root).toBe(actionStorage.values.root);
  expect(buildEntityProvenValuesFromFold(liveState(), anchorJurisdiction, actionStorage.tokenCount).root).toBe(actionStorage.values.root);
  expect(buildEntityProvenValuesFromFold(
    { ...liveState(), entityRegistryActionState: { version: 1 as const, confirmedNonce: 0n, generation: 0 } },
    anchorJurisdiction,
    actionStorage.tokenCount,
  ).root).not.toBe(actionStorage.values.root);
  expect(jAdapter.isWatching()).toBe(true);

  // A forged finalized root halts the watcher fail-closed before admission.
  const fatal: string[] = [];
  const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    fatal.push(`exit:${code}`);
  }) as typeof process.exit);
  const infrastructure = env.infrastructure as { p2p?: unknown };
  const previousP2p = infrastructure.p2p;
  expect(previousP2p ?? null).toBeNull();
  infrastructure.p2p = { sendDebugEvent: (payload: unknown) => fatal.push(safeStringify(payload)) };
  const forgedRoot = ethers.keccak256(ethers.toUtf8Bytes('forged-board-registry-root'));
  // Entity frames since the import replaced the state object; forge the live one.
  const forgedState = liveState();
  const genuine = forgedState.certifiedBoardState!;
  forgedState.certifiedBoardState = { ...genuine, boardRegistryRoot: forgedRoot };
  try {
    await provider.send('evm_mine', []);
    await jAdapter.pollNow!();
  } finally {
    forgedState.certifiedBoardState = genuine;
    exitSpy.mockRestore();
    infrastructure.p2p = previousP2p;
  }
  expect(fatal).toContain('exit:1');
  expect(fatal.join('\n')).toContain('BOARD_ANCHOR_ROOT_MISMATCH');
  expect(jAdapter.isWatching()).toBe(false);
  expect(auditedRoot).not.toBe(forgedRoot);

  // A second runtime cold-imports only the creditor through its own watcher on
  // the same stack: history delivers the creditor-side DebtCreated and the audit
  // proves the in-count and the entry's creation. A halted watcher stays halted,
  // so each forged ledger gets its own cold runtime.
  type ColdCreditor = ReturnType<typeof followChain> & { adapter: JAdapter; state: () => ReturnType<typeof replicaState> };
  const withColdCreditor = async <T>(run: (cold: ColdCreditor) => Promise<T>): Promise<T> => {
    const coldAdapter = await createJAdapter({
      mode: 'rpc',
      chainId: CHAIN_ID,
      rpcUrl,
      watchPollMs: 100,
      fromReplica: { ...jReplica, entityRegistryDeploymentBlock: jAdapter.entityRegistryDeploymentBlock },
    });
    try {
      const cold = followChain(coldAdapter, ['3']);
      coldAdapter.startWatching(cold.env);
      expect(await importEntity(cold.env, cold.jurisdiction, CREDITOR_SIGNER_ID)).toBe(creditorId);
      await processJEvents(cold.env);
      const coldState = () => replicaState(cold.env, creditorId, CREDITOR_SIGNER_ID);
      expect(Number(coldState().lastFinalizedJHeight)).toBeGreaterThanOrEqual(debtAt);
      expect([...(coldState().inDebtsByToken?.get(1)?.values() ?? [])]
        .map(entry => [entry.direction, entry.debtor, entry.creditor, entry.remainingAmount, entry.createdDebtIndex]))
        .toEqual([['in', entityId, creditorId, 300n, 0]]);
      return await run({ ...cold, adapter: coldAdapter, state: coldState });
    } finally {
      await coldAdapter.stopWatchingAndWait();
      await coldAdapter.close();
    }
  };
  const auditOnce = async (cold: ColdCreditor): Promise<void> => {
    await provider.send('evm_mine', []);
    await processJEvents(cold.env);
  };
  const coldCreditorHalt = (forge: (state: ReturnType<typeof replicaState>) => () => void): Promise<string> =>
    withColdCreditor(async cold => {
      await auditOnce(cold);
      expect(cold.adapter.isWatching()).toBe(true);
      const restore = forge(cold.state());
      const coldFatal = await captureFatalPoll(cold.env, async () => {
        if (!cold.adapter.pollNow) throw new Error('WATCHER_ANCHOR_POLL_NOW_MISSING');
        await provider.send('evm_mine', []);
        await cold.adapter.pollNow();
      }).finally(restore);
      expect(coldFatal).toContain('exit:1');
      expect(cold.adapter.isWatching()).toBe(false);
      return coldFatal.join('\n');
    });
  // A ledger that dropped the in-entry halts it.
  expect(await coldCreditorHalt(state => {
    const genuineIn = state.inDebtsByToken;
    if (!genuineIn) throw new Error('WATCHER_ANCHOR_IN_LEDGER_MISSING');
    delete state.inDebtsByToken;
    return () => { state.inDebtsByToken = genuineIn; };
  })).toContain('DEBT_ANCHOR_IN_ACTIVE_COUNT_MISMATCH');
  // An in-entry naming another creation transaction keeps every storage word,
  // so only the creation proof under the anchored header can refuse it.
  expect(await coldCreditorHalt(state => {
    const bucket = state.inDebtsByToken?.get(1);
    const [debtId, genuine] = [...(bucket?.entries() ?? [])][0] ?? [];
    if (!bucket || !debtId || !genuine) throw new Error('WATCHER_ANCHOR_IN_ENTRY_MISSING');
    bucket.set(debtId, { ...genuine, createdTxHash: ethers.keccak256(ethers.toUtf8Bytes('forged-created-tx')) });
    return () => { bucket.set(debtId, genuine); };
  })).toContain('DEBT_PROVENANCE_TRANSACTION_NOT_IN_BLOCK');
  // Any counterparty can create a debt, so a provider that serves no raw
  // transactions leaves it on history: it contradicts nothing and stops nobody.
  let refusals = 0;
  const servedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    if (!Array.isArray(body) || body[0]?.method !== 'eth_getRawTransactionByBlockHashAndIndex') return servedFetch(input, init);
    refusals += 1;
    return Response.json(body.map(({ id }) => ({
      jsonrpc: '2.0', id, error: { code: -32611, message: 'rejected due to request filter settings' },
    })));
  }) as typeof fetch;
  const refusedExit = spyOn(process, 'exit').mockImplementation((() => undefined) as unknown as typeof process.exit);
  try {
    await withColdCreditor(async cold => {
      await auditOnce(cold);
      expect(cold.adapter.isWatching()).toBe(true);
    });
    expect(refusedExit).not.toHaveBeenCalled();
    // Asked once per open debt, not again on every poll.
    expect(refusals).toBe(1);
  } finally {
    refusedExit.mockRestore();
    globalThis.fetch = servedFetch;
  }
  provider.send = originalSend;
}, 60_000);

type Answer = 'fitting' | 'proof of another state' | 'block not served' | 'block of another fork' | 'broken block';

// A watcher of its own on the same chain. Its node is honest, but may answer from a server that is behind or on another
// fork. The last finalized block of the Entity is not proven yet.
const followThroughUnfitNode = async (run: (node: {
  env: ReturnType<typeof createEmptyEnv>;
  adapter: JAdapter;
  finalized: () => number;
  /** The chain goes on: one more event of the Entity in a new block. */
  nextEvent: () => Promise<unknown>;
  follow: (through: number) => Promise<void>;
  answer: (next: Answer) => void;
  unfit: () => number;
}) => Promise<void>): Promise<void> => {
  const main = adapter!;
  const chain = await createJAdapter({
    mode: 'rpc',
    chainId: CHAIN_ID,
    rpcUrl,
    watchPollMs: 100,
    fromReplica: {
      ...createJReplica(createEmptyEnv(RUNTIME_SEED), JURISDICTION_NAME, main.addresses.depository),
      chainId: CHAIN_ID,
      rpcs: [rpcUrl],
      contracts: { ...main.addresses },
      entityRegistryDeploymentBlock: main.entityRegistryDeploymentBlock,
    },
  });
  const provider = chain.provider as ethers.JsonRpcProvider;
  const send = provider.send.bind(provider);
  let answer: Answer = 'fitting';
  let unfit = 0;
  let asked = 0;
  provider.send = async (method: string, params: unknown[] | Record<string, unknown>) => {
    const [first, second, height] = params as unknown[];
    if (answer === 'proof of another state' && method === 'eth_getProof' && Number(height) === asked) {
      unfit += 1;
      return send(method, [first, second, ethers.toQuantity(Number(height) - 1)]);
    }
    if (answer === 'block not served' && method === 'eth_getBlockByNumber' && Number(first) === asked) {
      unfit += 1;
      return null;
    }
    if ((answer === 'block of another fork' || answer === 'broken block') && method === 'eth_getBlockByNumber' && Number(first) === asked) {
      unfit += 1;
      const other = { ...await send(method, params) as Record<string, unknown>, extraData: '0xf0' };
      return { ...other, hash: answer === 'broken block' ? ethers.id('neither block') : ethereumHeaderHash(other) };
    }
    return send(method, params);
  };
  try {
    const { env, jurisdiction } = followChain(chain, ['2']);
    chain.startWatching(env);
    const entityId = await importEntity(env, jurisdiction, SIGNER_ID);
    await processJEvents(env);
    const finalized = () => Number(replicaState(env, entityId, SIGNER_ID).lastFinalizedJHeight);
    const follow = async (through: number): Promise<void> => {
      for (let round = 0; round < 10 && finalized() < through; round += 1) {
        await chain.pollNow!();
        await commitRuntimeInput(env, { runtimeTxs: [], entityInputs: [] });
      }
      expect(finalized()).toBeGreaterThanOrEqual(through);
    };
    // A block with a transaction, so its state differs from the state of its parent. The poll after the one that
    // finalizes it is the first to prove it.
    const nextEvent = () => main.debugFundReserves(entityId, 1, 1n);
    await nextEvent();
    asked = Number(await send('eth_blockNumber', []));
    await follow(asked);
    await run({
      env,
      adapter: chain,
      finalized,
      nextEvent,
      follow,
      answer: next => { answer = next; },
      unfit: () => unfit,
    });
  } finally {
    await chain.stopWatchingAndWait();
    await chain.close();
  }
};

for (const unfitAnswer of ['proof of another state', 'block not served', 'block of another fork'] as const) {
  test(`a node that answers with a ${unfitAnswer} is asked again, and nothing goes on before the answer fits`, async () => {
    await followThroughUnfitNode(async ({ env, adapter: chain, finalized, nextEvent, follow, answer, unfit }) => {
      const before = finalized();
      answer(unfitAnswer);
      await nextEvent();
      const asked: number[] = [];
      const fatal = await captureFatalPoll(env, async () => {
        for (let poll = 0; poll < 3; poll += 1) {
          const seen = unfit();
          await chain.pollNow!();
          expect(unfit()).toBeGreaterThan(seen);
          asked.push(performance.now());
        }
      });
      expect(fatal.filter(line => line.startsWith('exit:'))).toEqual([]);
      expect(chain.isWatching()).toBe(true);
      expect(finalized()).toBe(before);
      expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(900);
      expect(asked[2]! - asked[1]!).toBeGreaterThanOrEqual(1_900);
      answer('fitting');
      await follow(before + 1);
      expect(chain.isWatching()).toBe(true);
    });
  }, 60_000);
}

test('a block whose bytes do not give its own hash stops the watcher at the first poll', async () => {
  await followThroughUnfitNode(async ({ env, adapter: chain, nextEvent, answer }) => {
    answer('broken block');
    await nextEvent();
    const fatal = await captureFatalPoll(env, () => chain.pollNow!());
    expect(fatal.filter(line => line.startsWith('exit:'))).toEqual(['exit:1']);
    expect(fatal.join('\n')).toContain('STATE_ANCHOR_HEADER_HASH_MISMATCH');
    expect(chain.isWatching()).toBe(false);
  });
}, 60_000);

test('a node whose proof never fits stops the watcher loudly after the sixth poll, not before', async () => {
  await followThroughUnfitNode(async ({ env, adapter: chain, finalized, nextEvent, answer }) => {
    const before = finalized();
    answer('proof of another state');
    await nextEvent();
    // The pauses are measured above; here the clock runs ahead of them.
    const now = performance.now.bind(performance);
    let ahead = 0;
    const clock = spyOn(performance, 'now').mockImplementation(() => now() + ahead);
    try {
      const fatal = await captureFatalPoll(env, async () => {
        for (let poll = 1; poll <= 6; poll += 1) {
          expect(chain.isWatching()).toBe(true);
          await chain.pollNow!();
          ahead += 60_000;
        }
      });
      expect(fatal.filter(line => line.startsWith('exit:'))).toEqual(['exit:1']);
      expect(fatal.join('\n')).toContain('STATE_PROOF_NODE_HASH_MISMATCH');
      expect(chain.isWatching()).toBe(false);
      expect(finalized()).toBe(before);
      await chain.watcherHalted!();
    } finally {
      clock.mockRestore();
    }
  });
}, 60_000);

test('a stopped watcher reads nothing more, and only another RPC brings a new one that follows the chain', async () => {
  await followThroughUnfitNode(async ({ env, adapter: chain, finalized, nextEvent, answer }) => {
    const before = finalized();
    answer('broken block');
    await nextEvent();
    await captureFatalPoll(env, () => chain.pollNow!());
    await chain.watcherHalted!();
    // The Runtime loop starts every watcher that does not run, and a payment polls it. Its node is well again.
    answer('fitting');
    expect(await reconnectJurisdiction(env, JURISDICTION_NAME)).toBe(chain);
    chain.startWatching(env);
    const send = spyOn(chain.provider as ethers.JsonRpcProvider, 'send');
    for (let poll = 0; poll < 3; poll += 1) {
      await chain.pollNow!();
      await commitRuntimeInput(env, { runtimeTxs: [], entityInputs: [] });
    }
    expect(send).not.toHaveBeenCalled();
    expect(finalized()).toBe(before);

    env.state.jReplicas.get(JURISDICTION_NAME)!.entityRegistryDeploymentBlock = adapter!.entityRegistryDeploymentBlock;
    // An owner changes the RPC only while the Runtime stores its frames.
    setScenarioStorageEnabled(env, true);
    await replaceJurisdictionRpc(env, JURISDICTION_NAME, rpcUrl);
    setScenarioStorageEnabled(env, false);
    const next = (await reconnectJurisdiction(env, JURISDICTION_NAME))!;
    try {
      expect(next).not.toBe(chain);
      next.startWatching(env);
      await processJEvents(env);
      expect(finalized()).toBeGreaterThan(before);
      expect(await Promise.race([next.watcherHalted!().then(() => 'halted'), Bun.sleep(50).then(() => 'follows')])).toBe('follows');
    } finally {
      await next.stopWatchingAndWait();
      await next.close();
    }
  });
}, 60_000);
