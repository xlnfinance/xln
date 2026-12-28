import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { expect, test } from 'bun:test';
import { readEntityFrameEventMessages } from '../../../entity/frame-events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { applyEntityTx } from '../../../entity/tx/apply';
import { handleMintReserves } from '../../../entity/tx/handlers/j-batch/mint-reserves';
import { handleR2R } from '../../../entity/tx/handlers/j-batch/moves/r2r';
import { getReserveCandidateIssue } from '../../../entity/tx/handlers/j-batch/j-batch-reserve-admission';
import { cloneJBatch, createEmptyBatch, initJBatch, simulateDraftBatchReserveAvailability } from '../../../jurisdiction/machine/batch';
import { compactEntityCoreForRemote } from '../../../node/api/runtime-adapter/read/compact-view';
import { createEmptyEnv } from '../../../runtime';
import { hydrateEntityStateFromStorage } from '../../../node/storage/read/hydration';
import { projectEntityCoreDoc } from '../../../node/storage/read/projections';
import type { DebtEntry } from '../../../types/finance/debt';
import type { EntityState } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import type { EntityTx } from '../../../types/entity-tx';
import { emptyEntityAccountMap } from '../../helpers/entity-account-map';

const entityId = `0x${'aa'.repeat(32)}`;
const counterpartyId = `0x${'bb'.repeat(32)}`;

const makeEntityState = (): EntityState => ({
  entityId,
  entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
  height: 0,
  timestamp: 123,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    validators: ['signer'],
    shares: { signer: 1n },
    threshold: 1n,
  },
  reserves: new Map([[1, 100n]]),
  accounts: emptyEntityAccountMap(entityId),
  deferredAccountProposals: new Map(),
  lastFinalizedJHeight: 0,
  profile: {
    name: 'JBatch Test Entity',
    isHub: false,
    avatar: '',
    bio: '',
    website: '',
  },
  paybook: { entries: new Map(), feesEarned: 0n },
  swapTradingPairs: [],
});

test('entity j-batch operation handler state transitions are unchanged', async () => {
  const r2rTx = {
    type: 'r2r',
    data: { toEntityId: counterpartyId, tokenId: 1, amount: 10n },
  } satisfies EntityTx;
  const r2rResult = await handleR2R(createEntityFrameCandidateState(makeEntityState()), r2rTx);
  expect(r2rResult.newState.jBatchState?.batch.reserveToReserve).toEqual([{
    receivingEntity: counterpartyId,
    tokenId: 1,
    amount: 10n,
  }]);

  const mintTx = { type: 'mintReserves', data: { tokenId: 1, amount: 5n } } satisfies EntityTx;
  const mintResult = await handleMintReserves(createEntityFrameCandidateState(makeEntityState()), mintTx, {} as RuntimeReplica);
  expect(mintResult.jOutputs).toEqual([]);
  expect(readEntityFrameEventMessages(mintResult.newState).at(-1)).toContain('Jurisdiction unavailable for mint');
  // Rust refuses a negative mint while it decodes the command, so no event may be signed for one here.
  const negativeMint = { type: 'mintReserves', data: { tokenId: 1, amount: -1n } } satisfies EntityTx;
  await expect((async () => handleMintReserves(createEntityFrameCandidateState(makeEntityState()), negativeMint, {} as RuntimeReplica))())
    .rejects.toThrow('MINT_RESERVES_AMOUNT_NEGATIVE:-1');
});

function makeDebtorState(): EntityState {
  const state = makeEntityState();
  const debt = {
    debtId: `${entityId}:1:0:1:0x01`,
    tokenId: 1,
    debtor: entityId,
    creditor: counterpartyId,
    counterparty: counterpartyId,
    direction: 'out',
    createdAmount: 50n,
    paidAmount: 0n,
    remainingAmount: 50n,
    createdDebtIndex: 0,
    currentDebtIndex: 0,
    status: 'open',
    createdAtBlock: 1,
    createdSeq: 1n,
    createdTxHash: `0x${'01'.repeat(32)}`,
    lastUpdatedBlock: 1,
    lastUpdatedTxHash: `0x${'01'.repeat(32)}`,
    lastEventType: 'DebtCreated',
  } satisfies DebtEntry;
  state.outDebtsByToken = new Map([[1, new Map([[debt.debtId, debt]])]]);
  return state;
}

test('r2r admission treats open debt as senior to reserve', async () => {
  const state = makeDebtorState();
  const tx = {
    type: 'r2r',
    data: { toEntityId: counterpartyId, tokenId: 1, amount: 60n },
  } satisfies EntityTx;

  await expect((async () => handleR2R(createEntityFrameCandidateState(state), tx))()).rejects.toThrow(
    'Insufficient spendable reserve: have 50, need 60 token 1',
  );
});

test('restored draft admits a withdrawal after signed forgiveness and rejects an earlier R2R', () => {
  const state = makeDebtorState();
  state.jBatchState = initJBatch();
  state.jBatchState.batch.settlements.push({
    leftEntity: entityId, rightEntity: counterpartyId, diffs: [], nonce: 1, sig: '0x1234',
    forgiveDebts: [{ leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 1n }],
  });
  const restored = hydrateEntityStateFromStorage({
    core: projectEntityCoreDoc(state), accounts: new Map(), books: new Map(),
  });
  const candidate = { receivingEntity: counterpartyId, tokenId: 1, amount: 100n };
  expect(getReserveCandidateIssue(restored, { ...candidate, type: 'reserveToExternalToken' })).toBeNull();
  expect(getReserveCandidateIssue(restored, { ...candidate, type: 'reserveToReserve' }))
    .toMatchObject({ opType: 'settlement', unresolvedDebtIndex: 0 });
  expect(restored.outDebtsByToken).toEqual(state.outDebtsByToken);
  expect(restored.jBatchState?.batch).toEqual(state.jBatchState.batch);
});

test('a funded transfer reports the invalidated debt slot instead of a fictitious shortfall', async () => {
  const state = makeDebtorState();
  state.reserves.set(1, 500n);
  state.jBatchState = initJBatch();
  state.jBatchState.batch.settlements.push({
    leftEntity: entityId, rightEntity: counterpartyId, diffs: [], nonce: 1, sig: '0x1234',
    forgiveDebts: [{ leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 1n }],
  });
  await expect((async () => handleR2R(createEntityFrameCandidateState(state), {
    type: 'r2r',
    data: { toEntityId: counterpartyId, tokenId: 1, amount: 100n },
  }))()).rejects.toThrow('Settlement 0 cannot forgive debt 0 for token 1');
  expect(state.jBatchState.batch.reserveToReserve).toEqual([]);
  expect(state.reserves.get(1)).toBe(500n);
});

test('compact reserve preview retains all 51 and 64 collateral pairs through the contract limit', () => {
  const state = makeEntityState();
  state.jBatchState = initJBatch();
  for (const count of [51, 64]) {
    const pairs = Array.from({ length: count }, (_, i) => ({
      entity: `0x${(i + 1).toString(16).padStart(64, '0')}`, amount: 1n,
    }));
    state.jBatchState.batch.reserveToCollateral = [{ receivingEntity: entityId, tokenId: 1, pairs }];
    // A batch that is signed and waits is in the draft no more, and the wallet still shows it.
    state.jBatchState.recoveryBatches = [cloneJBatch(state.jBatchState.batch)];
    const compact = compactEntityCoreForRemote(projectEntityCoreDoc(state));
    const batch = compact.jBatchState?.batch;
    expect(batch?.reserveToCollateral[0]?.pairs).toEqual(pairs);
    expect(compact.jBatchState?.recoveryBatches?.[0]?.reserveToCollateral[0]?.pairs).toEqual(pairs);
    const projected = simulateDraftBatchReserveAvailability(entityId, state.reserves, batch, new Map());
    expect(projected.reservesByToken.get(1)).toBe(100n - BigInt(count));
  }
});

test('the wallet sees the last withdrawn batch only when a person approved its price', () => {
  const state = makeEntityState();
  state.jBatchState = initJBatch();
  const signed = { batch: cloneJBatch(state.jBatchState.batch), batchHash: '0x01', encodedBatch: '0x02', entityNonce: 1, firstSubmittedAt: 1, lastSubmittedAt: 1, submitAttempts: 1 };
  const seen = (): unknown => compactEntityCoreForRemote(projectEntityCoreDoc(state)).jBatchState?.supersededBatches?.map(batch => batch.feeOverrides);
  state.jBatchState.supersededBatches = [signed];
  expect(seen()).toBeUndefined();
  state.jBatchState.supersededBatches = [signed, { ...signed, batchHash: '0x03', feeOverrides: { maxFeePerGasWei: '30' } }];
  expect(seen()).toEqual([{ maxFeePerGasWei: '30' }]);
});

test('removed retired settlement commands cannot mutate the jurisdiction batch', async () => {
  const entityTxSource = readFileSync(join(process.cwd(), 'core/types/entity-tx.ts'), 'utf8');
  const dispatcherSource = readFileSync(join(process.cwd(), 'core/entity/tx/apply.ts'), 'utf8');
  expect(entityTxSource).not.toContain("type: 'createSettlement'");
  expect(entityTxSource).not.toContain("type: 'settleDiffs'");
  expect(dispatcherSource).not.toContain('createSettlement:');
  expect(dispatcherSource).not.toContain('settleDiffs:');

  for (const type of ['createSettlement', 'settleDiffs'] as const) {
    const state = makeEntityState();
    state.jBatchState = initJBatch();
    const before = cloneJBatch(state.jBatchState.batch);
    const retiredTx = {
      type,
      data: {
        counterpartyEntityId: counterpartyId,
        diffs: [{ tokenId: 1, leftDiff: -1n, rightDiff: 1n, collateralDiff: 0n, ondeltaDiff: 0n }],
        sig: '0x1234',
      },
    } as unknown as EntityTx;

    // Retired kinds are rejected at both wire boundaries; reaching the reducer
    // with one is a local bug and fails loudly instead of being skipped.
    await expect(applyEntityTx(createEmptyEnv(`retired-${type}`), state, retiredTx)).rejects.toThrow();
    expect(state.jBatchState?.batch).toEqual(before);
  }
});

test('storage restore rejects an oversized settlement forgiveness list', () => {
  const state = makeEntityState();
  state.jBatchState = initJBatch();
  // Two disputes of our own park two exits in the draft: that Hub must reopen.
  state.jBatchState.batch.disputeFinalizations = [counterpartyId, entityId].map(counterentity => ({ counterentity })) as never;
  const reopen = () => hydrateEntityStateFromStorage({
    core: projectEntityCoreDoc(state),
    accounts: new Map(),
    books: new Map(),
  });
  expect(reopen().jBatchState!.batch.disputeFinalizations).toHaveLength(2);
  const sent = createEmptyBatch();
  sent.settlements.push({
    leftEntity: entityId,
    rightEntity: counterpartyId,
    diffs: [],
    forgiveDebts: Array.from({ length: 33 }, (_, index) => ({
      leftIsDebtor: true,
      tokenId: index + 1,
      debtIndex: 0,
      createdSeq: 1n,
    })),
    sig: '0x1234',
    entityRegistry: `0x${'11'.repeat(20)}`,
    hankoData: '0x',
    nonce: 1,
  });

  state.jBatchState.sentBatch = {
    batch: sent, batchHash: `0x${'22'.repeat(32)}`, encodedBatch: '0x', entityNonce: 1,
    firstSubmittedAt: 1, lastSubmittedAt: 0, submitAttempts: 0,
  };
  expect(reopen).toThrow(
    'J_BATCH_LIMIT_EXCEEDED: storage.entity.jBatchState.sentBatch.batch: '
    + 'settlements[0].forgiveDebts 33/32',
  );
});
