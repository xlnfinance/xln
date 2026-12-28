import { toEntityId } from '../../../protocol/identity';
import type { DebtEntry } from '../../../types/finance/debt';
import type { JBatch } from './';
import { ordinaryCalls } from './partition';

type DraftBatchReserveOpType =
  | 'reserveToReserve'
  | 'settlement'
  | 'reserveToCollateral'
  | 'reserveToExternalToken';

export interface DraftBatchReserveIssue {
  tokenId: number;
  opType: DraftBatchReserveOpType;
  opIndex: number;
  failureMode: 'batchRevert';
  /** A signed forgiveness did not identify a live outgoing debt at settlement time. */
  unresolvedDebtIndex?: number;
  /** Outflow of locked own Class A CONTROL reserve (Depository E4 anti-dilution lock). */
  lockedControlReserve?: boolean;
  /** Depository still has an active debt in this or another token after its bounded sweep. */
  blockedByActiveDebt?: boolean;
  requiredAmount: bigint;
  availableAfterDebt: bigint;
  debtClaimPaid: bigint;
  remainingDebtAfterSweep: bigint;
  /**
   * Implicit flash credit this op opened that the batch never repaid
   * (Depository._processBatch reverts unless every deficit is zero at the
   * end). Zero when the op itself is rejected on the spot.
   */
  unrepaidDeficit: bigint;
}

type LockedOwnControlConfig = Readonly<{
  tokenIds: ReadonlySet<number>;
  treasuryEntityId: string;
}>;

export interface DraftBatchReserveSimulation {
  issues: DraftBatchReserveIssue[];
  reservesByToken: Map<number, bigint>;
  outgoingDebtByToken: Map<number, bigint>;
  /** Extra R2R runs before C2R and forgiveness, so the final net balance alone may overstate MAX. */
  reserveToReserveCaps?: ReadonlyMap<number, bigint>;
  /**
   * Implicit flash credit still open per token (Types.BatchScratch.deficit).
   * The batch initiator may spend a token it does not hold while it owes no
   * debt in that token; inflows repay the deficit first, and the contract
   * reverts the whole batch unless every deficit is zero at the end.
   */
  deficitByToken: Map<number, bigint>;
}

export type OpenOutgoingDebtLedger = ReadonlyMap<
  number,
  ReadonlyMap<string, { status: string; remainingAmount: bigint | string | number }>
>;

type OutgoingDebt = Pick<DebtEntry,
  'tokenId' | 'debtor' | 'creditor' | 'currentDebtIndex' | 'createdSeq' | 'status' | 'remainingAmount'
>;
type OutgoingDebts = ReadonlyMap<number, ReadonlyMap<string, OutgoingDebt>>;
type DebtQueue = { head: number; slots: Map<number, OutgoingDebt>; hasForgiveness: boolean };
export const DEBT_ENFORCEMENT_CHUNK = 32;

type DebtSweep = {
  availableAfterDebt: bigint;
  debtClaimPaid: bigint;
  remainingDebtAfterSweep: bigint;
};

/** The op that first overdrew a token; reported if its deficit is never repaid. */
type DeficitOrigin = DebtSweep & {
  opType: DraftBatchReserveOpType;
  opIndex: number;
  requiredAmount: bigint;
};

type Simulation = {
  state: DraftBatchReserveSimulation;
  deficitOrigins: Map<number, DeficitOrigin>;
  forgivenessQueues: Map<number, DebtQueue>;
  incompleteDebtTokens: Set<number>;
  lockedOwnControl?: LockedOwnControlConfig;
};

const isLockedOwnControlToken = (simulation: Simulation, tokenId: number): boolean =>
  simulation.lockedOwnControl?.tokenIds.has(tokenId) === true;

// A treasury can arrive as a checksummed EVM address or its bytes32 ABI encoding.
const treasuryId = (value: string) =>
  toEntityId(/^0x[0-9a-fA-F]{40}$/.test(value) ? '0x' + value.slice(2).toLowerCase().padStart(64, '0') : value);

const isBlockedControlOutflow = (
  simulation: Simulation,
  tokenId: number,
  opType: DraftBatchReserveOpType,
  receivingEntity?: string,
): boolean => {
  if (!isLockedOwnControlToken(simulation, tokenId)) return false;
  if (opType !== 'reserveToExternalToken' || !receivingEntity) return true;
  const treasury = simulation.lockedOwnControl?.treasuryEntityId;
  return !treasury || treasuryId(receivingEntity) !== treasuryId(treasury);
};

const readAmount = (source: Map<number, bigint> | null | undefined, tokenId: number): bigint =>
  source?.get(tokenId) ?? 0n;

function writeAmount(target: Map<number, bigint>, tokenId: number, amount: bigint): void {
  if (amount === 0n) target.delete(tokenId);
  else target.set(tokenId, amount);
}

/** Inflow to the initiator: repays the open deficit first (Account._increaseReserve). */
function creditInitiator(simulation: Simulation, tokenId: number, amount: bigint): void {
  if (amount <= 0n) return;
  const { state } = simulation;
  const owed = readAmount(state.deficitByToken, tokenId);
  const repaid = amount < owed ? amount : owed;
  const nextOwed = owed - repaid;
  writeAmount(state.deficitByToken, tokenId, nextOwed);
  if (owed > 0n && nextOwed === 0n) simulation.deficitOrigins.delete(tokenId);
  const remaining = amount - repaid;
  if (remaining > 0n) writeAmount(state.reservesByToken, tokenId, readAmount(state.reservesByToken, tokenId) + remaining);
}

type DebitOutcome = 'spent' | 'deficit' | 'rejected';

/**
 * Outflow from the initiator (Account._decreaseReserve + _canSpend): the plain
 * reserve first; the shortfall becomes deficit only when the initiator has no
 * outstanding debt in that token. Intermediate reserve shows 0 while in deficit.
 */
function debitInitiator(
  state: DraftBatchReserveSimulation,
  tokenId: number,
  amount: bigint,
  remainingDebt: bigint,
): DebitOutcome {
  const reserve = readAmount(state.reservesByToken, tokenId);
  if (reserve >= amount + remainingDebt) {
    writeAmount(state.reservesByToken, tokenId, reserve - amount);
    return 'spent';
  }
  if (remainingDebt !== 0n) return 'rejected';
  writeAmount(state.deficitByToken, tokenId, readAmount(state.deficitByToken, tokenId) + (amount - reserve));
  writeAmount(state.reservesByToken, tokenId, 0n);
  return 'deficit';
}

function recordDeficitOrigin(
  simulation: Simulation,
  tokenId: number,
  sweep: DebtSweep,
  opType: DraftBatchReserveOpType,
  opIndex: number,
  amount: bigint,
): void {
  if (simulation.deficitOrigins.has(tokenId)) return;
  simulation.deficitOrigins.set(tokenId, { ...sweep, opType, opIndex, requiredAmount: amount });
}

export function spendableReserve(
  reservesByToken: Map<number, bigint>,
  outgoingDebtByToken: Map<number, bigint>,
  tokenId: number,
): bigint {
  const reserve = readAmount(reservesByToken, tokenId);
  const debt = readAmount(outgoingDebtByToken, tokenId);
  return reserve > debt ? reserve - debt : 0n;
}

/** Index full FIFO queues whenever a ledger is supplied so DEBT_ENFORCEMENT_CHUNK
 * applies uniformly, not only to tokens with forgiveness ops. Incomplete samples
 * cannot prove a full FIFO clearing, so they block implicit flash overdraws. */
function indexDebtQueues(
  entityId: string,
  settlements: JBatch['settlements'],
  totals: Map<number, bigint>,
  ledger: OutgoingDebts | undefined,
): { queues: Map<number, DebtQueue>; incomplete: Set<number> } {
  const forgivenessTokens = new Set<number>();
  for (const settlement of settlements) {
    for (const ref of settlement.forgiveDebts) {
      const debtor = ref.leftIsDebtor ? settlement.leftEntity : settlement.rightEntity;
      if (toEntityId(debtor) !== entityId) continue;
      forgivenessTokens.add(ref.tokenId);
    }
  }
  const queues = new Map<number, DebtQueue>();
  const incomplete = new Set<number>();
  if (!ledger) return { queues, incomplete };
  const tokenIds = new Set<number>([...forgivenessTokens, ...totals.keys()]);
  for (const tokenId of tokenIds) {
    const slots = new Map<number, OutgoingDebt>();
    let head = Infinity;
    let total = 0n;
    for (const debt of ledger.get(tokenId)?.values() ?? []) {
      if (debt.status !== 'open' || debt.tokenId !== tokenId || debt.debtor !== entityId) continue;
      if (slots.has(debt.currentDebtIndex) || debt.remainingAmount <= 0n) continue;
      slots.set(debt.currentDebtIndex, debt);
      head = Math.min(head, debt.currentDebtIndex);
      total += debt.remainingAmount;
    }
    const expected = totals.get(tokenId) ?? 0n;
    if (total === expected) queues.set(tokenId, { head, slots, hasForgiveness: forgivenessTokens.has(tokenId) });
    else if (expected > 0n) incomplete.add(tokenId);
  }
  return { queues, incomplete };
}

// Court.enforceDebts consumes up to Depository.DEBT_ENFORCEMENT_CHUNK slots, including holes.
function sweepQueue(queue: DebtQueue, reserve: bigint): bigint {
  let paid = 0n;
  for (let steps = 0; steps < DEBT_ENFORCEMENT_CHUNK && queue.slots.size; steps++, queue.head++) {
    const debt = queue.slots.get(queue.head);
    if (!debt) continue;
    const available = reserve - paid;
    if (!available) break;
    if (available < debt.remainingAmount) {
      queue.slots.set(queue.head, { ...debt, remainingAmount: debt.remainingAmount - available });
      return reserve;
    }
    paid += debt.remainingAmount;
    queue.slots.delete(queue.head);
  }
  return paid;
}

/** Depository._enforceDebts before every reserve outflow: FIFO debt is senior. */
function sweepOutgoingDebt(simulation: Simulation, tokenId: number): DebtSweep {
  const { reservesByToken, outgoingDebtByToken } = simulation.state;
  const reserve = readAmount(reservesByToken, tokenId);
  const debt = readAmount(outgoingDebtByToken, tokenId);
  // Depository._enforceDebts skips seizing locked own Class A CONTROL reserves.
  if (isLockedOwnControlToken(simulation, tokenId)) {
    return {
      availableAfterDebt: spendableReserve(reservesByToken, outgoingDebtByToken, tokenId),
      debtClaimPaid: 0n,
      remainingDebtAfterSweep: debt,
    };
  }
  const queue = simulation.forgivenessQueues.get(tokenId);
  // Incomplete ledger samples cannot prove a full FIFO clearing in one chunk;
  // leave remainingDebt intact so implicit flash overdraws stay blocked.
  const paid = queue
    ? sweepQueue(queue, reserve)
    : simulation.incompleteDebtTokens.has(tokenId)
      ? 0n
      : reserve < debt ? reserve : debt;
  writeAmount(reservesByToken, tokenId, reserve - paid);
  writeAmount(outgoingDebtByToken, tokenId, debt - paid);
  return {
    availableAfterDebt: spendableReserve(reservesByToken, outgoingDebtByToken, tokenId),
    debtClaimPaid: paid,
    remainingDebtAfterSweep: debt - paid,
  };
}

function pushRevertIssue(
  issues: DraftBatchReserveIssue[],
  sweep: DebtSweep,
  tokenId: number,
  opType: DraftBatchReserveOpType,
  opIndex: number,
  amount: bigint,
  unrepaidDeficit: bigint,
  lockedControlReserve = false,
): void {
  issues.push({
    tokenId,
    opType,
    opIndex,
    failureMode: 'batchRevert',
    ...(lockedControlReserve ? { lockedControlReserve: true } : {}),
    requiredAmount: amount,
    ...sweep,
    unrepaidDeficit,
  });
}

/** Depository enforces one token but checks activeDebts across the whole Entity.
 * This gate applies only to reserve outflows, never deposits, releases or the fee itself. */
function blockedByActiveDebt(
  state: DraftBatchReserveSimulation,
  sweep: DebtSweep,
  tokenId: number,
  opType: DraftBatchReserveOpType,
  opIndex: number,
  requiredAmount: bigint,
): boolean {
  if (state.outgoingDebtByToken.size === 0) return false;
  state.issues.push({
    ...sweep, tokenId, opType, opIndex, requiredAmount, failureMode: 'batchRevert',
    blockedByActiveDebt: true, unrepaidDeficit: 0n,
  });
  return true;
}

function spendOrRecordRevert(
  simulation: Simulation,
  tokenId: number,
  amount: bigint,
  opType: DraftBatchReserveOpType,
  opIndex: number,
  receivingEntity?: string,
): boolean {
  const { state } = simulation;
  if (isBlockedControlOutflow(simulation, tokenId, opType, receivingEntity)) {
    const debt = readAmount(state.outgoingDebtByToken, tokenId);
    pushRevertIssue(
      state.issues,
      { availableAfterDebt: 0n, debtClaimPaid: 0n, remainingDebtAfterSweep: debt },
      tokenId,
      opType,
      opIndex,
      amount,
      0n,
      true,
    );
    return false;
  }
  const sweep = sweepOutgoingDebt(simulation, tokenId);
  if (blockedByActiveDebt(state, sweep, tokenId, opType, opIndex, amount)) return false;
  const outcome = debitInitiator(state, tokenId, amount, sweep.remainingDebtAfterSweep);
  if (outcome === 'rejected') {
    pushRevertIssue(state.issues, sweep, tokenId, opType, opIndex, amount, 0n);
    return false;
  }
  if (outcome === 'deficit') recordDeficitOrigin(simulation, tokenId, sweep, opType, opIndex, amount);
  return true;
}

function forgiveSettlementDebts(
  simulation: Simulation,
  entityId: string,
  settlements: JBatch['settlements'],
): boolean {
  const { state, forgivenessQueues } = simulation;
  for (const [opIndex, settlement] of settlements.entries()) {
    for (const { leftIsDebtor, tokenId, debtIndex, createdSeq } of settlement.forgiveDebts) {
      if (toEntityId(leftIsDebtor ? settlement.leftEntity : settlement.rightEntity) !== entityId) continue;
      const creditor = leftIsDebtor ? settlement.rightEntity : settlement.leftEntity;
      const queue = forgivenessQueues.get(tokenId);
      const debt = queue?.slots.get(debtIndex);
      const outstanding = readAmount(state.outgoingDebtByToken, tokenId);
      if (!settlement.sig || settlement.sig === '0x' || !queue || !debt || debt.creditor !== creditor || debt.createdSeq !== createdSeq) {
        state.issues.push({
          tokenId, opIndex, opType: 'settlement', failureMode: 'batchRevert', unresolvedDebtIndex: debtIndex,
          requiredAmount: 0n, debtClaimPaid: 0n, remainingDebtAfterSweep: outstanding, unrepaidDeficit: 0n,
          availableAfterDebt: spendableReserve(state.reservesByToken, state.outgoingDebtByToken, tokenId),
        });
        return false;
      }
      queue.slots.delete(debtIndex);
      if (queue.head === debtIndex) queue.head++;
      writeAmount(state.outgoingDebtByToken, tokenId, outstanding - debt.remainingAmount);
    }
  }
  return true;
}

function applySettlement(
  simulation: Simulation,
  entityId: string,
  settlement: JBatch['settlements'][number],
  opIndex: number,
  debtSweeps: Map<number, DebtSweep>,
): void {
  const { state } = simulation;
  const isLeft = toEntityId(settlement.leftEntity) === entityId;
  const isRight = toEntityId(settlement.rightEntity) === entityId;
  if (!isLeft && !isRight) return;
  for (const diff of settlement.diffs) {
    const ownDiff = isLeft ? diff.leftDiff : diff.rightDiff;
    if (ownDiff >= 0n) continue;
    if (isBlockedControlOutflow(simulation, diff.tokenId, 'settlement')) {
      const sweep = debtSweeps.get(diff.tokenId);
      pushRevertIssue(state.issues, {
        availableAfterDebt: 0n,
        debtClaimPaid: sweep?.debtClaimPaid ?? 0n,
        remainingDebtAfterSweep: readAmount(state.outgoingDebtByToken, diff.tokenId),
      }, diff.tokenId, 'settlement', opIndex, -ownDiff, 0n, true);
      return;
    }
    const available = spendableReserve(state.reservesByToken, state.outgoingDebtByToken, diff.tokenId);
    if (available >= -ownDiff) continue;
    // Account.processSettlements gates on _canSpend: a debt-free initiator may
    // overdraw into deficit; any remaining debt makes the settlement revert.
    if (readAmount(state.outgoingDebtByToken, diff.tokenId) === 0n) continue;
    const sweep = debtSweeps.get(diff.tokenId);
    pushRevertIssue(state.issues, {
      availableAfterDebt: available,
      debtClaimPaid: sweep?.debtClaimPaid ?? 0n,
      remainingDebtAfterSweep: readAmount(state.outgoingDebtByToken, diff.tokenId),
    }, diff.tokenId, 'settlement', opIndex, -ownDiff, 0n);
    return;
  }
  for (const diff of settlement.diffs) {
    const ownDiff = isLeft ? diff.leftDiff : diff.rightDiff;
    if (ownDiff >= 0n) {
      creditInitiator(simulation, diff.tokenId, ownDiff);
      continue;
    }
    const sweep: DebtSweep = {
      availableAfterDebt: readAmount(state.reservesByToken, diff.tokenId),
      debtClaimPaid: debtSweeps.get(diff.tokenId)?.debtClaimPaid ?? 0n,
      remainingDebtAfterSweep: readAmount(state.outgoingDebtByToken, diff.tokenId),
    };
    const outcome = debitInitiator(state, diff.tokenId, -ownDiff, sweep.remainingDebtAfterSweep);
    if (outcome === 'deficit') recordDeficitOrigin(simulation, diff.tokenId, sweep, 'settlement', opIndex, -ownDiff);
  }
}

/** Depository._processBatch tail: every deficit the initiator opened must be repaid. */
function finalizeImplicitFlash(simulation: Simulation): void {
  const { state } = simulation;
  for (const [tokenId, deficit] of state.deficitByToken) {
    if (deficit === 0n) continue;
    const origin = simulation.deficitOrigins.get(tokenId);
    if (!origin) throw new Error(`DRAFT_BATCH_DEFICIT_WITHOUT_ORIGIN:${tokenId}`);
    const { opType, opIndex, requiredAmount, ...sweep } = origin;
    pushRevertIssue(state.issues, sweep, tokenId, opType, opIndex, requiredAmount, deficit);
    continue;
  }
}

export function getOpenOutgoingDebtTotals(
  ledger: OpenOutgoingDebtLedger | null | undefined,
): Map<number, bigint> {
  const totals = new Map<number, bigint>();
  for (const [tokenId, bucket] of ledger ?? []) {
    let total = 0n;
    for (const debt of bucket.values()) {
      if (debt.status === 'open') total += BigInt(debt.remainingAmount);
    }
    if (total > 0n) totals.set(tokenId, total);
  }
  return totals;
}

/** Reserve per token that the draft leaves spendable after its own operations and the open debts; none when the draft does not fit. */
export function draftFreeReserves(
  entityId: string,
  currentReserves: Map<number, bigint>,
  batch: JBatch | null | undefined,
  outgoingDebts: OutgoingDebts | undefined,
): Map<number, bigint> {
  const simulation = simulateDraftBatchReserveAvailability(
    entityId, currentReserves, batch, getOpenOutgoingDebtTotals(outgoingDebts), outgoingDebts,
  );
  const free = new Map<number, bigint>();
  if (simulation.issues.length > 0) return free;
  for (const tokenId of simulation.reservesByToken.keys()) {
    const amount = spendableReserve(simulation.reservesByToken, simulation.outgoingDebtByToken, tokenId);
    if (amount > 0n) free.set(tokenId, amount);
  }
  return free;
}

/**
 * Mirror Depository._processBatch for the batch initiator's own reserves,
 * including the implicit flash credit. Non-initiator entities never go
 * negative on chain and are not simulated here.
 */
export function simulateDraftBatchReserveAvailability(
  entityIdInput: string,
  currentReserves: Map<number, bigint> | null | undefined,
  batch: JBatch | null | undefined,
  outgoingDebtInput: Map<number, bigint> | null | undefined,
  outgoingDebts?: OutgoingDebts,
  lockedOwnControl?: LockedOwnControlConfig,
): DraftBatchReserveSimulation {
  return simulateReserveSequence(
    entityIdInput, currentReserves, batch ? ordinaryCalls(batch) : [], outgoingDebtInput, outgoingDebts, lockedOwnControl,
  );
}

/** Preserve the debt queue across calls, while closing flash credit at each call boundary. */
export function simulateReserveSequence(
  entityIdInput: string,
  currentReserves: Map<number, bigint> | null | undefined,
  batches: readonly JBatch[],
  outgoingDebtInput: Map<number, bigint> | null | undefined,
  outgoingDebts?: OutgoingDebts,
  lockedOwnControl?: LockedOwnControlConfig,
  afterCall?: (batch: JBatch, balances: DraftBatchReserveSimulation) => void,
): DraftBatchReserveSimulation {
  const startingReserves = new Map(currentReserves ?? []);
  const startingDebts = new Map(outgoingDebtInput ?? []);
  for (const [id, amount] of startingDebts) {
    if (amount === 0n) startingDebts.delete(id);
  }
  const state: DraftBatchReserveSimulation = {
    issues: [],
    reservesByToken: new Map(startingReserves),
    outgoingDebtByToken: new Map(startingDebts),
    deficitByToken: new Map(),
  };
  if (!batches.length) return state;
  const rollback = (): DraftBatchReserveSimulation => ({
    issues: state.issues, reservesByToken: startingReserves, outgoingDebtByToken: startingDebts, deficitByToken: new Map(),
  });
  const entityId = toEntityId(entityIdInput);
  const settlements = batches.flatMap(batch => batch.settlements);
  const { queues, incomplete } = indexDebtQueues(entityId, settlements, startingDebts, outgoingDebts);
  const simulation: Simulation = {
    state, deficitOrigins: new Map(),
    forgivenessQueues: queues,
    incompleteDebtTokens: incomplete,
    ...(lockedOwnControl ? { lockedOwnControl } : {}),
  };
  for (const batch of batches) {
    if (!simulateCall(simulation, entityId, batch)) return rollback();
    afterCall?.(batch, state);
  }
  return state;
}

function simulateCall(simulation: Simulation, entityId: string, batch: JBatch): boolean {
  const { state } = simulation;
  const settlementDebtSweeps = new Map<number, DebtSweep>();

  for (const op of batch.externalTokenToReserve) {
    const target = op.entity ? toEntityId(op.entity) : entityId;
    if (target === entityId) creditInitiator(simulation, op.internalTokenId, op.amount);
  }
  for (const [index, op] of batch.reserveToReserve.entries()) {
    if (!spendOrRecordRevert(simulation, op.tokenId, op.amount, 'reserveToReserve', index, op.receivingEntity)) continue;
    if (toEntityId(op.receivingEntity) === entityId) creditInitiator(simulation, op.tokenId, op.amount);
  }
  const caps = new Map<number, bigint>();
  for (const [tokenId, queue] of simulation.forgivenessQueues) {
    // An earlier R2R would retire the referenced debt or leave an active debt and revert.
    if (queue.hasForgiveness) caps.set(tokenId, 0n);
  }
  if (caps.size) state.reserveToReserveCaps = caps;
  for (const op of batch.collateralToReserve) creditInitiator(simulation, op.tokenId, op.amount);

  // R2R can retire a referenced slot. All signed forgiveness then precedes
  // every settlement outflow sweep, even when it appears in a later settlement.
  if (!forgiveSettlementDebts(simulation, entityId, batch.settlements)) return false;
  for (const [index, settlement] of batch.settlements.entries()) {
    const isLeft = toEntityId(settlement.leftEntity) === entityId;
    const isRight = toEntityId(settlement.rightEntity) === entityId;
    for (const diff of settlement.diffs) {
      const ownDiff = isLeft ? diff.leftDiff : isRight ? diff.rightDiff : 0n;
      if (ownDiff >= 0n) continue;
      const swept = sweepOutgoingDebt(simulation, diff.tokenId);
      if (blockedByActiveDebt(state, swept, diff.tokenId, 'settlement', index, -ownDiff)) return false;
      const prior = settlementDebtSweeps.get(diff.tokenId);
      settlementDebtSweeps.set(diff.tokenId, {
        availableAfterDebt: swept.availableAfterDebt,
        debtClaimPaid: (prior?.debtClaimPaid ?? 0n) + swept.debtClaimPaid,
        remainingDebtAfterSweep: swept.remainingDebtAfterSweep,
      });
    }
  }
  for (const [index, settlement] of batch.settlements.entries()) {
    applySettlement(simulation, entityId, settlement, index, settlementDebtSweeps);
  }
  for (const [index, op] of batch.reserveToCollateral.entries()) {
    const amount = op.pairs.reduce((sum, pair) => sum + pair.amount, 0n);
    spendOrRecordRevert(simulation, op.tokenId, amount, 'reserveToCollateral', index, op.receivingEntity);
  }
  for (const [index, op] of batch.reserveToExternalToken.entries()) {
    spendOrRecordRevert(simulation, op.tokenId, op.amount, 'reserveToExternalToken', index, op.receivingEntity);
  }
  finalizeImplicitFlash(simulation);
  return state.issues.length === 0;
}
