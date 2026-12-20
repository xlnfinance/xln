import { describe, expect, test } from 'bun:test';
import { applyAccountInput, proposeAccountFrame } from '../../../account/consensus';
import { replaceLocalDisputeDraft } from '../../../account/consensus/dispute/hanko';
import type { AccountConsensusContext } from '../../../account/consensus/context';
import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { createDefaultDelta } from '../../../account/state/delta';
import { MIN_MULTI_CLAIM_HEX_LENGTH, encodeHankoAbi } from '../../../hanko/abi';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { attachHankoWitnessesToState } from '../../../entity/consensus/input/hanko-witness';
import { getEntityAccountForWrite, PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';
import { makeAccount, makeJurisdiction, makeState, openWritableEntityAccounts } from '../../helpers/cross-j';
import type { AccountInput, AccountReplica, AccountTx } from '../../../types/account';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { TsAccountWorkerAuthority, TsAccountWorkerCoordinator } from '../../../runtime/workers/account';
import { tsAccountLogicalShard } from '../../../runtime/workers/account/sharding';
import {
  tsAccountWorkerPoolStats,
  tsAccountWorkerThreadSlot,
} from '../../../runtime/workers/account/coordinator/pool';
import { createWorkerConsensusContext, type TsAccountWorkerState } from '../../../runtime/workers/account/worker-state';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from '../../../account/crypto';
import { encodeBoard, hashBoard } from '../../../entity/factory';
import { signEntityHashes } from '../../../hanko/signing';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { createEmptyEnv } from '../../../runtime';
import { getStaticSwapTokenDimensions, SWAP_LOT_SCALE } from '../../../books/swap/types';
import { projectPortableAccountDoc } from '../../../node/storage/read/projections';

/**
 * L2 parity: the worker-thread Account engine must be byte-identical to the
 * canonical sequential TS transitions (`applyAccountInput` / `proposeAccountFrame`)
 * across all three traffic kinds — inbound AccountInputs (dispute lane,
 * real ECDSA Hanko verified by the same canonical verifier on both sides),
 * local admissions mixing direct payments, HTLC locks, and same-J swap offers
 * — for worker counts 1/2/4/8, with effects restored
 * by original input ordinal and Account state never returned per frame.
 */

const OWNER = `0x${'ff'.repeat(32)}`;
const RUNTIME_SEED = 'ts-worker-parity-seed';
const COUNT = 96;
const WORKER_COUNTS = [1, 2, 4, 8] as const;

const PARITY_JURISDICTION: JReplica = {
  name: 'ts-worker-parity',
  blockNumber: 0n,
  stateRoot: null,
  mempool: [],
  blockDelayMs: 0,
  lastBlockTimestamp: 0,
  position: { x: 0, y: 0, z: 0 },
  chainId: 31_337,
  tokenRegistry: [
    {
      symbol: 'TST',
      name: 'Test Token',
      address: `0x${'77'.repeat(20)}`,
      decimals: 18,
      tokenId: 1,
      tokenType: 0,
      externalTokenId: 1n,
    },
  ],
  contracts: {
    depository: `0x${'dd'.repeat(20)}`,
    entityRegistry: `0x${'ee'.repeat(20)}`,
    account: `0x${'98'.repeat(20)}`,
    clauseEvaluator: `0x${'99'.repeat(20)}`,
  },
};

const signingEnv = createEmptyEnv(RUNTIME_SEED);

/** Co-located owners whose logical workers land on the same pool threads. */
const SHARED_OWNERS = [OWNER, `0x${'ff'.repeat(31)}fe`, `0x${'ff'.repeat(31)}fd`] as const;

/**
 * Deterministic synthetic Account ids spread across many three-nibble shards
 * for local-admission traffic; inbound dispute peers use real board-hash ids.
 */
const syntheticAccountIds = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => {
    const shard = (index * 631) % 4096;
    const prefix = shard.toString(16).padStart(3, '0');
    const suffix = index.toString(16).padStart(61, '0');
    return `0x${prefix}${suffix}`;
  });

/**
 * Each inbound peer Entity id is the canonical single-signer board hash of a
 * deterministically derived signer address, so `signEntityHashes` and the real
 * `verifyHankoForHash` (no stub) accept the same Hanko on both sides.
 */
const peerAccountId = (index: number): string => {
  const signerLabel = `parity-peer-${String(index)}`;
  const address = deriveSignerAddressSync(RUNTIME_SEED, signerLabel).toLowerCase();
  registerSignerKey(signingEnv, address, deriveSignerKeySync(RUNTIME_SEED, signerLabel));
  const boardHash = hashBoard(
    encodeBoard({
      mode: 'proposer-based',
      threshold: 1n,
      validators: [address],
      shares: { [address]: 1n },
    }),
  ).toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(boardHash)) {
    throw new Error(`PARITY_COUNTERPARTY_BOARD_HASH_INVALID:${boardHash}`);
  }
  return boardHash;
};

/** A standalone proof counts only for the committed state's proof body. */
const committedProofBody = (account: AccountReplica): string => buildAccountProofBodyFromJurisdictions(
  { jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]) }, account,
).proofBodyHash;

const INBOUND_COUNT = 32;
const inboundAccountIds = Array.from({ length: INBOUND_COUNT }, (_, index) => peerAccountId(index));

const parityAccount = (accountId: string, disputePeer = false, owner = OWNER): AccountReplica => {
  const account = makeAccount(owner, accountId);
  const tokenTwo = createDefaultDelta(2);
  tokenTwo.leftCreditLimit = 10n ** 30n;
  tokenTwo.rightCreditLimit = 10n ** 30n;
  account.state.deltas = account.state.deltas.updated(2, tokenTwo);
  account.proofHeader = { fromEntity: owner, toEntity: accountId, nextProofNonce: 1 };
  if (disputePeer) {
    // Dispute-lane preconditions, mirroring the canonical monotonicity fixture:
    // fresh proof nonce 5 strictly above jNonce 4, with a live proof body.
    account.state.jNonce = 4;
    const proofBodyHash = committedProofBody(account);
    replaceLocalDisputeDraft(account, {
      hash: createDisputeProofHashWithNonce(account.state, proofBodyHash, account.state.domain, 5, false),
      proofBodyHash,
      nonce: 5,
      proposerIsLeft: false,
    });
    account.proofHeader.nextProofNonce = 6;
  }
  account.currentFrame.accountStateRoot = computeAccountStateRoot(account.state);
  return account;
};

const paymentTx = (accountId: string, amount: bigint, owner = OWNER): AccountTx => ({
  type: 'direct_payment',
  data: {
    tokenId: 1,
    amount,
    route: [accountId],
    fromEntityId: owner,
    toEntityId: accountId,
    deliveryMode: 'direct',
  },
});

const htlcLockTx = (lockIndex: number): AccountTx => {
  const hashlock = `0x${String(lockIndex).padStart(2, '0').repeat(32)}`;
  return {
    type: 'htlc_lock',
    data: {
      lockId: hashlock,
      hashlock,
      timelock: 60_000n,
      revealBeforeHeight: 100,
      amount: 1n,
      tokenId: 1,
    },
  };
};

/** Same-J resting offer, mirroring the canonical swap authorization fixture. */
const swapOfferTx = (offerId: string): AccountTx => ({
  type: 'swap_offer',
  data: {
    offerId,
    giveTokenId: 1,
    ...getStaticSwapTokenDimensions(1, 2),
    giveAmount: 2n * SWAP_LOT_SCALE,
    wantTokenId: 2,
    wantAmount: 2n * SWAP_LOT_SCALE,
    maxFee: 200n,
    minNetReceive: 2n * SWAP_LOT_SCALE - 200n,
  },
});

/** Real inbound peer dispute input: canonical hash + really signed Hanko. */
const inboundDisputeInput = async (accountId: string, index: number): Promise<AccountInput> => {
  const account = parityAccount(accountId, true);
  const proofBodyHash = committedProofBody(account);
  const hash = createDisputeProofHashWithNonce(account.state, proofBodyHash, account.state.domain, 5, true);
  const signerId = deriveSignerAddressSync(RUNTIME_SEED, `parity-peer-${String(index)}`).toLowerCase();
  const hankos = await signEntityHashes(signingEnv, accountId, signerId, [hash]);
  const hanko = hankos[0];
  if (!hanko) throw new Error(`PARITY_PEER_HANKO_MISSING:${accountId}`);
  return {
    kind: 'dispute',
    fromEntityId: accountId,
    toEntityId: OWNER,
    domain: account.state.domain,
    disputeConfig: account.state.disputeConfig,
    watchSeed: account.state.watchSeed,
    disputeHanko: {
      hanko,
      hash,
      proofBodyHash,
      proofNonce: 5,
      proposerIsLeft: true,
    },
  };
};

type EffectRecord = Readonly<{ phase: string; order: number; accountId: string; result: unknown }>;

type SequentialOutcome = Readonly<{
  accountsRoot: string;
  inboundEffects: readonly EffectRecord[];
  outboundEffects: readonly EffectRecord[];
}>;

/** Canonical sequential baseline: the exact transitions the workers must reuse. */
const runSequential = async (
  ids: readonly string[],
  txsByAccount: readonly AccountTx[][],
  inboundIds: readonly string[],
  inboundInputs: readonly AccountInput[],
  owner = OWNER,
): Promise<SequentialOutcome> => {
  const accounts = new Map<string, AccountReplica>();
  const isInbound = new Set(inboundIds);
  for (const accountId of ids) {
    accounts.set(accountId, parityAccount(accountId, isInbound.has(accountId), owner));
  }
  const workerStub = {
    jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    jClaimNodes: new Map(),
    settlementBoardAuthorities: new Map(),
  } as unknown as TsAccountWorkerState;
  const inboundEffects: EffectRecord[] = [];
  const context: AccountConsensusContext = createWorkerConsensusContext(workerStub, 1_000, 0, workerStub.jClaimNodes);
  for (const [order, item] of inboundInputs.entries()) {
    const account = accounts.get(item.fromEntityId);
    if (!account) throw new Error(`PARITY_INBOUND_ACCOUNT_MISSING:${item.fromEntityId}`);
    inboundEffects.push({
      phase: 'inbound',
      order,
      accountId: item.fromEntityId,
      result: await applyAccountInput(context, account, item, {
        entityTimestamp: 1_000,
        finalizedJHeight: 0,
        owningEntityIsHub: false,
        verifyHanko: context.verifyHanko,
      }),
    });
  }
  const outboundEffects: EffectRecord[] = [];
  for (const [order, accountId] of ids.entries()) {
    const account = accounts.get(accountId);
    if (!account) throw new Error(`PARITY_ACCOUNT_MISSING:${accountId}`);
    outboundEffects.push({
      phase: 'outbound-enqueue',
      order,
      accountId,
      result: await applyAccountInput(context, account, { kind: 'enqueue', txs: txsByAccount[order] ?? [] }),
    });
  }
  for (const [order, accountId] of ids.entries()) {
    const account = accounts.get(accountId);
    if (!account) throw new Error(`PARITY_ACCOUNT_MISSING:${accountId}`);
    outboundEffects.push({
      phase: 'outbound-proposal',
      order: ids.length + order,
      accountId,
      result: await proposeAccountFrame(context, account, 1_000, 0),
    });
  }
  const accountsRoot = PersistentEntityAccountMap.fromEntries(
    accounts,
    owner,
    computeEntityAccountValueHash,
  ).rootHash();
  return { accountsRoot, inboundEffects, outboundEffects };
};

const runCoordinator = async (
  ids: readonly string[],
  txsByAccount: readonly AccountTx[][],
  inboundInputs: readonly AccountInput[],
  workers: number,
  owner = OWNER,
) => {
  const isInbound = new Set(inboundInputs.map(input => input.fromEntityId));
  const accounts = new Map(ids.map(accountId => [accountId, parityAccount(accountId, isInbound.has(accountId), owner)]));
  const coordinator = await TsAccountWorkerCoordinator.create({
    ownerEntityId: owner,
    workerCount: workers,
    logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % workers),
    accounts,
    jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
  });
  const inbound = await coordinator.applyAccountInputs({
    frameId: 'parity-frame-1',
    expectedAccountsRoot: coordinator.accountsRoot,
    entityTimestamp: 1_000,
    finalizedJHeight: 0,
    owningEntityIsHub: false,
    inputs: inboundInputs.map(input => ({ accountId: input.fromEntityId, input })),
  });
  if (inbound.postAccounts?.length !== inboundInputs.length) {
    throw new Error(`PARITY_INBOUND_POST_ACCOUNT_ARITY:${inbound.postAccounts?.length ?? -1}:${inboundInputs.length}`);
  }
  if (inbound.accountsRoot !== undefined || inbound.changedSubroots.length !== 0) {
    throw new Error('PARITY_INBOUND_ROOT_WAS_NOT_REQUESTED');
  }
  const outbound = await coordinator.proposeAccountFrames({
    frameId: 'parity-frame-1',
    timestamp: 1_000,
    jHeight: 0,
    envelopeUpdates: [],
    txs: ids.map((accountId, order) => ({ accountId, txs: txsByAccount[order] ?? [] })),
    proposals: ids.map(accountId => ({ accountId })),
  });
  if (outbound.postAccounts?.length !== ids.length) {
    throw new Error(`PARITY_POST_ACCOUNT_ARITY:${outbound.postAccounts?.length ?? -1}:${ids.length}`);
  }
  return { inbound, outbound, coordinator };
};

const digest = (effects: readonly unknown[]): string =>
  computeIntegrityDigest(encodeCanonicalConsensusBytes(effects as unknown[]));

describe('TS Account worker engine parity with canonical sequential transitions', () => {
  const ids = [...syntheticAccountIds(COUNT - INBOUND_COUNT), ...inboundAccountIds];
  const txsByAccount: AccountTx[][] = ids.map((accountId, index) => {
    if (index % 3 === 0) return [paymentTx(accountId, BigInt(index + 1)), htlcLockTx(index)];
    if (index % 3 === 1) {
      const offerId = `parity-offer-${String(index)}`;
      return [swapOfferTx(offerId)];
    }
    return [paymentTx(accountId, BigInt(index + 1))];
  });
  let inboundInputs: AccountInput[] = [];
  const fixtureInboundInputs = async (): Promise<AccountInput[]> => {
    if (inboundInputs.length === 0) inboundInputs = await Promise.all(inboundAccountIds.map(inboundDisputeInput));
    return inboundInputs;
  };

  // Run fail-stop before fixture signing starts crypto workers. Successful
  // pools intentionally live until process exit because terminating a
  // completed Worker crashes Bun 1.4 on macOS.
  test('worker failure is fail-stop and cannot publish a partial root', async () => {
    const validId = `0x000${'1'.repeat(61)}`;
    const missingId = `0x001${'e'.repeat(61)}`;
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 2,
      logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % 2),
      accounts: new Map([[validId, parityAccount(validId)]]),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    const initialRoot = coordinator.accountsRoot;
    await coordinator.applyAccountInputs({
      frameId: 'fail-stop-frame',
      expectedAccountsRoot: coordinator.accountsRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    await expect(
      coordinator.proposeAccountFrames({
        frameId: 'fail-stop-frame',
        timestamp: 1_000,
        jHeight: 0,
        envelopeUpdates: [],
        txs: [
          { accountId: validId, txs: [paymentTx(validId, 1n)] },
          { accountId: missingId, txs: [paymentTx(missingId, 1n)] },
        ],
        proposals: [{ accountId: validId }],
      }),
    ).rejects.toThrow('TS_ACCOUNT_WORKER_COORDINATOR_FATAL');
    expect(coordinator.accountsRoot).toBe(initialRoot);
    await expect(
      coordinator.applyAccountInputs({
        frameId: 'after-fatal',
        expectedAccountsRoot: coordinator.accountsRoot,
        entityTimestamp: 2_000,
        finalizedJHeight: 0,
        owningEntityIsHub: false,
        inputs: [],
      }),
    ).rejects.toThrow('TS_ACCOUNT_WORKER_COORDINATOR_FATAL');
  });

  test('a fatal resident retires its shared thread loudly for every co-resident owner', async () => {
    const [ownerA, ownerB, ownerC] = SHARED_OWNERS;
    expect(new Set(SHARED_OWNERS.map(owner => tsAccountWorkerThreadSlot(owner, 0))).size).toBe(1);
    const validId = `0x000${'2'.repeat(61)}`;
    const missingId = `0x001${'d'.repeat(61)}`;
    const create = (owner: string) => TsAccountWorkerCoordinator.create({
      ownerEntityId: owner,
      workerCount: 1,
      accounts: new Map([[validId, parityAccount(validId, false, owner)]]),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    const frame = (coordinator: TsAccountWorkerCoordinator, owner: string, accountId: string) =>
      coordinator.applyAccountInputs({
        frameId: `shared-fatal-${owner}`,
        expectedAccountsRoot: coordinator.accountsRoot,
        entityTimestamp: 1_000,
        finalizedJHeight: 0,
        owningEntityIsHub: false,
        inputs: [],
      }).then(() => coordinator.proposeAccountFrames({
        frameId: `shared-fatal-${owner}`,
        timestamp: 1_000,
        jHeight: 0,
        envelopeUpdates: [],
        txs: [{ accountId, txs: [paymentTx(accountId, 1n, owner)] }],
        proposals: [],
      }));
    const a = await create(ownerA);
    const b = await create(ownerB);
    const bRoot = b.accountsRoot;
    await expect(frame(a, ownerA, missingId)).rejects.toThrow('TS_ACCOUNT_WORKER_COORDINATOR_FATAL');
    // B's Accounts died with the shared isolate: it must stop, never continue,
    // and its rejection carries A's root cause whichever signal arrived first.
    const bFailure = await frame(b, ownerB, validId).then(() => null, (error: unknown) => error);
    expect(bFailure).toBeInstanceOf(Error);
    expect((bFailure as Error).message).toStartWith('TS_ACCOUNT_WORKER_COORDINATOR_FATAL:');
    expect((bFailure as Error).message).toContain(missingId);
    expect(b.accountsRoot).toBe(bRoot);
    // An owner created afterwards gets a fresh thread in that slot.
    const c = await create(ownerC);
    const result = await frame(c, ownerC, validId);
    expect(result.effects.every(effect => effect.result.ok)).toBeTrue();
  });

  test('fixture mixes inbound peers, payments, HTLC locks, and same-J swap offers', async () => {
    await fixtureInboundInputs();
    expect(new Set(ids.map(tsAccountLogicalShard)).size).toBe(COUNT);
    expect(new Set(ids).size).toBe(COUNT);
    const flat = txsByAccount.flat();
    expect(flat.filter(tx => tx.type === 'direct_payment')).toHaveLength(COUNT - Math.ceil(COUNT / 3));
    expect(flat.filter(tx => tx.type === 'htlc_lock')).toHaveLength(Math.ceil(COUNT / 3));
    expect(flat.filter(tx => tx.type === 'swap_offer')).toHaveLength(Math.floor(COUNT / 3));
    expect(inboundInputs.every(input => input.kind === 'dispute')).toBeTrue();
  });

  test('sequential baseline accepts the real-Hanko inbound dispute inputs', async () => {
    const inputs = await fixtureInboundInputs();
    const baseline = await runSequential(ids, txsByAccount, inboundAccountIds, inputs);
    for (const effect of baseline.inboundEffects) {
      const result = effect.result as { ok: boolean; error?: string };
      if (!result.ok) throw new Error(`PARITY_SEQUENTIAL_INBOUND_REJECTED:${effect.accountId}:${safeText(result)}`);
    }
    expect(baseline.inboundEffects).toHaveLength(INBOUND_COUNT);
  });

  test('worker verifies a registered peer Hanko from compact certified-board context', async () => {
    const accountId = inboundAccountIds[0];
    if (!accountId) throw new Error('certified-board fixture account missing');
    const input = await inboundDisputeInput(accountId, 0);
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 1,
      accounts: new Map([[accountId, parityAccount(accountId, true)]]),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    const counterpartyBoardAuthority = {
      entityId: accountId,
      boardHash: accountId,
      previousBoardHash: `0x${'00'.repeat(32)}`,
      previousBoardValidUntil: 0,
      previousBoardHash2: `0x${'00'.repeat(32)}`,
      previousBoardValidUntil2: 0,
      boardEpoch: 0,
    };
    const inbound = await coordinator.applyAccountInputs({
      frameId: 'certified-board-frame',
      expectedAccountsRoot: coordinator.accountsRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [{ accountId, input, counterpartyBoardAuthority }],
    });
    const result = inbound.effects[0]?.result as { ok: boolean; error?: string } | undefined;
    expect(result?.ok).toBe(true);
    await coordinator.proposeAccountFrames({
      frameId: 'certified-board-frame',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [],
      proposals: [],
    });
  });

  test('worker verifies a nested registered child-entity Hanko via extraCertifiedBoards', async () => {
    const { ethers } = await import('ethers');
    const { encodeSignedHanko } = await import('../../../hanko/codec');
    const { resolveHankoBoardDelays, hashHankoBoardClaim } = await import('../../../hanko/claims');
    const { verifyHankoForHash } = await import('../../../hanko/signing');

    const parentPlaceholder = ethers.zeroPadValue(deriveSignerAddressSync(RUNTIME_SEED, 'nested-parent-0'), 32).toLowerCase() as `0x${string}`;
    const childKey = deriveSignerKeySync(RUNTIME_SEED, 'nested-child-1');
    const childAddress = deriveSignerAddressSync(RUNTIME_SEED, 'nested-child-1');
    const childPlaceholder = ethers.zeroPadValue(childAddress, 32).toLowerCase() as `0x${string}`;
    const childEntityId = `0x${'00'.repeat(31)}0b`;
    const parentEntityId = `0x${'00'.repeat(31)}0a`;
    const delays = resolveHankoBoardDelays();

    const childBoardHash = hashHankoBoardClaim({
      entityId: childEntityId,
      members: [{ entityId: childPlaceholder, weight: 1n }],
      threshold: 1n,
      delays,
    });
    const parentBoardHash = hashHankoBoardClaim({
      entityId: parentEntityId,
      members: [
        { entityId: parentPlaceholder, weight: 1n },
        { entityId: childEntityId as `0x${string}`, weight: 1n },
      ],
      threshold: 1n,
      delays,
    });
    const digestHex = `0x${'77'.repeat(32)}`;
    // The prefilter must admit even two empty ABI claim bodies. Actual Hanko
    // validation below still requires signed, populated claims.
    const empty = [parentEntityId, [], [], 0n, 0n, 0n, 0n] as const;
    expect(encodeHankoAbi([[], '0x', [empty, empty], []]).length).toBe(MIN_MULTI_CLAIM_HEX_LENGTH);
    const nestedHanko = encodeSignedHanko({
      digest: digestHex,
      privateKeys: [ethers.getBytes(childKey)],
      placeholders: [parentPlaceholder],
      claims: [
        { entityId: childEntityId as `0x${string}`, entityIndexes: [1n], weights: [1n], threshold: 1n, ...delays },
        { entityId: parentEntityId as `0x${string}`, entityIndexes: [0n, 2n], weights: [1n, 1n], threshold: 1n, ...delays },
      ],
    });

    const parentBoard = {
      entityId: parentEntityId,
      boardHash: parentBoardHash,
      previousBoardHash: ethers.ZeroHash,
      previousBoardValidUntil: 0,
      previousBoardHash2: ethers.ZeroHash,
      previousBoardValidUntil2: 0,
      boardEpoch: 0,
    };
    const childBoard = {
      entityId: childEntityId,
      boardHash: childBoardHash,
      previousBoardHash: ethers.ZeroHash,
      previousBoardValidUntil: 0,
      previousBoardHash2: ethers.ZeroHash,
      previousBoardValidUntil2: 0,
      boardEpoch: 0,
    };
    const workerStub = {
      accounts: new Map(),
      candidateBaseAccounts: null,
      frameTouchedAccountIds: new Set<string>(),
      workerIndex: 0,
      workerCount: 1,
      ownerEntityId: OWNER,
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
      jClaimNodes: new Map(),
      settlementBoardAuthorities: new Map(),
    } as unknown as TsAccountWorkerState;

    const workerCtx = createWorkerConsensusContext(
      workerStub,
      1_000,
      0,
      new Map(),
      new Map([
        [parentEntityId, parentBoard],
        [childEntityId, childBoard],
      ]),
    );
    const workerRes = await workerCtx.verifyHanko(nestedHanko, digestHex, parentEntityId, {
      registeredBoardHash: parentBoardHash,
      allowPreviousBoard: false,
    });
    const inlineRes = await verifyHankoForHash(nestedHanko, digestHex, parentEntityId, undefined, {
      registeredBoardHash: parentBoardHash,
      certifiedBoardRecord: parentBoard,
      certifiedBoardRecords: new Map([
        [parentEntityId, parentBoard],
        [childEntityId, childBoard],
      ]),
      allowPreviousBoard: false,
    });
    expect(workerRes).toEqual({ valid: true, entityId: parentEntityId });
    expect(workerRes).toEqual(inlineRes);

    const upperNestedHanko = `0X${nestedHanko.slice(2)}`;
    const workerUpperRes = await workerCtx.verifyHanko(upperNestedHanko, digestHex, parentEntityId, {
      registeredBoardHash: parentBoardHash,
      allowPreviousBoard: false,
    });
    expect(workerUpperRes).toEqual({ valid: true, entityId: parentEntityId });
    const { readFileSync } = await import('node:fs');
    const providerSrc = readFileSync('core/runtime/workers/account/provider.ts', 'utf8');
    expect(providerSrc).toContain("!value.startsWith('0x') && !value.startsWith('0X')");
  });

  test('sequential baseline admits the local admission fixtures', async () => {
    const inputs = await fixtureInboundInputs();
    const baseline = await runSequential(ids, txsByAccount, inboundAccountIds, inputs);
    let offers = 0;
    for (const effect of baseline.outboundEffects) {
      if (effect.phase !== 'outbound-enqueue') continue;
      const result = effect.result as { ok: boolean; admittedAccountTxCount?: number };
      if (!result.ok) throw new Error(`PARITY_SEQUENTIAL_REJECTED:${effect.phase}:${effect.accountId}`);
      offers += result.admittedAccountTxCount ?? 0;
    }
    expect(baseline.outboundEffects).toHaveLength(COUNT * 2);
    // Swap offers are canonical Account state, not just mempool noise.
    expect(offers).toBe(txsByAccount.reduce((sum, txs) => sum + txs.length, 0));
  });

  for (const workers of WORKER_COUNTS) {
    test(
      `worker=${workers} matches the sequential baseline byte-for-byte (inbound + outbound)`,
      async () => {
        const inputs = await fixtureInboundInputs();
        const baseline = await runSequential(ids, txsByAccount, inboundAccountIds, inputs);
        const { inbound, outbound } = await runCoordinator(ids, txsByAccount, inputs, workers);
        expect(inbound.effects).toHaveLength(INBOUND_COUNT);
        expect(outbound.effects).toHaveLength(COUNT * 2);
        for (const effect of [...inbound.effects, ...outbound.effects]) {
          if (!effect.result.ok) throw new Error(`PARITY_WORKER_REJECTED:${effect.phase}:${effect.accountId}`);
        }
        // Effects restored by original input ordinal: dense, positional, no
        // rejected placeholders and no cross-worker sorting artifacts.
        expect(outbound.effects.map(effect => effect.order)).toEqual(
          Array.from({ length: COUNT * 2 }, (_, order) => order),
        );
        expect(inbound.effects.map(effect => effect.order)).toEqual(
          Array.from({ length: INBOUND_COUNT }, (_, order) => order),
        );
        expect(digest(inbound.effects)).toBe(digest(baseline.inboundEffects));
        expect(digest(outbound.effects)).toBe(digest(baseline.outboundEffects));
        expect(outbound.accountsRoot).toBe(baseline.accountsRoot);
      },
      workers === 8 ? 30_000 : 5_000,
    );
  }

  test('multiple Accounts in one shard retain dense input order', async () => {
    const sameShardIds = [`0xabc${'f'.repeat(61)}`, `0xabc${'0'.repeat(61)}`, `0xabc${'8'.repeat(61)}`];
    expect(new Set(sameShardIds.map(tsAccountLogicalShard))).toEqual(new Set([0xabc]));
    const sameShardTxs = sameShardIds.map((accountId, index) => [paymentTx(accountId, BigInt(index + 1))]);
    const baseline = await runSequential(sameShardIds, sameShardTxs, [], []);
    const { inbound, outbound } = await runCoordinator(sameShardIds, sameShardTxs, [], 2);
    expect(inbound.effects).toEqual([]);
    expect(outbound.effects.map(effect => effect.accountId)).toEqual([...sameShardIds, ...sameShardIds]);
    expect(digest(outbound.effects)).toBe(digest(baseline.outboundEffects));
    expect(outbound.accountsRoot).toBe(baseline.accountsRoot);
  });

  test('one hot shard plus many cold shards matches w1 and w8', async () => {
    const hotIds = Array.from({ length: 32 }, (_, index) => `0x777${index.toString(16).padStart(61, '0')}`);
    const coldIds = syntheticAccountIds(64).map(
      (accountId, index) => `0x${((index * 61) % 4096).toString(16).padStart(3, '0')}${accountId.slice(5)}`,
    );
    const mixedIds = [...hotIds, ...coldIds];
    expect(mixedIds.filter(accountId => tsAccountLogicalShard(accountId) === 0x777)).toHaveLength(32);
    const mixedTxs = mixedIds.map(accountId => [paymentTx(accountId, 1n)]);
    const w1 = await runCoordinator(mixedIds, mixedTxs, [], 1);
    const w8 = await runCoordinator(mixedIds, mixedTxs, [], 8);
    expect(w8.outbound.accountsRoot).toBe(w1.outbound.accountsRoot);
    expect(digest(w8.outbound.effects)).toBe(digest(w1.outbound.effects));
  }, 30_000);

  for (const workers of [1, 2, 4, 8] as const) {
    test(`w=${workers}: co-located owners sharing one pool match their isolated sequential runs`, async () => {
      const localIds = syntheticAccountIds(COUNT - INBOUND_COUNT);
      // Same Account ids for every owner: identical shards, identical logical
      // workers and identical threads, but owner-specific amounts. Any
      // cross-owner leakage of Accounts, candidates or codec state diverges.
      const traffic = SHARED_OWNERS.map((owner, ownerIndex) => localIds.map((accountId, index) => {
        if (index % 3 === 0) return [paymentTx(accountId, BigInt(index + 1 + ownerIndex), owner), htlcLockTx(index)];
        if (index % 3 === 1) return [swapOfferTx(`shared-${String(ownerIndex)}-${String(index)}`)];
        return [paymentTx(accountId, BigInt((index + 1) * (ownerIndex + 1)), owner)];
      }));
      const baselines = await Promise.all(SHARED_OWNERS.map((owner, ownerIndex) =>
        runSequential(localIds, traffic[ownerIndex] ?? [], [], [], owner)));
      const before = tsAccountWorkerPoolStats();
      const shared = await Promise.all(SHARED_OWNERS.map((owner, ownerIndex) =>
        runCoordinator(localIds, traffic[ownerIndex] ?? [], [], workers, owner)));
      const during = tsAccountWorkerPoolStats();
      expect(during.threads).toBeLessThanOrEqual(during.size);
      expect(during.residents - before.residents).toBe(SHARED_OWNERS.length * workers);
      for (const [ownerIndex, run] of shared.entries()) {
        const baseline = baselines[ownerIndex];
        if (!baseline) throw new Error(`SHARED_POOL_BASELINE_MISSING:${ownerIndex}`);
        expect(run.outbound.effects.map(effect => effect.order)).toEqual(
          Array.from({ length: localIds.length * 2 }, (_, order) => order),
        );
        expect(digest(run.outbound.effects)).toBe(digest(baseline.outboundEffects));
        expect(run.outbound.accountsRoot).toBe(baseline.accountsRoot);
        // Request bytes are measured before postMessage detaches the buffer.
        expect(run.coordinator.initialization.requestBytes).toBeGreaterThan(0);
        expect(run.outbound.ipc.requestBytes).toBeGreaterThan(0);
        expect(run.outbound.workers.every(metric => metric.requestBytes > 0)).toBeTrue();
      }
      expect(new Set(baselines.map(baseline => baseline.accountsRoot)).size).toBe(SHARED_OWNERS.length);
      // Releasing two owners frees only their residents; the survivor's next
      // frame on the same threads still matches its own sequential parent.
      for (const run of shared.slice(1)) run.coordinator.close();
      expect(tsAccountWorkerPoolStats().residents - before.residents).toBe(workers);
      const survivor = shared[0];
      if (!survivor) throw new Error('SHARED_POOL_SURVIVOR_MISSING');
      const secondFrame = async (coordinator: TsAccountWorkerCoordinator) => {
        await coordinator.applyAccountInputs({
          frameId: 'shared-pool-frame-2',
          expectedAccountsRoot: coordinator.accountsRoot,
          entityTimestamp: 2_000,
          finalizedJHeight: 0,
          owningEntityIsHub: false,
          inputs: [],
        });
        const touched = localIds.slice(0, 8);
        return coordinator.proposeAccountFrames({
          frameId: 'shared-pool-frame-2',
          timestamp: 2_000,
          jHeight: 0,
          envelopeUpdates: [],
          txs: touched.map((accountId, index) => ({ accountId, txs: [paymentTx(accountId, BigInt(index + 7))] })),
          proposals: touched.map(accountId => ({ accountId })),
        });
      };
      const shared2 = await secondFrame(survivor.coordinator);
      const alone = await runCoordinator(localIds, traffic[0] ?? [], [], workers, OWNER);
      const alone2 = await secondFrame(alone.coordinator);
      // Frame-1 proposals still await ACK: admissions apply, proposals skip.
      expect(shared2.effects).toHaveLength(8);
      expect(shared2.skippedProposals).toEqual(alone2.skippedProposals);
      expect(shared2.skippedProposals).toHaveLength(8);
      expect(digest(shared2.effects)).toBe(digest(alone2.effects));
      expect(shared2.accountsRoot).toBe(alone2.accountsRoot);
      survivor.coordinator.close();
      alone.coordinator.close();
      expect(tsAccountWorkerPoolStats().residents).toBe(before.residents);
    }, 30_000);
  }

  test('post-commit Account Hankos return to the shard owner without changing its root', async () => {
    const accountId = `0xabc${'1'.repeat(61)}`;
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 2,
      logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % 2),
      accounts: new Map([[accountId, parityAccount(accountId)]]),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    await coordinator.applyAccountInputs({
      frameId: 'hanko-frame',
      expectedAccountsRoot: coordinator.accountsRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    const outbound = await coordinator.proposeAccountFrames({
      frameId: 'hanko-frame',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [{ accountId, txs: [paymentTx(accountId, 1n)] }],
      proposals: [{ accountId }],
    });
    const effect = outbound.effects.find(row => row.phase === 'outbound-proposal');
    if (!effect || !effect.result.ok || effect.result.outcome !== 'proposed') {
      throw new Error('PARITY_POST_COMMIT_HANKO_PROPOSAL_MISSING');
    }
    const hashes = effect.result.hashesToSign ?? [];
    expect(hashes.length).toBeGreaterThan(0);
    const beforeRoot = coordinator.accountsRoot;
    const installed = await coordinator.installCommittedAccountHankos({
      entityHeight: 1,
      rows: [
        {
          accountId,
          hankos: hashes.map((entry, index) => ({
            hash: entry.hash,
            hanko: `0x${String(index + 1)
              .padStart(2, '0')
              .repeat(65)}`,
            type: entry.type,
            entityHeight: 1,
            createdAt: 1_000,
          })),
        },
      ],
    });
    expect(installed).toHaveLength(1);
    expect(installed[0]?.accounts).toBe(1);
    expect(installed[0]?.attached).toBe(hashes.length);
    expect(coordinator.accountsRoot).toBe(beforeRoot);
  });

  test('co-located signer replicas retain their own valid Hanko subset', async () => {
    const accountId = `0xabc${'2'.repeat(61)}`;
    const signerA = `0x${'41'.repeat(20)}`;
    const signerB = `0x${'42'.repeat(20)}`;
    const jurisdiction = makeJurisdiction(PARITY_JURISDICTION.name, PARITY_JURISDICTION.chainId, 'dd', 'ee');
    const env = createEmptyEnv('ts-worker-replica-hanko-isolation');
    env.state.jReplicas.set(PARITY_JURISDICTION.name, PARITY_JURISDICTION);
    const authority = new TsAccountWorkerAuthority(env, 1);
    const stateFor = (signerId: string) => {
      const state = makeState(OWNER, signerId, jurisdiction);
      openWritableEntityAccounts(state).set(accountId, parityAccount(accountId));
      return state;
    };
    const stateA = stateFor(signerA);
    const stateB = stateFor(signerB);

    const prepare = async (state: typeof stateA, ownerSignerId: string, inputIndex: number) => {
      const account = getEntityAccountForWrite(state.accounts, accountId);
      if (!account) throw new Error('PARITY_REPLICA_HANKO_ACCOUNT_MISSING');
      const common = {
        ownerEntityId: OWNER,
        ownerSignerId,
        unsupportedEntityTxTypes: [],
        occurrence: { kind: 'runtime-input' as const, inputIndex },
        deferProposal: false,
      };
      const parentRoot = state.accounts.rootHash();
      await authority.provider.executeAccountInboundBatch({
        ...common,
        expectedAccountsRoot: parentRoot,
        entityState: state,
        entityContext: undefined,
        requests: [],
      });
      const prepared = await authority.provider.executeAccountOutboundBatch({
        ...common,
        entityState: state,
        entityHeight: 1,
        accountForWrite: candidateId => getEntityAccountForWrite(state.accounts, candidateId),
        admissions: [
          {
            account,
            input: { kind: 'enqueue', txs: [paymentTx(accountId, 1n)] },
            entityTimestamp: state.timestamp,
            finalizedJHeight: state.lastFinalizedJHeight,
          },
        ],
        proposals: [
          {
            account,
            timestamp: state.timestamp,
            jHeight: state.lastFinalizedJHeight,
            entityTimestamp: state.timestamp,
            finalizedJHeight: state.lastFinalizedJHeight,
          },
        ],
        envelopeUpdates: [],
        materializeAccountIds: [],
      });
      const proposal = prepared.proposals[0]?.result;
      if (!proposal?.ok || proposal.outcome !== 'proposed') {
        throw new Error('PARITY_REPLICA_HANKO_PROPOSAL_MISSING');
      }
      return proposal.hashesToSign ?? [];
    };

    try {
      const hashesA = await prepare(stateA, signerA, 0);
      const hashesB = await prepare(stateB, signerB, 1);
      expect(hashesB).toEqual(hashesA);
      const install = async (state: typeof stateA, ownerSignerId: string, marker: string) => {
        const hankos = new Map(
          hashesA.map(
            entry =>
              [
                entry.hash,
                {
                  hash: entry.hash,
                  hanko: `0x${marker.repeat(65)}`,
                  type: entry.type,
                  entityHeight: 1,
                  createdAt: state.timestamp,
                },
              ] as const,
          ),
        );
        const root = state.accounts.rootHash();
        attachHankoWitnessesToState(state, hankos, 1, [accountId]);
        expect(state.accounts.rootHash()).toBe(root);
        await authority.provider.installCommittedAccountHankos?.({
          ownerEntityId: OWNER,
          ownerSignerId,
          entityState: state,
          entityHeight: 1,
          touchedAccountIds: [accountId],
          hankos,
        });
        return getEntityAccountForWrite(state.accounts, accountId)?.currentFrameHanko;
      };
      const hankoA = await install(stateA, signerA, 'a1');
      const hankoB = await install(stateB, signerB, 'b2');
      expect(hankoA).not.toBe(hankoB);
    } finally {
      await authority.close();
    }
  });

  test('exact duplicate inbound delivery replays without changing the root', async () => {
    const input = (await fixtureInboundInputs())[0];
    if (!input) throw new Error('PARITY_DUPLICATE_INPUT_MISSING');
    const accountId = input.fromEntityId;
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 4,
      logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % 4),
      accounts: new Map([[accountId, parityAccount(accountId, true)]]),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    const first = await coordinator.applyAccountInputs({
      frameId: 'duplicate-frame-1',
      expectedAccountsRoot: coordinator.accountsRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [{ accountId, input }],
    });
    await coordinator.proposeAccountFrames({
      frameId: 'duplicate-frame-1',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [],
      proposals: [],
    });
    const firstRoot = coordinator.accountsRoot;
    const second = await coordinator.applyAccountInputs({
      frameId: 'duplicate-frame-2',
      expectedAccountsRoot: coordinator.accountsRoot,
      entityTimestamp: 2_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [{ accountId, input }],
    });
    await coordinator.proposeAccountFrames({
      frameId: 'duplicate-frame-2',
      timestamp: 2_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [],
      proposals: [],
    });
    expect(first.effects).toHaveLength(1);
    expect(second.effects).toHaveLength(1);
    expect(coordinator.accountsRoot).toBe(firstRoot);
  });

  test('discarded inbound fitting attempt restores the exact Account parent', async () => {
    const input = (await fixtureInboundInputs())[0];
    if (!input) throw new Error('PARITY_DISCARD_INPUT_MISSING');
    const accountId = input.fromEntityId;
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 2,
      accounts: new Map([[accountId, parityAccount(accountId, true)]]),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    const parentRoot = coordinator.accountsRoot;
    const apply = () =>
      coordinator.applyAccountInputs({
        frameId: 'discarded-fitting-attempt',
        expectedAccountsRoot: parentRoot,
        entityTimestamp: 1_000,
        finalizedJHeight: 0,
        owningEntityIsHub: false,
        inputs: [{ accountId, input }],
      });
    const rejectedAttempt = await apply();
    const prepare = () =>
      coordinator.prepareAccountFrames({
        frameId: 'discarded-fitting-attempt',
        timestamp: 1_000,
        jHeight: 0,
        envelopeUpdates: [],
        txs: [],
        proposals: [],
      });
    const rejectedOutbound = await prepare();
    expect(rejectedOutbound.accountsRoot).not.toBe(parentRoot);
    await coordinator.discardAccountFrame('discarded-fitting-attempt');
    expect(coordinator.accountsRoot).toBe(parentRoot);
    const retry = await apply();
    expect(digest(retry.effects)).toBe(digest(rejectedAttempt.effects));
    const retryOutbound = await prepare();
    expect(retryOutbound.accountsRoot).toBe(rejectedOutbound.accountsRoot);
    await coordinator.finishAccountFrames({
      frameId: 'discarded-fitting-attempt',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [],
      proposals: [],
    });
  });

  test('inbound genesis installs the canonical Account shell on its owning worker', async () => {
    const input = (await fixtureInboundInputs())[0];
    if (!input) throw new Error('PARITY_GENESIS_INPUT_MISSING');
    const accountId = input.fromEntityId;
    const initialAccount = parityAccount(accountId, true);
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 4,
      logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % 4),
      accounts: new Map(),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    const inbound = await coordinator.applyAccountInputs({
      frameId: 'genesis-frame',
      expectedAccountsRoot: coordinator.accountsRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [
        {
          accountId,
          input,
          initialAccount: projectPortableAccountDoc(initialAccount),
        },
      ],
    });
    const outbound = await coordinator.proposeAccountFrames({
      frameId: 'genesis-frame',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [],
      proposals: [],
    });
    const sequential = parityAccount(accountId, true);
    const workerStub = {
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
      jClaimNodes: new Map(),
      settlementBoardAuthorities: new Map(),
    } as unknown as TsAccountWorkerState;
    const context = createWorkerConsensusContext(workerStub, 1_000, 0, workerStub.jClaimNodes);
    const expected = await applyAccountInput(context, sequential, input, {
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      verifyHanko: context.verifyHanko,
    });
    expect(digest(inbound.effects)).toBe(
      digest([
        {
          phase: 'inbound',
          order: 0,
          accountId,
          result: expected,
        },
      ]),
    );
    expect(inbound.postAccounts?.map(row => row.accountId)).toEqual([accountId]);
    expect(outbound.accountsRoot).toBe(
      PersistentEntityAccountMap.fromEntries(
        [[accountId, sequential]],
        OWNER,
        computeEntityAccountValueHash,
      ).rootHash(),
    );
    expect(outbound.postAccounts?.map(row => row.accountId)).toEqual([accountId]);
  });

  test('Entity fitting retry restores the exact expected parent root', async () => {
    const accountId = `0x321${'a'.repeat(61)}`;
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 2,
      logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % 2),
      accounts: new Map([[accountId, parityAccount(accountId)]]),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    const parentRoot = coordinator.accountsRoot;
    await coordinator.applyAccountInputs({
      frameId: 'retry-attempt-1',
      expectedAccountsRoot: parentRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    const abandoned = await coordinator.proposeAccountFrames({
      frameId: 'retry-attempt-1',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [{ accountId, txs: [paymentTx(accountId, 1n)] }],
      proposals: [{ accountId }],
    });
    expect(abandoned.accountsRoot).not.toBe(parentRoot);

    await coordinator.applyAccountInputs({
      frameId: 'retry-attempt-2',
      expectedAccountsRoot: parentRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    const retry = await coordinator.proposeAccountFrames({
      frameId: 'retry-attempt-2',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [{ accountId, txs: [paymentTx(accountId, 2n)] }],
      proposals: [{ accountId }],
    });
    const baseline = await runCoordinator([accountId], [[paymentTx(accountId, 2n)]], [], 1);
    expect(retry.accountsRoot).toBe(baseline.outbound.accountsRoot);
    expect(digest(retry.effects)).toBe(digest(baseline.outbound.effects));
  });

  test.each([1, 4, 8])(
    'local openAccount H=0 shell becomes resident after empty frames with W%i',
    async workerCount => {
      const accountId = `0x456${'b'.repeat(61)}`;
      const shell = parityAccount(accountId);
      const txs = [paymentTx(accountId, 3n)];
      const sequential = parityAccount(accountId);
      const workerStub = {
        jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
        jClaimNodes: new Map(),
        settlementBoardAuthorities: new Map(),
      } as unknown as TsAccountWorkerState;
      const context = createWorkerConsensusContext(workerStub, 1_000, 0, workerStub.jClaimNodes);
      const admission = await applyAccountInput(context, sequential, { kind: 'enqueue', txs });
      const proposal = await proposeAccountFrame(context, sequential, 1_000, 0);

      const coordinator = await TsAccountWorkerCoordinator.create({
        ownerEntityId: OWNER,
        workerCount,
        accounts: new Map(),
        jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
      });
      // A configuration-only Entity frame has no Account work. It must retain
      // the same frame/root lifecycle without starting empty shard workers.
      expect(coordinator.initialization.requestBytes).toBe(0);
      const emptyRoot = coordinator.accountsRoot;
      await coordinator.applyAccountInputs({
        frameId: 'empty-config',
        expectedAccountsRoot: emptyRoot,
        entityTimestamp: 999,
        finalizedJHeight: 0,
        owningEntityIsHub: false,
        inputs: [],
      });
      const empty = await coordinator.proposeAccountFrames({
        frameId: 'empty-config',
        timestamp: 999,
        jHeight: 0,
        envelopeUpdates: [],
        txs: [],
        proposals: [],
      });
      expect(empty.accountsRoot).toBe(emptyRoot);
      expect(empty.effects).toEqual([]);
      expect(empty.workers).toEqual([]);
      await coordinator.applyAccountInputs({
        frameId: 'local-genesis',
        expectedAccountsRoot: coordinator.accountsRoot,
        entityTimestamp: 1_000,
        finalizedJHeight: 0,
        owningEntityIsHub: false,
        inputs: [],
      });
      const outbound = await coordinator.proposeAccountFrames({
        frameId: 'local-genesis',
        timestamp: 1_000,
        jHeight: 0,
        envelopeUpdates: [],
        txs: [{ accountId, txs, initialAccount: projectPortableAccountDoc(shell) }],
        proposals: [{ accountId }],
      });
      expect(digest(outbound.effects)).toBe(
        digest([
          { phase: 'outbound-enqueue', order: 0, accountId, result: admission },
          { phase: 'outbound-proposal', order: 1, accountId, result: proposal },
        ]),
      );
      expect(outbound.accountsRoot).toBe(
        PersistentEntityAccountMap.fromEntries(
          [[accountId, sequential]],
          OWNER,
          computeEntityAccountValueHash,
        ).rootHash(),
      );
    },
  );

  test('next-frame retry restores the accepted post-genesis Account parent', async () => {
    const accountId = `0x457${'c'.repeat(61)}`;
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 2,
      accounts: new Map(),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    await coordinator.applyAccountInputs({
      frameId: 'post-genesis-parent',
      expectedAccountsRoot: coordinator.accountsRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    const genesis = await coordinator.proposeAccountFrames({
      frameId: 'post-genesis-parent',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [
        {
          accountId,
          txs: [paymentTx(accountId, 1n)],
          initialAccount: projectPortableAccountDoc(parityAccount(accountId)),
        },
      ],
      proposals: [],
    });
    const acceptedParentRoot = genesis.accountsRoot;
    if (acceptedParentRoot === undefined) throw new Error('POST_GENESIS_PARENT_ROOT_MISSING');

    const runNextAttempt = async (frameId: string) => {
      await coordinator.applyAccountInputs({
        frameId,
        expectedAccountsRoot: acceptedParentRoot,
        entityTimestamp: 2_000,
        finalizedJHeight: 0,
        owningEntityIsHub: false,
        inputs: [],
      });
      return coordinator.proposeAccountFrames({
        frameId,
        timestamp: 2_000,
        jHeight: 0,
        envelopeUpdates: [
          {
            accountId,
            update: { type: 'setRebalanceSubmittedAt', tokenId: 1, submittedAt: 2_000 },
          },
        ],
        txs: [],
        proposals: [],
      });
    };

    const first = await runNextAttempt('post-genesis-next-first');
    expect(first.accountsRoot).not.toBe(acceptedParentRoot);
    const replay = await runNextAttempt('post-genesis-next-replay');
    expect(replay.accountsRoot).toBe(first.accountsRoot);
    expect(digest(replay.effects)).toBe(digest(first.effects));
  });

  test('outbound returns only touched post-Accounts without a duplicate checkpoint channel', async () => {
    const accounts = new Map(
      ids.map(accountId => [accountId, parityAccount(accountId, inboundAccountIds.includes(accountId))]),
    );
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 2,
      logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % 2),
      accounts,
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    await coordinator.applyAccountInputs({
      frameId: 'parity-checkpoint-1',
      expectedAccountsRoot: coordinator.accountsRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    const normal = await coordinator.proposeAccountFrames({
      frameId: 'parity-checkpoint-1',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: ids.map((accountId, order) => ({ accountId, txs: txsByAccount[order] ?? [] })),
      proposals: ids.map(accountId => ({ accountId })),
    });
    expect(normal.postAccounts?.map(row => row.accountId)).toEqual([...ids].sort());

    await coordinator.applyAccountInputs({
      frameId: 'parity-checkpoint-2',
      expectedAccountsRoot: coordinator.accountsRoot,
      entityTimestamp: 2_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    const idle = await coordinator.proposeAccountFrames({
      frameId: 'parity-checkpoint-2',
      timestamp: 2_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [],
      proposals: [],
    });
    expect(idle.postAccounts).toEqual([]);
    expect(idle.accountsRoot).toBe(normal.accountsRoot);
  });

  test('S2-3: enqueue-only outbound attempt rolled back after finishAccountFrames does not propose twice', async () => {
    const accountId = `0x321${'b'.repeat(61)}`;
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 2,
      logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % 2),
      accounts: new Map([[accountId, parityAccount(accountId)]]),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    const parentRoot = coordinator.accountsRoot;
    await coordinator.applyAccountInputs({
      frameId: 'enqueue-only-abandoned',
      expectedAccountsRoot: parentRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    const enqueueOnly = await coordinator.proposeAccountFrames({
      frameId: 'enqueue-only-abandoned',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [{ accountId, txs: [paymentTx(accountId, 1n)] }],
      proposals: [],
    });
    expect(enqueueOnly.accountsRoot).toBe(parentRoot);

    await coordinator.discardAccountFrame('enqueue-only-abandoned');
    await coordinator.applyAccountInputs({
      frameId: 'enqueue-only-clean',
      expectedAccountsRoot: parentRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    const clean = await coordinator.proposeAccountFrames({
      frameId: 'enqueue-only-clean',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [{ accountId, txs: [paymentTx(accountId, 2n)] }],
      proposals: [{ accountId }],
    });
    const baseline = await runCoordinator([accountId], [[paymentTx(accountId, 2n)]], [], 1);
    expect(clean.accountsRoot).toBe(baseline.outbound.accountsRoot);
    expect(digest(clean.effects)).toBe(digest(baseline.outbound.effects));
  });

  test('S2-3: abandoned root-preserving enqueue-only attempt across different frameIds restores cleanly without double proposal', async () => {
    const accountId = `0x321${'c'.repeat(61)}`;
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 2,
      logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % 2),
      accounts: new Map([[accountId, parityAccount(accountId)]]),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    const parentRoot = coordinator.accountsRoot;
    await coordinator.applyAccountInputs({
      frameId: 'enqueue-view-1',
      expectedAccountsRoot: parentRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    const abandoned = await coordinator.proposeAccountFrames({
      frameId: 'enqueue-view-1',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [{ accountId, txs: [paymentTx(accountId, 1n)] }],
      proposals: [],
    });
    expect(abandoned.accountsRoot).toBe(parentRoot);

    // Next attempt arrives under a different frameId without explicit discardAccountFrame.
    await coordinator.applyAccountInputs({
      frameId: 'enqueue-view-2',
      expectedAccountsRoot: parentRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
    const retried = await coordinator.proposeAccountFrames({
      frameId: 'enqueue-view-2',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [{ accountId, txs: [paymentTx(accountId, 2n)] }],
      proposals: [{ accountId }],
    });
    const baseline = await runCoordinator([accountId], [[paymentTx(accountId, 2n)]], [], 1);
    expect(retried.accountsRoot).toBe(baseline.outbound.accountsRoot);
    expect(digest(retried.effects)).toBe(digest(baseline.outbound.effects));

    // Zero-Hanko commit clears the pending base so subsequent frames start cleanly.
    await coordinator.installCommittedAccountHankos({ entityHeight: 1, rows: [] });
    await coordinator.applyAccountInputs({
      frameId: 'post-zero-hanko-commit',
      expectedAccountsRoot: retried.accountsRoot ?? parentRoot,
      entityTimestamp: 2_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [],
    });
  });

  test('S3-5: inbound genesis creation retries cleanly after uncommitted attempt rollback', async () => {
    const input = (await fixtureInboundInputs())[0];
    if (!input) throw new Error('PARITY_GENESIS_INPUT_MISSING');
    const accountId = input.fromEntityId;
    const initialAccount = projectPortableAccountDoc(parityAccount(accountId, true));
    const coordinator = await TsAccountWorkerCoordinator.create({
      ownerEntityId: OWNER,
      workerCount: 2,
      logicalShardToWorker: Array.from({ length: 4096 }, (_, shardId) => shardId % 2),
      accounts: new Map(),
      jReplicas: new Map([[PARITY_JURISDICTION.name, PARITY_JURISDICTION]]),
    });
    const parentRoot = coordinator.accountsRoot;
    await coordinator.applyAccountInputs({
      frameId: 'genesis-abandoned',
      expectedAccountsRoot: parentRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [{ accountId, input, initialAccount }],
    });
    const abandoned = await coordinator.proposeAccountFrames({
      frameId: 'genesis-abandoned',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [],
      proposals: [],
    });
    expect(abandoned.accountsRoot).not.toBe(parentRoot);

    // Retry directly from parentRoot without explicit discardAccountFrame:
    // decodeInboundPayload must validate initialAccount against candidateBaseAccounts.
    const retriedInbound = await coordinator.applyAccountInputs({
      frameId: 'genesis-retry',
      expectedAccountsRoot: parentRoot,
      entityTimestamp: 1_000,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
      inputs: [{ accountId, input, initialAccount }],
    });
    const retriedOutbound = await coordinator.proposeAccountFrames({
      frameId: 'genesis-retry',
      timestamp: 1_000,
      jHeight: 0,
      envelopeUpdates: [],
      txs: [],
      proposals: [],
    });
    expect(retriedInbound.effects).toHaveLength(1);
    expect(retriedOutbound.accountsRoot).toBe(abandoned.accountsRoot);
  });

  test('Leg3-P1: rejected higher-view proposal cleans worker state so prior P1 commits and H+1 advances without root mismatch', async () => {
    const { applyEntityInput } = await import('../../../entity/consensus');
    const { runAccountAuthorityEntityStage } = await import('../../../entity/consensus/account/execution-stage');
    const { buildEntityLeaderCertificate, buildEntityLeaderVoteBody, hashEntityLeaderVoteBody } =
      await import('../../../entity/consensus/leader');
    const { createEntityFrameHashFromStateRoot } = await import('../../../entity/consensus/frame');
    const { buildEntityBftQC, buildEntityBftVoteBody, computeAuthorityBoardHash, signEntityBftVote } =
      await import('../../../entity/consensus/leader/bft-votes');
    const { createEntityProposalFixture } = await import('../../helpers/entity-proposal-fixture');
    const { createJReplica } = await import('../../../scenarios/harness/boot');
    const {
      applyCertifiedBoardRegistryEvent,
      cacheCertifiedBoardNodes,
      getCertifiedBoardNodeStore,
    } = await import('../../../jurisdiction/machine/board-registry');
    const four = createEntityProposalFixture('ts-worker-leg3-p1', 3n, ['1', '2', '3', '4']);
    const seedNodes = ['1', '2', '3', '4'].map(label => four.createValidator(label));
    const jurisdiction = makeJurisdiction('leg3-p1', 31_337, '77', '88');
    const counterparty = `0x${'ab'.repeat(32)}`;
    const newTarget = `0x${'cd'.repeat(32)}`;
    const makeSeedAccount = () => {
      const account = makeAccount(four.entityId, counterparty, jurisdiction);
      account.state.deltas = account.state.deltas.updated(1, {
        ...createDefaultDelta(1),
        collateral: 1_000n,
        leftCreditLimit: 1_000n,
        rightCreditLimit: 1_000n,
      });
      account.currentFrame.accountStateRoot = computeAccountStateRoot(account.state);
      return account;
    };

    for (const node of seedNodes) {
      node.replica.state.config.jurisdiction = {
        name: jurisdiction.name,
        address: jurisdiction.depositoryAddress,
        chainId: jurisdiction.chainId,
        depositoryAddress: jurisdiction.depositoryAddress,
        entityRegistryAddress: jurisdiction.entityRegistryAddress,
      };
      const boardHash = hashBoard(encodeBoard(node.replica.state.config, node.env));
      for (const boardEvent of [
        {
          type: 'FoundationBootstrapped' as const,
          data: { recipient: node.signerId, boardHash, controlTokenId: '2', dividendTokenId: '3' },
          blockNumber: 1,
          blockHash: `0x${'11'.repeat(32)}`,
          transactionHash: `0x${'21'.repeat(32)}`,
          logIndex: 0,
        },
        {
          type: 'EntityRegistered' as const,
          data: { entityId: four.entityId, entityNumber: BigInt(four.entityId).toString(), boardHash },
          blockNumber: 2,
          blockHash: `0x${'12'.repeat(32)}`,
          transactionHash: `0x${'22'.repeat(32)}`,
          logIndex: 0,
        },
      ]) {
        const regApplied = applyCertifiedBoardRegistryEvent(
          node.replica.state.certifiedBoardState,
          getCertifiedBoardNodeStore(node.env),
          node.replica.state.config.jurisdiction,
          boardEvent,
        );
        cacheCertifiedBoardNodes(node.env, regApplied.newNodes);
        node.replica.state.certifiedBoardState = regApplied.state;
      }
      openWritableEntityAccounts(node.replica.state).set(counterparty, makeSeedAccount());
      const jRep = createJReplica(node.env, jurisdiction.name, jurisdiction.depositoryAddress);
      jRep.chainId = jurisdiction.chainId;
      node.env.state.jReplicas.set(jurisdiction.name, jRep);
    }
    const [p, valB, v3, v4] = seedNodes as [
      typeof seedNodes[number],
      typeof seedNodes[number],
      typeof seedNodes[number],
      typeof seedNodes[number],
    ];
    p.env.scenarioMode = true;
    valB.env.scenarioMode = true;
    const authority = new TsAccountWorkerAuthority(valB.env, 2);
    valB.env.accountAuthorityEntityStageProvider = authority.provider;
    valB.env.accountAuthorityExecutionMode = 'cutover';

    let occurrenceIndex = 0;
    const runValidatorTwo = (input: Parameters<typeof applyEntityInput>[2]) =>
      runAccountAuthorityEntityStage(
        valB.env,
        {
          ownerEntityId: four.entityId,
          ownerSignerId: valB.signerId,
          provider: authority.provider,
          occurrence: { kind: 'runtime-input', inputIndex: occurrenceIndex++ },
          deferProposal: false,
        },
        () => applyEntityInput(valB.env, valB.replica, input),
      );

    try {
      // Proposer (1) prepares view=0 proposal P1 opening a new Account (accountsRoot changes and account is absent in view=1).
      const p1Res = await applyEntityInput(p.env, p.replica, {
        entityId: four.entityId,
        signerId: p.signerId,
        entityTxs: [{
          type: 'openAccount',
          data: {
            targetEntityId: newTarget,
            disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 20 },
            accountDomain: { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress },
            watchSeed: `0x${'55'.repeat(32)}`,
            creditAmount: 5n,
            tokenId: 1,
          },
        }],
      });
      const p1 = p1Res.workingReplica.proposal;
      if (!p1) throw new Error('LEG3_P1_PROPOSAL_MISSING');

      // Validator 2 accepts un-locked P1 (threshold=3, only 2 prepare votes so no lockedQC yet).
      const valBAfterP1 = await runValidatorTwo({
        entityId: four.entityId,
        signerId: valB.signerId,
        proposedFrame: structuredClone(p1),
      });
      valB.replica = valBAfterP1.workingReplica;
      expect(valB.replica.proposal?.hash).toBe(p1.hash);
      expect(valB.replica.lockedQC).toBeUndefined();
      const rootP1 = valB.replica.candidate?.state.accounts.rootHash();
      if (!rootP1) throw new Error('LEG3_P1_ROOT_MISSING');
      expect(await authority.provider.hasMatchingAccountsRoot?.(four.entityId, valB.signerId, rootP1)).toBe(true);

      // Build a certified higher-view timeout (view 0 -> 1) electing valB (validators[1]),
      // then feed tampered proposal at view=1 with bad stateRoot (so replayProposedEntityFrame rejects AFTER applyEntityFrame).
      const timeoutVotesMap = new Map(
        [p, valB, v3].map(node => {
          const body = buildEntityLeaderVoteBody(node.replica.state, {
            activeValidatorId: p.signerId,
            view: 0,
            changedAtHeight: 0,
          });
          const vote = { ...body, voterId: node.signerId, signature: '' };
          vote.signature = signAccountFrame(node.env, node.signerId, hashEntityLeaderVoteBody(vote));
          return [node.signerId, vote] as const;
        }),
      );
      const firstTimeoutVote = timeoutVotesMap.get(p.signerId);
      if (!firstTimeoutVote) throw new Error('LEG3_P1_TIMEOUT_BODY_MISSING');
      const cert = buildEntityLeaderCertificate(firstTimeoutVote, timeoutVotesMap);
      const boardHash = computeAuthorityBoardHash(v3.env, v3.replica.state.config);
      const tamperedHigherView = structuredClone(p1);
      tamperedHigherView.txs = [];
      tamperedHigherView.events = [];
      tamperedHigherView.stateRoot = `0x${'99'.repeat(32)}`;
      tamperedHigherView.entityContext = {
        ...tamperedHigherView.entityContext,
        proposerReplicaId: `${four.entityId}:${cert.nextLeaderId}`,
        proposerSignerId: cert.nextLeaderId,
      };
      tamperedHigherView.hash = createEntityFrameHashFromStateRoot(
        tamperedHigherView.parentFrameHash,
        tamperedHigherView.height,
        tamperedHigherView.timestamp,
        tamperedHigherView.txs,
        tamperedHigherView.events,
        four.entityId,
        tamperedHigherView.stateRoot,
        tamperedHigherView.authorityRoot,
        tamperedHigherView.entityContext,
        tamperedHigherView.jPrefixCertificate,
      );
      const firstHashEntry = tamperedHigherView.hashesToSign?.[0];
      if (!firstHashEntry) throw new Error('LEG3_P1_HASH_MANIFEST_MISSING');
      tamperedHigherView.hashesToSign = [{ ...firstHashEntry, hash: tamperedHigherView.hash }];
      const prepareVoteTimeout = await signEntityBftVote(
        valB.env,
        valB.signerId,
        buildEntityBftVoteBody(
          'prepare',
          four.entityId,
          boardHash,
          tamperedHigherView.parentFrameHash,
          tamperedHigherView.height,
          cert.toView,
          tamperedHigherView.hash,
        ),
      );
      tamperedHigherView.leader = {
        proposerSignerId: cert.nextLeaderId,
        view: cert.toView,
        certificate: cert,
        prepareSignature: prepareVoteTimeout.signature,
      };
      const valBAfterBadView = await runValidatorTwo({
        entityId: four.entityId,
        signerId: valB.signerId,
        proposedFrame: tamperedHigherView,
      });
      expect(valBAfterBadView.outcome).toEqual({ kind: 'rejected', code: 'PROPOSAL_STATE_ROOT_MISMATCH' });
      valB.replica = valBAfterBadView.workingReplica;
      expect(valB.replica.proposal?.hash).toBe(p1.hash);

      // Now quorum commits P1 directly via commitNotification (commitQC + collectedSigs) on valB's preserved
      // candidate execution: valB must re-materialize P1 onto workers cleanly and advance to H=1!
      const commitVotesMap = new Map(
        await Promise.all(
          [p, v3, v4].map(async (node) => {
            const body = buildEntityBftVoteBody('commit', four.entityId, boardHash, p1.parentFrameHash, 1, 0, p1.hash);
            const signed = await signEntityBftVote(node.env, node.signerId, body);
            return [node.signerId, signed.signature] as const;
          }),
        ),
      );
      const commitQC = buildEntityBftQC(
        buildEntityBftVoteBody('commit', four.entityId, boardHash, p1.parentFrameHash, 1, 0, p1.hash),
        commitVotesMap,
      );
      const p1Precommits = new Map(
        [p, valB, v3].map(node => [
          node.signerId,
          (p1.hashesToSign ?? []).map(entry => signAccountFrame(node.env, node.signerId, entry.hash)),
        ] as const),
      );
      const committedP1Frame = {
        ...structuredClone(p1),
        commitQC,
        collectedSigs: p1Precommits,
      };
      const valBCommitted = await runValidatorTwo({
        entityId: four.entityId,
        signerId: valB.signerId,
        proposedFrame: committedP1Frame,
      });
      expect(valBCommitted.outcome).toEqual({ kind: 'committed' });
      valB.replica = valBCommitted.workingReplica;
      expect(valB.replica.state.height).toBe(1);
      expect(await authority.provider.hasMatchingAccountsRoot?.(four.entityId, valB.signerId, rootP1)).toBe(true);
      expect(valB.replica.state.accounts.rootHash()).toBe(rootP1);

      // Height 1 -> 2 with another transaction succeeds on both proposer and worker-backed validator.
      p.replica = (await applyEntityInput(p.env, p.replica, {
        entityId: four.entityId,
        signerId: p.signerId,
        proposedFrame: structuredClone(committedP1Frame),
      })).workingReplica;
      const pH2Res = await applyEntityInput(p.env, p.replica, {
        entityId: four.entityId,
        signerId: p.signerId,
        entityTxs: [{ type: 'chat', data: { from: p.signerId, message: 'height 2' } }],
      });
      const h2Frame = pH2Res.workingReplica.proposal;
      if (!h2Frame) throw new Error('LEG3_P1_H2_MISSING');
      const valBH2 = await runValidatorTwo({
        entityId: four.entityId,
        signerId: valB.signerId,
        proposedFrame: structuredClone(h2Frame),
      });
      expect(valBH2.outcome.kind).toBe('committed');
      expect(valBH2.workingReplica.candidate?.state.accounts.rootHash()).toBe(
        pH2Res.workingReplica.candidate?.state.accounts.rootHash(),
      );
    } finally {
      await authority.close();
    }
  });
});

const safeText = (result: { ok: boolean; error?: string }): string =>
  result.error === undefined ? 'unknown' : String(result.error);
