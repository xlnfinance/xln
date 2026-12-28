import { describe, expect, test } from 'bun:test';

import {
  batchAddExternalTokenToReserve,
  batchAddReserveToExternal,
  batchAddReserveToReserve,
  createEmptyBatch,
  getDraftBatchReserveDelta,
  getOpenOutgoingDebtTotals,
  initJBatch,
  simulateDraftBatchReserveAvailability,
} from '../../../jurisdiction/machine/batch';

test('direct reserve builders reject invalid transfers before changing the draft', () => {
  const state = initJBatch();
  const entity = '0x' + '11'.repeat(32);
  const zero = '0x' + '00'.repeat(32);
  expect(() => batchAddReserveToReserve(state, zero, 1, 1n)).toThrow('RECEIVING_ENTITY_ZERO');
  for (const add of [batchAddReserveToReserve, batchAddReserveToExternal]) {
    expect(() => add(state, entity, 1, 0n)).toThrow('TOKEN_OR_AMOUNT_INVALID');
    expect(() => add(state, entity, 0, 1n)).toThrow('TOKEN_OR_AMOUNT_INVALID');
    expect(() => add(state, entity, 1, 1n << 256n)).toThrow('TOKEN_OR_AMOUNT_INVALID');
    expect(() => add(state, '0x33', 1, 1n)).toThrow('RECEIVING_ENTITY_INVALID');
  }
  const nft = '0x' + '22'.repeat(20);
  expect(() => batchAddExternalTokenToReserve(state, entity, nft, 2n, 1)).toThrow('ERC721_AMOUNT_NOT_ONE');
  expect(state).toEqual(initJBatch());
});

test('locked CONTROL can return only to the treasury in address or bytes32 form', () => {
  const issuer = '0x' + '12'.repeat(32);
  const address = '0x' + 'aB'.repeat(20);
  const padded = '0x' + '00'.repeat(12) + address.slice(2).toLowerCase();
  const simulate = (treasuryEntityId: string, receivingEntity: string) => {
    const batch = createEmptyBatch();
    batch.reserveToExternalToken.push({ tokenId: 7, amount: 5n, receivingEntity });
    return simulateDraftBatchReserveAvailability(issuer, new Map([[7, 9n]]), batch, undefined, undefined, {
      tokenIds: new Set([7]), treasuryEntityId,
    });
  };
  expect(simulate(address, padded).reservesByToken.get(7)).toBe(4n);
  expect(simulate(padded, address).reservesByToken.get(7)).toBe(4n);
  expect(simulate(address, issuer).issues).toHaveLength(1);
  expect(() => simulate(address, '0x1234')).toThrow('Invalid EntityId');

  // First C collateral deposit before external C circulates succeeds; once external C circulates,
  // every non-treasury outflow (r2c, r2r, r2e to non-treasury) is blocked with lockedControlReserve.
  const firstDeposit = createEmptyBatch();
  firstDeposit.reserveToCollateral.push({
    tokenId: 7,
    receivingEntity: issuer,
    pairs: [{ entity: `0x${'22'.repeat(32)}`, amount: 5n }],
  });
  const unlocked = simulateDraftBatchReserveAvailability(issuer, new Map([[7, 9n]]), firstDeposit, undefined, undefined);
  expect(unlocked.issues).toEqual([]);
  expect(unlocked.reservesByToken.get(7)).toBe(4n);

  const lockedCfg = { tokenIds: new Set([7]), treasuryEntityId: padded };
  const lockedR2C = simulateDraftBatchReserveAvailability(
    issuer, new Map([[7, 9n]]), firstDeposit, undefined, undefined, lockedCfg,
  );
  expect(lockedR2C.issues).toHaveLength(1);
  expect(lockedR2C.issues[0]).toMatchObject({ opType: 'reserveToCollateral', lockedControlReserve: true });

  const lockedR2R = createEmptyBatch();
  lockedR2R.reserveToReserve.push({ receivingEntity: `0x${'22'.repeat(32)}`, tokenId: 7, amount: 5n });
  const r2rResult = simulateDraftBatchReserveAvailability(
    issuer, new Map([[7, 9n]]), lockedR2R, undefined, undefined, lockedCfg,
  );
  expect(r2rResult.issues).toHaveLength(1);
  expect(r2rResult.issues[0]).toMatchObject({ opType: 'reserveToReserve', lockedControlReserve: true });
});

describe('settlement debt forgiveness', () => {
  const debtor = `0x${'11'.repeat(32)}`;
  const creditor = `0x${'22'.repeat(32)}`;
  const other = `0x${'33'.repeat(32)}`;
  const row = (currentDebtIndex: number, remainingAmount: bigint, owner = creditor) => ({
    tokenId: 1, debtor, creditor: owner, currentDebtIndex, remainingAmount,
    createdSeq: 10n + BigInt(currentDebtIndex), status: 'open' as const,
  });
  const ledger = (...rows: ReturnType<typeof row>[]) =>
    new Map([[1, new Map(rows.map(debt => [String(debt.currentDebtIndex), debt]))]]);
  const settlement = (debtIndex = 0) => ({
    leftEntity: debtor, rightEntity: creditor, sig: '0x1234', nonce: 1,
    diffs: [{ tokenId: 1, leftDiff: -50n, rightDiff: 50n, collateralDiff: 0n, ondeltaDiff: 0n }],
    forgiveDebts: [{ leftIsDebtor: true, tokenId: 1, debtIndex, createdSeq: 10n + BigInt(debtIndex) }],
  });
  const simulate = (batch: ReturnType<typeof createEmptyBatch>, debts: ReturnType<typeof ledger>, amount = 500n) =>
    simulateDraftBatchReserveAvailability(debtor, new Map([[1, amount]]), batch, getOpenOutgoingDebtTotals(debts), debts);

  test('matches Lifecycle.t.sol: forgive 200 before the 50 outflow from 500', () => {
    const batch = createEmptyBatch();
    batch.settlements.push(settlement());
    const debts = ledger(row(0, 200n));
    const result = simulate(batch, debts);
    expect(result.issues).toEqual([]);
    expect(result.reservesByToken.get(1)).toBe(450n);
    expect(result.outgoingDebtByToken.size).toBe(0);
    expect(debts).toEqual(ledger(row(0, 200n)));
  });

  test('forgives a later non-head slot before any settlement sweep and preserves both other debts', () => {
    const batch = createEmptyBatch();
    batch.settlements.push(
      { ...settlement(), rightEntity: other, forgiveDebts: [] },
      { ...settlement(1), diffs: [] },
    );
    const result = simulate(batch, ledger(row(0, 75n), row(1, 200n), row(2, 25n, other)));
    expect(result.issues).toEqual([]);
    expect(result.reservesByToken.get(1)).toBe(350n);
    expect(result.outgoingDebtByToken.size).toBe(0);
  });

  test('the initiator can be the right debtor, but forgiveness for the opposite side leaves its debt intact', () => {
    const batch = createEmptyBatch();
    const ref = settlement().forgiveDebts[0]!;
    batch.settlements.push({
      ...settlement(), leftEntity: creditor, rightEntity: debtor, diffs: [],
      forgiveDebts: [{ ...ref, leftIsDebtor: false }, { ...ref, debtIndex: 1, createdSeq: 11n }],
    });
    const result = simulate(batch, ledger(row(0, 200n), row(1, 20n)));
    expect(result.issues).toEqual([]);
    expect(result.outgoingDebtByToken.get(1)).toBe(20n);
    expect(result.reservesByToken.get(1)).toBe(500n);
  });

  test('a stale, mismatched or repeated reference reverts the whole draft without changing the ledger', () => {
    const ref = settlement().forgiveDebts[0]!;
    for (const change of [
      { rightEntity: other },
      { forgiveDebts: [{ ...ref, createdSeq: 9n }] },
      { forgiveDebts: [ref, ref] },
    ]) {
      const batch = createEmptyBatch();
      batch.settlements.push({ ...settlement(), ...change });
      const debts = ledger(row(0, 200n));
      const result = simulate(batch, debts);
      expect(result.issues[0]).toMatchObject({ opType: 'settlement', unresolvedDebtIndex: 0 });
      expect(result.reservesByToken.get(1)).toBe(500n);
      expect(result.outgoingDebtByToken.get(1)).toBe(200n);
      expect(result.deficitByToken.size).toBe(0);
      expect(debts).toEqual(ledger(row(0, 200n)));
    }
  });

  test('R2R first retires the referenced slot or rejects a transfer before forgiveness', () => {
    const batch = createEmptyBatch();
    batch.reserveToReserve.push({ receivingEntity: other, tokenId: 1, amount: 10n });
    batch.settlements.push(settlement());
    const debts = ledger(row(0, 200n));
    const result = simulate(batch, debts);
    expect(result.issues[0]).toMatchObject({ opType: 'settlement', unresolvedDebtIndex: 0 });
    expect(result.reservesByToken.get(1)).toBe(500n);
    expect(result.outgoingDebtByToken.get(1)).toBe(200n);
    expect(simulate(batch, debts, 100n).issues[0]).toMatchObject({
      opType: 'reserveToReserve', debtClaimPaid: 100n, remainingDebtAfterSweep: 100n,
    });
    expect(debts).toEqual(ledger(row(0, 200n)));
  });

  test('R2R reverts before forgiveness when 32 FIFO slots including holes leave a debt', () => {
    const batch = createEmptyBatch();
    batch.reserveToReserve.push({ receivingEntity: other, tokenId: 1, amount: 10n });
    batch.settlements.push(settlement(32));
    const debts = ledger(row(32, 200n), row(0, 20n));
    // Depository._reserveToReserve checks activeDebts (E3) immediately after its
    // 32-slot sweep. The later settlement cannot forgive the remaining slot in time.
    for (const [reserve, availableAfterDebt] of [[500n, 280n], [225n, 5n]] as const) {
      const result = simulate(batch, debts, reserve);
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0]).toMatchObject({
        opType: 'reserveToReserve', opIndex: 0, tokenId: 1, failureMode: 'batchRevert',
        blockedByActiveDebt: true, availableAfterDebt, requiredAmount: 10n,
        debtClaimPaid: 20n, remainingDebtAfterSweep: 200n, unrepaidDeficit: 0n,
      });
      expect(result.reservesByToken.get(1)).toBe(reserve);
      expect(result.outgoingDebtByToken.get(1)).toBe(220n);
      expect(result.deficitByToken.size).toBe(0);
    }
    expect(debts).toEqual(ledger(row(32, 200n), row(0, 20n)));
  });

  test('a later forgiveness beyond the sweep leaves no room for an earlier R2R', () => {
    const batch = createEmptyBatch();
    batch.settlements.push(settlement(32));
    batch.collateralToReserve.push({ tokenId: 1, counterparty: other, amount: 40n, sig: '0x1234', nonce: 1 });
    const result = simulate(batch, ledger(row(32, 200n), row(0, 20n)));
    expect(result.issues).toEqual([]);
    expect(result.reserveToReserveCaps?.get(1)).toBe(0n);
    expect(result.reservesByToken.get(1)).toBe(470n);
  });

  const outflows = {
    reserveToReserve(batch: ReturnType<typeof createEmptyBatch>) {
      batch.reserveToReserve.push({ receivingEntity: other, tokenId: 1, amount: 50n });
    },
    reserveToCollateral(batch: ReturnType<typeof createEmptyBatch>) {
      batch.reserveToCollateral.push({ receivingEntity: debtor, tokenId: 1, pairs: [{ entity: other, amount: 50n }] });
    },
    reserveToExternalToken(batch: ReturnType<typeof createEmptyBatch>) {
      batch.reserveToExternalToken.push({ receivingEntity: '0x' + '00'.repeat(12) + '33'.repeat(20), tokenId: 1, amount: 50n });
    },
    settlement(batch: ReturnType<typeof createEmptyBatch>) {
      batch.settlements.push({ ...settlement(), forgiveDebts: [] });
    },
  };
  for (const [opType, addOutflow] of Object.entries(outflows)) {
    test(`${opType} checks all tokens after sweeping up to 32 slots in the spent token`, () => {
      const batch = createEmptyBatch();
      addOutflow(batch);
      const rows = Array.from({ length: 32 }, (_, index) => row(index, 1n));
      const cleared = simulate(batch, ledger(...rows));
      expect(cleared.issues).toEqual([]);
      expect(cleared.reservesByToken.get(1)).toBe(418n);
      expect(cleared.outgoingDebtByToken.size).toBe(0);

      for (const count of [0, 32]) {
        const debts = ledger(...rows.slice(0, count));
        debts.set(2, new Map([['0', { ...row(0, 7n), tokenId: 2 }]]));
        // Even fully funded token 2 has not been swept by an outflow in token 1.
        const reserves = new Map([[1, 500n], [2, 7n]]);
        const result = simulateDraftBatchReserveAvailability(
          debtor, reserves, batch, getOpenOutgoingDebtTotals(debts), debts,
        );
        expect(result.issues).toHaveLength(1);
        expect(result.issues[0]).toMatchObject({
          opType, opIndex: 0, tokenId: 1, requiredAmount: 50n, failureMode: 'batchRevert',
          blockedByActiveDebt: true, debtClaimPaid: BigInt(count), remainingDebtAfterSweep: 0n,
          availableAfterDebt: 500n - BigInt(count), unrepaidDeficit: 0n,
        });
        expect(result.reservesByToken).toEqual(new Map([[1, 500n], [2, 7n]]));
        expect(result.outgoingDebtByToken.get(1) ?? 0n).toBe(BigInt(count));
        expect(result.outgoingDebtByToken.get(2)).toBe(7n);
        expect(result.deficitByToken.size).toBe(0);
      }
    });
  }

  test('external deposits, collateral releases and positive settlement diffs accept unrelated debt', () => {
    const debts = ledger();
    debts.set(2, new Map([['0', { ...row(0, 7n), tokenId: 2 }]]));
    const batch = createEmptyBatch();
    batch.externalTokenToReserve.push({
      entity: debtor, contractAddress: '0x' + 'bb'.repeat(20), externalTokenId: 0n,
      tokenType: 0, internalTokenId: 1, amount: 10n,
    });
    batch.collateralToReserve.push({ tokenId: 1, counterparty: other, amount: 40n, sig: '0x1234', nonce: 1 });
    batch.settlements.push({
      ...settlement(), forgiveDebts: [],
      diffs: [{ tokenId: 1, leftDiff: 50n, rightDiff: -50n, collateralDiff: 0n, ondeltaDiff: 0n }],
    });
    const result = simulate(batch, debts, 0n);
    expect(result.issues).toEqual([]);
    expect(result.reservesByToken.get(1)).toBe(100n);
    expect(result.outgoingDebtByToken).toEqual(new Map([[2, 7n]]));
    expect(result.deficitByToken.size).toBe(0);
  });
});

describe('j-batch draft reserve availability', () => {
  test('counts same-batch collateral-to-reserve as spendable by later reserve ops', () => {
    const entityId = `0x${'11'.repeat(32)}`;
    const counterparty = `0x${'22'.repeat(32)}`;
    const batch = createEmptyBatch();

    batch.collateralToReserve.push({
      counterparty,
      tokenId: 1,
      amount: 22n,
      nonce: 7,
      sig: '0x1234',
    });

    expect(getDraftBatchReserveDelta(entityId, batch, 1)).toBe(22n);

    batch.reserveToExternalToken.push({
      receivingEntity: `0x${'33'.repeat(32)}`,
      tokenId: 1,
      amount: 22n,
    });

    expect(getDraftBatchReserveDelta(entityId, batch, 1)).toBe(0n);
  });

  test('tracks net draft reserve after mixed incoming and outgoing ops', () => {
    const entityId = `0x${'44'.repeat(32)}`;
    const batch = createEmptyBatch();

    batch.externalTokenToReserve.push({
      entity: entityId,
      contractAddress: `0x${'55'.repeat(20)}`,
      externalTokenId: 0n,
      tokenType: 0,
      internalTokenId: 1,
      amount: 10n,
    });
    batch.collateralToReserve.push({
      counterparty: `0x${'66'.repeat(32)}`,
      tokenId: 1,
      amount: 7n,
      nonce: 3,
      sig: '0xabcd',
    });
    batch.reserveToCollateral.push({
      tokenId: 1,
      receivingEntity: entityId,
      pairs: [{ entity: `0x${'77'.repeat(32)}`, amount: 5n }],
    });
    batch.reserveToReserve.push({
      receivingEntity: `0x${'88'.repeat(32)}`,
      tokenId: 1,
      amount: 4n,
    });

    expect(getDraftBatchReserveDelta(entityId, batch, 1)).toBe(8n);
  });

  test('treats outgoing debts as senior claim before reserve withdrawal', () => {
    const entityId = `0x${'99'.repeat(32)}`;
    const batch = createEmptyBatch();
    batch.reserveToExternalToken.push({
      receivingEntity: `0x${'12'.repeat(32)}`,
      tokenId: 1,
      amount: 60n,
    });

    const simulation = simulateDraftBatchReserveAvailability(
      entityId,
      new Map([[1, 100n]]),
      batch,
      new Map([[1, 50n]]),
    );

    expect(simulation.issues).toHaveLength(1);
    expect(simulation.issues[0]).toMatchObject({
      tokenId: 1,
      opType: 'reserveToExternalToken',
      requiredAmount: 60n,
      availableAfterDebt: 50n,
      debtClaimPaid: 50n,
      remainingDebtAfterSweep: 0n,
      unrepaidDeficit: 10n,
    });
  });

  test('allows same-batch reserve inflow to cover debt then later spend', () => {
    const entityId = `0x${'aa'.repeat(32)}`;
    const batch = createEmptyBatch();
    batch.externalTokenToReserve.push({
      entity: entityId,
      contractAddress: `0x${'bb'.repeat(20)}`,
      externalTokenId: 0n,
      tokenType: 0,
      internalTokenId: 1,
      amount: 100n,
    });
    batch.reserveToExternalToken.push({
      receivingEntity: `0x${'cc'.repeat(32)}`,
      tokenId: 1,
      amount: 15n,
    });

    const simulation = simulateDraftBatchReserveAvailability(
      entityId,
      new Map([[1, 0n]]),
      batch,
      new Map([[1, 80n]]),
    );

    expect(simulation.issues).toHaveLength(0);
    expect(simulation.reservesByToken.get(1)).toBe(5n);
    expect(simulation.outgoingDebtByToken.get(1) ?? 0n).toBe(0n);
  });

  test('lets same-batch settlement proceeds repay an earlier reserve transfer (implicit flash)', () => {
    const entityId = `0x${'dd'.repeat(32)}`;
    const counterparty = `0x${'ee'.repeat(32)}`;
    const batch = createEmptyBatch();

    batch.reserveToReserve.push({
      receivingEntity: `0x${'ff'.repeat(32)}`,
      tokenId: 1,
      amount: 10n,
    });
    batch.settlements.push({
      leftEntity: entityId,
      rightEntity: counterparty,
      diffs: [{
        tokenId: 1,
        leftDiff: 10n,
        rightDiff: -10n,
        collateralDiff: 0n,
        ondeltaDiff: 0n,
      }],
      forgiveDebts: [],
      sig: '0x1234',
      entityRegistry: `0x${'ab'.repeat(20)}`,
      hankoData: '0x',
      nonce: 1,
    });

    const simulation = simulateDraftBatchReserveAvailability(entityId, new Map([[1, 0n]]), batch, new Map());

    expect(simulation.issues).toHaveLength(0);
    expect(simulation.reservesByToken.get(1) ?? 0n).toBe(0n);
    expect(simulation.deficitByToken.size).toBe(0);
  });

  test('reports the op that opened an unrepaid implicit-flash deficit', () => {
    const entityId = `0x${'dd'.repeat(32)}`;
    const batch = createEmptyBatch();
    batch.reserveToReserve.push({
      receivingEntity: `0x${'ff'.repeat(32)}`,
      tokenId: 1,
      amount: 10n,
    });
    batch.collateralToReserve.push({
      counterparty: `0x${'ee'.repeat(32)}`,
      tokenId: 1,
      amount: 4n,
      nonce: 1,
      sig: '0x1234',
    });

    const simulation = simulateDraftBatchReserveAvailability(entityId, new Map([[1, 0n]]), batch, new Map());

    expect(simulation.issues).toHaveLength(1);
    expect(simulation.issues[0]).toEqual({
      tokenId: 1,
      opType: 'reserveToReserve',
      opIndex: 0,
      failureMode: 'batchRevert',
      requiredAmount: 10n,
      availableAfterDebt: 0n,
      debtClaimPaid: 0n,
      remainingDebtAfterSweep: 0n,
      unrepaidDeficit: 6n,
    });
    expect(simulation.reservesByToken.get(1)).toBe(0n);
  });

  test('allows settlement proceeds to fund later reserve withdrawal', () => {
    const entityId = `0x${'12'.repeat(32)}`;
    const counterparty = `0x${'34'.repeat(32)}`;
    const batch = createEmptyBatch();

    batch.settlements.push({
      leftEntity: entityId,
      rightEntity: counterparty,
      diffs: [{
        tokenId: 1,
        leftDiff: 10n,
        rightDiff: -10n,
        collateralDiff: 0n,
        ondeltaDiff: 0n,
      }],
      forgiveDebts: [],
      sig: '0x1234',
      entityRegistry: `0x${'56'.repeat(20)}`,
      hankoData: '0x',
      nonce: 1,
    });
    batch.reserveToExternalToken.push({
      receivingEntity: `0x${'78'.repeat(32)}`,
      tokenId: 1,
      amount: 10n,
    });

    const simulation = simulateDraftBatchReserveAvailability(entityId, new Map([[1, 0n]]), batch, new Map());

    expect(simulation.issues).toHaveLength(0);
    expect(simulation.reservesByToken.get(1) ?? 0n).toBe(0n);
  });

  test('pre-enforces settlement debts and rolls back the now-insolvent batch', () => {
    const entityId = `0x${'12'.repeat(32)}`;
    const counterparty = `0x${'34'.repeat(32)}`;
    const batch = createEmptyBatch();
    batch.settlements.push(
      {
        leftEntity: entityId,
        rightEntity: counterparty,
        diffs: [{
          tokenId: 1,
          leftDiff: 100n,
          rightDiff: -100n,
          collateralDiff: 0n,
          ondeltaDiff: 0n,
        }],
        forgiveDebts: [],
        sig: '0x1234',
        entityRegistry: `0x${'56'.repeat(20)}`,
        hankoData: '0x',
        nonce: 1,
      },
      {
        leftEntity: entityId,
        rightEntity: counterparty,
        diffs: [{
          tokenId: 1,
          leftDiff: -100n,
          rightDiff: 100n,
          collateralDiff: 0n,
          ondeltaDiff: 0n,
        }],
        forgiveDebts: [],
        sig: '0x5678',
        entityRegistry: `0x${'56'.repeat(20)}`,
        hankoData: '0x',
        nonce: 2,
      },
    );

    const simulation = simulateDraftBatchReserveAvailability(
      entityId,
      new Map([[1, 0n]]),
      batch,
      new Map([[1, 50n]]),
    );

    expect(simulation.issues).toHaveLength(1);
    expect(simulation.issues[0]).toMatchObject({
      tokenId: 1,
      opType: 'settlement',
      opIndex: 1,
      failureMode: 'batchRevert',
      requiredAmount: 100n,
      // Depository checks all negative diffs before applying any positive diff.
      availableAfterDebt: 0n,
      blockedByActiveDebt: true,
      debtClaimPaid: 0n,
      remainingDebtAfterSweep: 50n,
    });
    expect(simulation.reservesByToken.get(1) ?? 0n).toBe(0n);
    expect(simulation.outgoingDebtByToken.get(1)).toBe(50n);
  });

  test('rolls back every reserve operation after one underfunded item', () => {
    const entityId = `0x${'78'.repeat(32)}`;
    const batch = createEmptyBatch();
    batch.reserveToReserve.push(
      { receivingEntity: `0x${'89'.repeat(32)}`, tokenId: 1, amount: 6n },
      { receivingEntity: `0x${'9a'.repeat(32)}`, tokenId: 2, amount: 4n },
    );

    const simulation = simulateDraftBatchReserveAvailability(
      entityId,
      new Map([[1, 5n], [2, 10n]]),
      batch,
      new Map(),
    );

    expect(simulation.issues).toHaveLength(1);
    expect(simulation.issues[0]).toMatchObject({
      opType: 'reserveToReserve',
      opIndex: 0,
      failureMode: 'batchRevert',
    });
    expect(simulation.reservesByToken.get(1)).toBe(5n);
    expect(simulation.reservesByToken.get(2)).toBe(10n);
  });

  test('implicit flash: a debt-free initiator may spend ahead of holding when the batch repays it', () => {
    const entityId = `0x${'ab'.repeat(32)}`;
    const batch = createEmptyBatch();
    batch.reserveToReserve.push({
      receivingEntity: `0x${'cd'.repeat(32)}`,
      tokenId: 1,
      amount: 10n,
    });
    batch.collateralToReserve.push({
      counterparty: `0x${'cd'.repeat(32)}`,
      tokenId: 1,
      amount: 10n,
      nonce: 3,
      sig: '0x1234',
    });

    const simulation = simulateDraftBatchReserveAvailability(entityId, new Map(), batch, new Map());

    expect(simulation.issues).toHaveLength(0);
    expect(simulation.reservesByToken.get(1) ?? 0n).toBe(0n);
    expect(simulation.deficitByToken.size).toBe(0);
  });

  test('implicit flash: an unrepaid deficit is a whole-batch revert', () => {
    const entityId = `0x${'ab'.repeat(32)}`;
    const batch = createEmptyBatch();
    batch.reserveToReserve.push({
      receivingEntity: `0x${'cd'.repeat(32)}`,
      tokenId: 1,
      amount: 10n,
    });

    const simulation = simulateDraftBatchReserveAvailability(entityId, new Map([[1, 4n]]), batch, new Map());

    expect(simulation.issues).toHaveLength(1);
    expect(simulation.issues[0]).toMatchObject({
      tokenId: 1,
      opType: 'reserveToReserve',
      opIndex: 0,
      failureMode: 'batchRevert',
      requiredAmount: 10n,
      availableAfterDebt: 4n,
      unrepaidDeficit: 6n,
    });
    expect(simulation.reservesByToken.get(1)).toBe(4n);
  });

  test('implicit flash: an initiator with outstanding debt in the token can never overdraw', () => {
    const entityId = `0x${'ab'.repeat(32)}`;
    const batch = createEmptyBatch();
    batch.reserveToReserve.push({
      receivingEntity: `0x${'cd'.repeat(32)}`,
      tokenId: 1,
      amount: 10n,
    });
    batch.collateralToReserve.push({
      counterparty: `0x${'cd'.repeat(32)}`,
      tokenId: 1,
      amount: 10n,
      nonce: 3,
      sig: '0x1234',
    });

    const simulation = simulateDraftBatchReserveAvailability(entityId, new Map([[1, 3n]]), batch, new Map([[1, 5n]]));

    expect(simulation.issues).toHaveLength(1);
    expect(simulation.issues[0]).toMatchObject({
      tokenId: 1,
      opType: 'reserveToReserve',
      opIndex: 0,
      failureMode: 'batchRevert',
      requiredAmount: 10n,
      availableAfterDebt: 0n,
      debtClaimPaid: 3n,
      remainingDebtAfterSweep: 2n,
    });
  });

  test('Board 4.2: sweepOutgoingDebt caps at DEBT_ENFORCEMENT_CHUNK=32 without forgiveness and blocks implicit flash deficit', () => {
    const debtor = `0x${'11'.repeat(32)}`;
    const creditor = `0x${'22'.repeat(32)}`;
    const other = `0x${'33'.repeat(32)}`;
    const rows = Array.from({ length: 33 }, (_, currentDebtIndex) => ({
      tokenId: 1,
      debtor,
      creditor,
      currentDebtIndex,
      remainingAmount: 1n,
      createdSeq: 10n + BigInt(currentDebtIndex),
      status: 'open' as const,
    }));
    const debts = new Map([[1, new Map(rows.map(debt => [String(debt.currentDebtIndex), debt]))]]);
    const batch = createEmptyBatch();
    batch.reserveToReserve.push({ receivingEntity: other, tokenId: 1, amount: 10n });
    batch.collateralToReserve.push({ counterparty: other, tokenId: 1, amount: 20n, nonce: 1, sig: '0x1234' });

    const simulation = simulateDraftBatchReserveAvailability(
      debtor,
      new Map([[1, 35n]]),
      batch,
      getOpenOutgoingDebtTotals(debts),
      debts,
    );

    expect(simulation.issues).toHaveLength(1);
    expect(simulation.issues[0]).toMatchObject({
      tokenId: 1,
      opType: 'reserveToReserve',
      opIndex: 0,
      failureMode: 'batchRevert',
      debtClaimPaid: 32n,
      remainingDebtAfterSweep: 1n,
    });
  });

  test('Board 4.2: incomplete ledger sample blocks implicit flash deficit', () => {
    const debtor = `0x${'11'.repeat(32)}`;
    const creditor = `0x${'22'.repeat(32)}`;
    const other = `0x${'33'.repeat(32)}`;
    const partial = new Map([[1, new Map([['0', {
      tokenId: 1, debtor, creditor, currentDebtIndex: 0, remainingAmount: 10n, createdSeq: 10n, status: 'open' as const,
    }]])]]);
    const batch = createEmptyBatch();
    batch.reserveToReserve.push({ receivingEntity: other, tokenId: 1, amount: 10n });
    batch.collateralToReserve.push({ counterparty: other, tokenId: 1, amount: 50n, nonce: 1, sig: '0x1234' });

    const simulation = simulateDraftBatchReserveAvailability(
      debtor,
      new Map([[1, 15n]]),
      batch,
      new Map([[1, 20n]]),
      partial,
    );

    expect(simulation.issues).toHaveLength(1);
    expect(simulation.issues[0]).toMatchObject({
      tokenId: 1,
      opType: 'reserveToReserve',
      debtClaimPaid: 0n,
      remainingDebtAfterSweep: 20n,
    });
  });

  test('Board 4.2: finalizeImplicitFlash reports every unrepaid token deficit', () => {
    const entityId = `0x${'ab'.repeat(32)}`;
    const other = `0x${'cd'.repeat(32)}`;
    const batch = createEmptyBatch();
    batch.reserveToReserve.push(
      { receivingEntity: other, tokenId: 1, amount: 10n },
      { receivingEntity: other, tokenId: 2, amount: 20n },
    );

    const simulation = simulateDraftBatchReserveAvailability(entityId, new Map(), batch, new Map());

    expect(simulation.issues).toHaveLength(2);
    expect(simulation.issues.map(issue => ({ tokenId: issue.tokenId, unrepaidDeficit: issue.unrepaidDeficit }))).toEqual([
      { tokenId: 1, unrepaidDeficit: 10n },
      { tokenId: 2, unrepaidDeficit: 20n },
    ]);
  });
});
