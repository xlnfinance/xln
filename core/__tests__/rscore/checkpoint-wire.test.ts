import { describe, expect, test } from 'bun:test';

import { computeAccountStateRoot } from '../../account/commitment/state-root';
import { computeFrameHash } from '../../account/consensus/frame/hash';
import { PersistentAccountStateMap } from '../../account/state/persistent-state-map';
import { computeEntityAccountLeafDigest } from '../../entity/consensus/state-root';
import { computeIntegrityDigest } from '../../support/bytes/integrity-checksum';
import type { AccountFrame, AccountState, Delta, HtlcLock, SwapOffer } from '../../types/account';
import type { BilateralRebalanceFeePolicy } from '../../types/finance/rebalance';
import { decodeRscoreAccountRestoreRow } from '../../rscore/checkpoint/checkpoint-restore';
import {
  decodeRscoreCheckpointChanges,
  type RscoreCheckpointToken,
} from '../../rscore/checkpoint/checkpoint-wire';
import { hankoEnvelope } from '../helpers/consensus/hanko-envelope';

const root = Buffer.alloc(32, 0x31);
const signer = Buffer.alloc(32, 0x42);

const LEFT = `0x${'11'.repeat(32)}`;
const RIGHT = `0x${'22'.repeat(32)}`;
const DEPOSITORY = `0x${'44'.repeat(20)}`;
const WATCH_SEED = `0x${'33'.repeat(32)}`;
const bytes = (hex: string): Buffer => Buffer.from(hex.slice(2), 'hex');

const canonicalWire = (value: unknown): unknown[] => {
  if (value === null) return [0];
  if (typeof value === 'boolean') return [1, value ? 1 : 0];
  if (typeof value === 'number') return [2, String(value)];
  if (typeof value === 'bigint') return [3, value.toString()];
  if (typeof value === 'string') return [4, value];
  if (Array.isArray(value)) return [5, value.map(canonicalWire)];
  if (typeof value === 'object') {
    return [8, Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, canonicalWire(entry)])];
  }
  throw new Error(`unsupported test canonical value: ${String(value)}`);
};

const delta: Delta = {
  tokenId: 1,
  collateral: 100n,
  ondelta: 4n,
  offdelta: -3n,
  leftCreditLimit: 10n,
  rightCreditLimit: 11n,
  leftAllowance: 12n,
  rightAllowance: 13n,
  leftHold: 1n,
  rightHold: 2n,
};

const lock: HtlcLock = {
  lockId: `0x${'55'.repeat(32)}`,
  hashlock: `0x${'66'.repeat(32)}`,
  timelock: 1_000n,
  revealBeforeHeight: 20,
  amount: 7n,
  tokenId: 1,
  senderIsLeft: true,
  createdHeight: 2,
  createdTimestamp: 90,
  envelopeHash: `0x${'77'.repeat(32)}`,
};

const offer: SwapOffer = {
  offerId: 'offer-1',
  giveTokenId: 1,
  giveTokenDecimals: 6,
  giveAmount: 20n,
  wantTokenId: 2,
  wantTokenDecimals: 6,
  wantAmount: 30n,
  maxFee: 2n,
  minNetReceive: 28n,
  priceTicks: 1_500n,
  timeInForce: 0,
  makerIsLeft: true,
  createdHeight: 2,
  quantizedGive: 20n,
  quantizedWant: 30n,
};

const policy: BilateralRebalanceFeePolicy = {
  left: { policyVersion: 1, baseFee: 2n, liquidityFeeBps: 50n, gasFee: 3n, updatedAt: 88, noticePeriodSeconds: 2, effectiveAt: 88 },
};

const deltaWire = (value: Delta): unknown[] => [
  value.tokenId,
  value.collateral.toString(),
  value.ondelta.toString(),
  value.offdelta.toString(),
  value.leftCreditLimit.toString(),
  value.rightCreditLimit.toString(),
  value.leftAllowance.toString(),
  value.rightAllowance.toString(),
  value.leftHold.toString(),
  value.rightHold.toString(),
];

const restoreFixture = (
  liveJNonce = 4,
  frameJNonce = liveJNonce,
  settlementWorkspace?: AccountState['settlementWorkspace'],
): { row: unknown[]; stateRoot: string; leaf: string; frameHash: string } => {
  const deltas = PersistentAccountStateMap.fromEntries('deltas', [[delta.tokenId, delta]]);
  const locks = PersistentAccountStateMap.fromEntries('locks', [[lock.lockId, lock]]);
  const lendingIntents = PersistentAccountStateMap.fromEntries('lendingIntents', [['intent-1', 'fund' as const]]);
  const swapOffers = PersistentAccountStateMap.fromEntries('swapOffers', [[offer.offerId, offer]]);
  const rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', [[1, policy]]);
  const empty = <K extends number | string, V>(
    namespace: Parameters<typeof PersistentAccountStateMap.empty<K, V>>[0],
  ) => PersistentAccountStateMap.empty<K, V>(namespace);
  const claim = { claimedByLeft: true, jBlockHash: `0x${'b1'.repeat(32)}`, eventsHash: `0x${'e1'.repeat(32)}` };
  const pendingJClaims = PersistentAccountStateMap.fromEntries('pendingJClaims', [[9, claim]]);
  const state: AccountState = {
    ...(settlementWorkspace ? { settlementWorkspace } : {}),
    leftEntity: LEFT,
    rightEntity: RIGHT,
    domain: { chainId: 1, depositoryAddress: DEPOSITORY },
    watchSeed: WATCH_SEED,
    deltas,
    locks,
    swapOffers,
    lendingIntents,
    pendingJClaims,
    lastFinalizedJHeight: 5,
    disputeConfig: { leftResponseSeconds: 60, rightResponseSeconds: 120 },
    jNonce: liveJNonce,
    requestedRebalance: empty('requestedRebalance'),
    requestedRebalanceFeeState: empty('requestedRebalanceFeeState'),
    rebalanceFeePolicies,
  };
  const stateRoot = computeAccountStateRoot(state);
  const frameStateRoot = computeAccountStateRoot({ ...state, jNonce: frameJNonce });
  const frame: AccountFrame = {
    height: 3,
    timestamp: 100,
    jHeight: 5,
    accountTxs: [],
    prevFrameHash: `0x${'aa'.repeat(32)}`,
    accountStateRoot: frameStateRoot,
    stateHash: '',
  };
  frame.stateHash = computeFrameHash(frame);
  const peerHanko = '0x010203';
  const ackHanko = '0x040506';
  const leaf = computeEntityAccountLeafDigest({
    status: 'active',
    publicPinned: true,
    currentHeight: frame.height,
    currentFrameHash: frame.stateHash,
    proofHeader: { fromEntity: LEFT, toEntity: RIGHT, nextProofNonce: 7 },
    counterpartyFrameHanko: computeIntegrityDigest(new TextEncoder().encode(peerHanko)),
    accountStateRoot: stateRoot,
  });
  const frameWire = [
    frame.height,
    frame.timestamp,
    frame.jHeight,
    [],
    frame.prevFrameHash,
    bytes(frame.accountStateRoot),
  ];
  const emptyRoot = bytes(empty('pulls').rootHash());
  const header = [
    bytes(LEFT),
    'h1-hub',
    [1, bytes(DEPOSITORY), bytes(LEFT), bytes(RIGHT), bytes(WATCH_SEED)],
    [60, 120],
    liveJNonce,
    5,
    [
      emptyRoot,
      bytes(empty('subcontracts').rootHash()),
      bytes(empty('requestedRebalance').rootHash()),
      bytes(empty('requestedRebalanceFeeState').rootHash()),
      bytes(pendingJClaims.rootHash()),
    ],
    [canonicalWire({ status: 'active', publicPinned: true }), [], [], []],
    null,
    settlementWorkspace ? canonicalWire(settlementWorkspace) : null,
  ];
  const row = [
    bytes(RIGHT),
    bytes(leaf),
    header,
    [deltaWire(delta)],
    [
      [
        lock.lockId,
        bytes(lock.hashlock),
        lock.timelock.toString(),
        lock.revealBeforeHeight,
        lock.amount.toString(),
        lock.tokenId,
        0,
        lock.createdHeight,
        lock.createdTimestamp,
        bytes(lock.envelopeHash!),
      ],
    ],
    [['intent-1', 0]],
    [
      [
        offer.offerId,
        offer.giveTokenId,
        offer.giveTokenDecimals,
        offer.giveAmount.toString(),
        offer.wantTokenId,
        offer.wantTokenDecimals,
        offer.wantAmount.toString(),
        offer.maxFee.toString(),
        offer.minNetReceive.toString(),
        offer.priceTicks!.toString(),
        offer.timeInForce,
        0,
        offer.createdHeight,
        offer.quantizedGive.toString(),
        offer.quantizedWant.toString(),
        offer.crossJurisdiction === undefined
          ? null
          : canonicalWire(offer.crossJurisdiction),
      ],
    ],
    [[1, [[1, '2', '50', '3', 88, 2, 88, null], null]]],
    [],
    [],
    [],
    [[9, [1, bytes(claim.jBlockHash), bytes(claim.eventsHash)]]],
    [
      [],
      [frameWire, bytes(frame.stateHash)],
      null,
      0,
      null,
      Buffer.from([1, 2, 3]),
      Buffer.from([4]),
      [frame.height, bytes(frame.stateHash), bytes(ackHanko), null],
      null,
      7,
      null,
    ],
  ];
  row.push([]);
  return { row, stateRoot, leaf, frameHash: frame.stateHash };
};

const token = (
  baseRevision: number,
  revision: number,
  accountsRoot: Uint8Array = root,
  accountCount = 1,
): RscoreCheckpointToken => [baseRevision, revision, accountsRoot, signer, accountCount];

describe('rscore checkpoint wire', () => {
  test('materializes and verifies one exact restore row without inventing carried bodies', () => {
    const fixture = restoreFixture();
    const decoded = decodeRscoreAccountRestoreRow(fixture.row);
    expect(decoded.accountStateRoot).toBe(fixture.stateRoot);
    expect(decoded.entityAccountLeaf).toBe(fixture.leaf);
    expect(decoded.consensus.currentFrame?.stateHash).toBe(fixture.frameHash);
    expect(decoded.consensus.rollbackCount).toBe(0);
    expect(decoded.consensus.lastRollbackFrameHash).toBeUndefined();
    expect(decoded.consensus.lastOutboundAck).toEqual({
      height: 3,
      frameHash: fixture.frameHash,
      frameHanko: '0x040506',
    });
    expect(decoded.stateSeed.deltas.get(1)).toEqual(delta);
    expect(decoded.stateSeed.locks.get(lock.lockId)).toEqual(lock);
    expect(decoded.stateSeed.lendingIntents.get('intent-1')).toBe('fund');
    expect(decoded.stateSeed.swapOffers.get(offer.offerId)).toEqual(offer);
    expect(decoded.stateSeed.rebalanceFeePolicies.get(1)).toEqual(policy);
    expect(decoded.rootOnlyCarriedSections).toEqual([]);
  });

  test('binds post-finality live state to the Entity leaf while retaining its historical frame', () => {
    const fixture = restoreFixture(8, 4);
    const decoded = decodeRscoreAccountRestoreRow(fixture.row);

    expect(decoded.accountStateRoot).toBe(fixture.stateRoot);
    expect(decoded.consensus.currentFrame?.accountStateRoot).not.toBe(fixture.stateRoot);
    expect(decoded.entityAccountLeaf).toBe(fixture.leaf);

    fixture.row[1] = Buffer.alloc(32, 0xdd);
    expect(() => decodeRscoreAccountRestoreRow(fixture.row)).toThrow('ACCOUNT_LEAF_MISMATCH');
  });

  test('keeps exact ACK Hanko bytes outside the compact Entity leaf binding', () => {
    const first = restoreFixture();
    const firstDecoded = decodeRscoreAccountRestoreRow(first.row);
    const second = restoreFixture();
    const consensus = second.row[12] as unknown[];
    const ack = consensus[7] as unknown[];
    ack[2] = Buffer.from([0x09, 0x08, 0x07, 0x06]);
    const secondDecoded = decodeRscoreAccountRestoreRow(second.row);

    expect(firstDecoded.entityAccountLeaf).toBe(secondDecoded.entityAccountLeaf);
    expect(firstDecoded.consensus.lastOutboundAck?.frameHanko).toBe('0x040506');
    expect(secondDecoded.consensus.lastOutboundAck?.frameHanko).toBe('0x09080706');

    const oldShape = restoreFixture().row;
    const oldConsensus = oldShape[12] as unknown[];
    const oldAck = oldConsensus[7] as unknown[];
    oldConsensus[7] = [oldAck[0], oldAck[1], oldAck[3]];
    expect(() => decodeRscoreAccountRestoreRow(oldShape)).toThrow(
      'RSCORE_CHECKPOINT_RESTORE_LAST_OUTBOUND_ACK_ARITY',
    );
  });

  test('filters Rust checkpoint coordination fields without dropping their recovery payload', () => {
    const fixture = restoreFixture();
    const envelope = (fixture.row[2] as unknown[])[7] as unknown[];
    envelope[0] = canonicalWire({
      status: 'active',
      publicPinned: true,
      rollbackCount: 3,
      lastRollbackFrameHash: `0x${'91'.repeat(32)}`,
      pendingFrameHash: `0x${'92'.repeat(32)}`,
      pendingAccountInput: { kind: 'ack_frame' },
      lastOutboundAckFrame: { height: 3 },
    });

    const decoded = decodeRscoreAccountRestoreRow(fixture.row);
    expect(decoded.entityAccountLeaf).toBe(fixture.leaf);
    expect(decoded.stateSeed.envelope?.fields).toMatchObject({
      rollbackCount: 3,
      pendingAccountInput: { kind: 'ack_frame' },
      lastOutboundAckFrame: { height: 3 },
    });
  });

  test('rejects corrupt frame, state-root and Entity-leaf commitments', () => {
    const badFrame = restoreFixture().row;
    ((badFrame[12] as unknown[])[1] as unknown[])[1] = Buffer.alloc(32, 0xff);
    expect(() => decodeRscoreAccountRestoreRow(badFrame)).toThrow('CURRENT_FRAME_HASH_MISMATCH');

    const badRoot = restoreFixture().row;
    ((badRoot[2] as unknown[])[6] as unknown[])[0] = Buffer.alloc(32, 0xee);
    expect(() => decodeRscoreAccountRestoreRow(badRoot)).toThrow('PULL_BODY_ROOT_MISMATCH');

    const badLeaf = restoreFixture().row;
    badLeaf[1] = Buffer.alloc(32, 0xdd);
    expect(() => decodeRscoreAccountRestoreRow(badLeaf)).toThrow('ACCOUNT_LEAF_MISMATCH');
  });

  test('rejects a non-canonical carried envelope instead of normalizing it', () => {
    const fixture = restoreFixture().row;
    const envelope = (fixture[2] as unknown[])[7] as unknown[];
    envelope[0] = [
      8,
      [
        ['status', [4, 'active']],
        ['status', [4, 'disputed']],
      ],
    ];
    expect(() => decodeRscoreAccountRestoreRow(fixture)).toThrow('OBJECT_DUPLICATE');
  });

  test('rejects a checkpoint that regresses its durable revision', () => {
    expect(() => decodeRscoreCheckpointChanges([token(10, 9), token(9, 9), [], []])).toThrow(
      'RSCORE_CHECKPOINT_TOKEN_RELATION',
    );

    expect(() => decodeRscoreCheckpointChanges([token(10, 10), token(10, 10), [], []])).not.toThrow();
  });

});

const unsignedWorkspace = {
  workspaceHash: `0x${'77'.repeat(32)}`, ops: [{ type: 'forgive', leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 1n }],
  lastModifiedByLeft: true, status: 'awaiting_counterparty', revision: 1, createdAt: 1, lastUpdatedAt: 1, executorIsLeft: true,
} satisfies NonNullable<AccountState['settlementWorkspace']>;
const readyWorkspace = {
  ...unsignedWorkspace, status: 'ready_to_submit', rightHanko: hankoEnvelope('12'), nonceAtSign: 1, settlementHash: `0x${'78'.repeat(32)}`,
  compiledDiffs: [], compiledForgiveDebts: [],
  postSettlementDisputeProof: {
    disputeHash: `0x${'79'.repeat(32)}`, proofBodyHash: `0x${'7a'.repeat(32)}`, nonce: 2, proposerIsLeft: true,
    leftHanko: hankoEnvelope('34'), rightHanko: hankoEnvelope('56'),
  },
} satisfies NonNullable<AccountState['settlementWorkspace']>;

for (const workspace of [unsignedWorkspace, readyWorkspace]) {
  test(`checkpoint restores the canonical Account leaf with ${workspace.status} settlement`, () => {
    const fixture = restoreFixture(4, 4, workspace);
    const decoded = decodeRscoreAccountRestoreRow(fixture.row);
    expect(decoded.accountStateRoot).toBe(fixture.stateRoot);
    expect(decoded.entityAccountLeaf).toBe(fixture.leaf);
    expect(decoded.stateSeed.settlementWorkspace).toEqual(workspace);
    const changed = restoreFixture(4, 4, { ...workspace, revision: 2 });
    expect(changed.stateRoot).not.toBe(fixture.stateRoot);
  });
}

test('checkpoint refuses a settlement that no command can produce', () => {
  const unsignedReady = restoreFixture(4, 4, { ...unsignedWorkspace, status: 'ready_to_submit' });
  expect(() => decodeRscoreAccountRestoreRow(unsignedReady.row)).toThrow('RESTORE_SETTLEMENT_WORKSPACE_PHASE_INVALID');
});
