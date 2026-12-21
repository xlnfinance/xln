use std::collections::{BTreeMap, BTreeSet};

use ethabi::ethereum_types::U256;
use num_bigint::{BigInt, Sign};

use crate::{DebtLedger, EntityKernelError};

use super::{JBatch, Settlement};

const DEBT_ENFORCEMENT_CHUNK: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DraftBatchReserveOpType {
    ReserveToReserve,
    Settlement,
    ReserveToCollateral,
    ReserveToExternalToken,
}

impl std::fmt::Display for DraftBatchReserveOpType {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::ReserveToReserve => "reserveToReserve",
            Self::Settlement => "settlement",
            Self::ReserveToCollateral => "reserveToCollateral",
            Self::ReserveToExternalToken => "reserveToExternalToken",
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LockedOwnControl {
    pub token_ids: BTreeSet<u16>,
    pub treasury_entity_id: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DraftBatchReserveIssue {
    pub token_id: u16,
    pub op_type: DraftBatchReserveOpType,
    pub op_index: usize,
    /// A signed forgiveness did not identify a live outgoing debt at settlement time.
    pub unresolved_debt_index: Option<U256>,
    pub required_amount: BigInt,
    pub available_after_debt: BigInt,
    pub debt_claim_paid: BigInt,
    pub remaining_debt_after_sweep: BigInt,
    /// Implicit flash credit this op opened that the batch never repaid
    /// (Depository reverts unless every deficit is zero at the end). Zero when
    /// the op itself is rejected on the spot.
    pub unrepaid_deficit: BigInt,
}

/// TS `describeReserveIssue`: the owner reads this text, and both engines refuse with it.
impl std::fmt::Display for DraftBatchReserveIssue {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Self {
            token_id,
            op_type,
            op_index,
            ..
        } = self;
        if let Some(debt) = self.unresolved_debt_index {
            return write!(
                formatter,
                "❌ Settlement {op_index} cannot forgive debt {debt} for token {token_id}"
            );
        }
        let purpose = match op_type {
            DraftBatchReserveOpType::ReserveToCollateral => " for collateral deposit",
            _ => "",
        };
        write!(
            formatter,
            "❌ Insufficient spendable reserve{purpose}: have {}, need {} token {token_id} ({op_type}[{op_index}])",
            self.available_after_debt, self.required_amount
        )
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DraftBatchReserveSimulation {
    pub issues: Vec<DraftBatchReserveIssue>,
    pub reserves_by_token: BTreeMap<u16, BigInt>,
    pub outgoing_debt_by_token: BTreeMap<u16, BigInt>,
    /// Depository `BatchScratch.deficit` for the initiator: reserve spent ahead
    /// of holding (only while the token has no outstanding debt). Inflows repay
    /// it first; every entry must be zero when the batch ends.
    pub flash_deficit_by_token: BTreeMap<u16, BigInt>,
}

#[derive(Clone, Debug)]
struct DebtSweep {
    available_after_debt: BigInt,
    debt_claim_paid: BigInt,
    remaining_debt_after_sweep: BigInt,
}

/// The op that first overdrew a token; reported if its deficit is never repaid.
#[derive(Clone, Debug)]
struct DeficitOrigin {
    sweep: DebtSweep,
    op_type: DraftBatchReserveOpType,
    op_index: usize,
    required_amount: BigInt,
}

#[derive(Clone, Debug)]
struct DebtSlot {
    creditor: String,
    created_seq: BigInt,
    remaining_amount: BigInt,
}

#[derive(Clone, Debug)]
struct DebtQueue {
    head: u64,
    slots: BTreeMap<u64, DebtSlot>,
}

type DeficitOrigins = BTreeMap<u16, DeficitOrigin>;

fn record_deficit_origin(
    origins: &mut DeficitOrigins,
    token_id: u16,
    sweep: DebtSweep,
    op_type: DraftBatchReserveOpType,
    op_index: usize,
    required_amount: BigInt,
) {
    origins.entry(token_id).or_insert(DeficitOrigin {
        sweep,
        op_type,
        op_index,
        required_amount,
    });
}

fn invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::CommitmentEncoding {
        detail: format!("J_BATCH_RESERVE:{}", detail.into()),
    }
}

fn token(value: U256) -> Result<u16, EntityKernelError> {
    if value > U256::from(u16::MAX) {
        return Err(invalid(format!("TOKEN_ID_UNSUPPORTED:{value}")));
    }
    Ok(value.as_u32() as u16)
}

fn amount(value: U256) -> BigInt {
    let mut bytes = [0_u8; 32];
    value.to_big_endian(&mut bytes);
    BigInt::from_bytes_be(Sign::Plus, &bytes)
}

fn hex_word(word: &[u8; 32]) -> String {
    format!("0x{}", hex::encode(word))
}

fn read(source: &BTreeMap<u16, BigInt>, token_id: u16) -> BigInt {
    source.get(&token_id).cloned().unwrap_or_default()
}

fn write(target: &mut BTreeMap<u16, BigInt>, token_id: u16, value: BigInt) {
    if value == BigInt::from(0) {
        target.remove(&token_id);
    } else {
        target.insert(token_id, value);
    }
}

fn add(target: &mut BTreeMap<u16, BigInt>, token_id: u16, value: BigInt) {
    write(target, token_id, read(target, token_id) + value);
}

fn spendable(state: &DraftBatchReserveSimulation, token_id: u16) -> BigInt {
    let reserve = read(&state.reserves_by_token, token_id);
    let debt = read(&state.outgoing_debt_by_token, token_id);
    if reserve > debt {
        reserve - debt
    } else {
        BigInt::from(0)
    }
}

fn is_locked_own_control(locked: Option<&LockedOwnControl>, token_id: u16) -> bool {
    locked.is_some_and(|cfg| cfg.token_ids.contains(&token_id))
}

fn is_blocked_control_outflow(
    locked: Option<&LockedOwnControl>,
    token_id: u16,
    op_type: DraftBatchReserveOpType,
    receiving_entity: Option<&[u8; 32]>,
) -> bool {
    let Some(cfg) = locked else {
        return false;
    };
    if !cfg.token_ids.contains(&token_id) {
        return false;
    }
    !(op_type == DraftBatchReserveOpType::ReserveToExternalToken
        && receiving_entity.is_some_and(|target| *target == cfg.treasury_entity_id))
}

fn index_debt_queues(
    entity_hex: &str,
    tokens: &BTreeSet<u16>,
    totals: &BTreeMap<u16, BigInt>,
    ledger: Option<&DebtLedger>,
) -> (BTreeMap<u16, DebtQueue>, BTreeSet<u16>) {
    let mut queues = BTreeMap::new();
    let mut incomplete = BTreeSet::new();
    let Some(ledger) = ledger else {
        return (queues, incomplete);
    };
    let mut by_token: BTreeMap<u16, BTreeMap<u64, DebtSlot>> = BTreeMap::new();
    for entry in ledger.iter() {
        if entry.debtor.to_ascii_lowercase() != entity_hex || entry.remaining_amount <= 0.into() {
            continue;
        }
        let Ok(token_id) = u16::try_from(entry.token_id) else {
            continue;
        };
        if !tokens.contains(&token_id) {
            continue;
        }
        if by_token
            .entry(token_id)
            .or_default()
            .insert(
                entry.current_debt_index,
                DebtSlot {
                    creditor: entry.creditor.to_ascii_lowercase(),
                    created_seq: entry.created_seq.clone(),
                    remaining_amount: entry.remaining_amount.clone(),
                },
            )
            .is_some()
        {
            incomplete.insert(token_id);
        }
    }
    for &token_id in tokens {
        if incomplete.contains(&token_id) {
            continue;
        }
        let slots = by_token.remove(&token_id).unwrap_or_default();
        let total: BigInt = slots
            .values()
            .map(|slot| slot.remaining_amount.clone())
            .sum();
        let expected = read(totals, token_id);
        if total == expected {
            let head = slots.keys().next().copied().unwrap_or(u64::MAX);
            queues.insert(token_id, DebtQueue { head, slots });
        } else if expected > BigInt::from(0) {
            incomplete.insert(token_id);
        }
    }
    (queues, incomplete)
}

fn sweep_queue(queue: &mut DebtQueue, reserve: &BigInt) -> BigInt {
    let mut paid = BigInt::from(0);
    for _ in 0..DEBT_ENFORCEMENT_CHUNK {
        if queue.slots.is_empty() {
            break;
        }
        let head = queue.head;
        queue.head = queue.head.saturating_add(1);
        let Some(slot) = queue.slots.get_mut(&head) else {
            continue;
        };
        let available = reserve - &paid;
        if available <= BigInt::from(0) {
            // Rewind head since reserve ran out before consuming this slot.
            queue.head = head;
            break;
        }
        if available < slot.remaining_amount {
            slot.remaining_amount -= &available;
            queue.head = head;
            return reserve.clone();
        }
        paid += &slot.remaining_amount;
        queue.slots.remove(&head);
    }
    paid
}

fn sweep(
    state: &mut DraftBatchReserveSimulation,
    queues: &mut BTreeMap<u16, DebtQueue>,
    incomplete: &BTreeSet<u16>,
    locked: Option<&LockedOwnControl>,
    token_id: u16,
) -> DebtSweep {
    let reserve = read(&state.reserves_by_token, token_id);
    let debt = read(&state.outgoing_debt_by_token, token_id);
    if is_locked_own_control(locked, token_id) {
        return DebtSweep {
            available_after_debt: spendable(state, token_id),
            debt_claim_paid: BigInt::from(0),
            remaining_debt_after_sweep: debt,
        };
    }
    let paid = if let Some(queue) = queues.get_mut(&token_id) {
        sweep_queue(queue, &reserve)
    } else if incomplete.contains(&token_id) {
        // Fail-closed: leaving full `outgoing_debt_by_token` intact ensures `spendable()`
        // subtracts the entire debt from reserves AND disables debt-free flash spending.
        BigInt::from(0)
    } else {
        reserve.clone().min(debt.clone())
    };
    let next_reserve = reserve - &paid;
    let remaining = debt - &paid;
    write(&mut state.reserves_by_token, token_id, next_reserve);
    write(
        &mut state.outgoing_debt_by_token,
        token_id,
        remaining.clone(),
    );
    DebtSweep {
        available_after_debt: spendable(state, token_id),
        debt_claim_paid: paid,
        remaining_debt_after_sweep: remaining,
    }
}

fn issue(
    state: &mut DraftBatchReserveSimulation,
    sweep: DebtSweep,
    token_id: u16,
    op_type: DraftBatchReserveOpType,
    op_index: usize,
    required_amount: BigInt,
    unrepaid_deficit: BigInt,
) {
    state.issues.push(DraftBatchReserveIssue {
        token_id,
        op_type,
        op_index,
        unresolved_debt_index: None,
        required_amount,
        available_after_debt: sweep.available_after_debt,
        debt_claim_paid: sweep.debt_claim_paid,
        remaining_debt_after_sweep: sweep.remaining_debt_after_sweep,
        unrepaid_deficit,
    });
}

/// `Account._increaseReserve` for the initiator: repay the open flash deficit
/// first, credit the remainder to the reserve.
fn inflow(
    state: &mut DraftBatchReserveSimulation,
    origins: &mut DeficitOrigins,
    token_id: u16,
    value: BigInt,
) {
    if value <= BigInt::from(0) {
        return;
    }
    let owed = read(&state.flash_deficit_by_token, token_id);
    let repaid = value.clone().min(owed.clone());
    let next_owed = &owed - &repaid;
    write(
        &mut state.flash_deficit_by_token,
        token_id,
        next_owed.clone(),
    );
    if owed > BigInt::from(0) && next_owed == BigInt::from(0) {
        origins.remove(&token_id);
    }
    add(&mut state.reserves_by_token, token_id, value - repaid);
}

/// `Account._canSpend`: the plain reserve net of outstanding debt, or unlimited
/// for a debt-free batch initiator (implicit flash, repaid before the end).
fn can_spend(state: &DraftBatchReserveSimulation, token_id: u16, value: &BigInt) -> bool {
    spendable(state, token_id) >= *value
        || read(&state.outgoing_debt_by_token, token_id) == BigInt::from(0)
}

/// `Account._decreaseReserve` after `_canSpend` passed: a shortfall becomes
/// initiator flash deficit and the reserve drops to zero. Returns whether a
/// deficit was opened.
fn decrease(state: &mut DraftBatchReserveSimulation, token_id: u16, value: BigInt) -> bool {
    let current = read(&state.reserves_by_token, token_id);
    if current >= value {
        write(&mut state.reserves_by_token, token_id, current - value);
        return false;
    }
    add(&mut state.flash_deficit_by_token, token_id, value - current);
    write(&mut state.reserves_by_token, token_id, BigInt::from(0));
    true
}

#[allow(clippy::too_many_arguments)]
fn spend_or_issue(
    state: &mut DraftBatchReserveSimulation,
    origins: &mut DeficitOrigins,
    queues: &mut BTreeMap<u16, DebtQueue>,
    incomplete: &BTreeSet<u16>,
    locked: Option<&LockedOwnControl>,
    token_id: u16,
    value: BigInt,
    op_type: DraftBatchReserveOpType,
    op_index: usize,
    receiving_entity: Option<&[u8; 32]>,
) -> bool {
    if is_blocked_control_outflow(locked, token_id, op_type, receiving_entity) {
        let debt = read(&state.outgoing_debt_by_token, token_id);
        issue(
            state,
            DebtSweep {
                available_after_debt: BigInt::from(0),
                debt_claim_paid: BigInt::from(0),
                remaining_debt_after_sweep: debt,
            },
            token_id,
            op_type,
            op_index,
            value,
            BigInt::from(0),
        );
        return false;
    }
    let swept = sweep(state, queues, incomplete, locked, token_id);
    if !can_spend(state, token_id, &value) {
        issue(
            state,
            swept,
            token_id,
            op_type,
            op_index,
            value,
            BigInt::from(0),
        );
        return false;
    }
    if decrease(state, token_id, value.clone()) {
        record_deficit_origin(origins, token_id, swept, op_type, op_index, value);
    }
    true
}

fn settlement_side(entity_id: &[u8; 32], settlement: &Settlement) -> Option<bool> {
    if &settlement.left_entity == entity_id {
        Some(true)
    } else if &settlement.right_entity == entity_id {
        Some(false)
    } else {
        None
    }
}

fn touched_tokens(batch: &JBatch) -> Result<BTreeSet<u16>, EntityKernelError> {
    let mut tokens = BTreeSet::new();
    for value in &batch.reserve_to_reserve {
        tokens.insert(token(value.token_id)?);
    }
    for value in &batch.reserve_to_collateral {
        tokens.insert(token(value.token_id)?);
    }
    for value in &batch.collateral_to_reserve {
        tokens.insert(token(value.token_id)?);
    }
    for value in &batch.external_token_to_reserve {
        tokens.insert(token(value.internal_token_id)?);
    }
    for value in &batch.reserve_to_external_token {
        tokens.insert(token(value.token_id)?);
    }
    for settlement in &batch.settlements {
        for value in &settlement.diffs {
            tokens.insert(token(value.token_id)?);
        }
        for forgive in &settlement.forgive_debts {
            tokens.insert(token(forgive.token_id)?);
        }
    }
    Ok(tokens)
}

fn forgive_settlement_debts(
    state: &mut DraftBatchReserveSimulation,
    queues: &mut BTreeMap<u16, DebtQueue>,
    entity_id: &[u8; 32],
    settlements: &[Settlement],
) -> Result<bool, EntityKernelError> {
    for (op_index, settlement) in settlements.iter().enumerate() {
        for forgive in &settlement.forgive_debts {
            let debtor = if forgive.left_is_debtor {
                &settlement.left_entity
            } else {
                &settlement.right_entity
            };
            if debtor != entity_id {
                continue;
            }
            let creditor_hex = hex_word(if forgive.left_is_debtor {
                &settlement.right_entity
            } else {
                &settlement.left_entity
            });
            let token_id = token(forgive.token_id)?;
            let outstanding = read(&state.outgoing_debt_by_token, token_id);
            let debt_index = if forgive.debt_index > U256::from(u64::MAX) {
                None
            } else {
                Some(forgive.debt_index.as_u64())
            };
            let created_seq = amount(forgive.created_seq);
            let matched = debt_index.and_then(|idx| {
                let queue = queues.get(&token_id)?;
                let slot = queue.slots.get(&idx)?;
                (!settlement.sig.is_empty()
                    && slot.creditor == creditor_hex
                    && slot.created_seq == created_seq)
                    .then_some((idx, slot.remaining_amount.clone()))
            });
            let Some((idx, remaining_amount)) = matched else {
                issue(
                    state,
                    DebtSweep {
                        available_after_debt: spendable(state, token_id),
                        debt_claim_paid: BigInt::from(0),
                        remaining_debt_after_sweep: outstanding,
                    },
                    token_id,
                    DraftBatchReserveOpType::Settlement,
                    op_index,
                    BigInt::from(0),
                    BigInt::from(0),
                );
                if let Some(issue) = state.issues.last_mut() {
                    issue.unresolved_debt_index = Some(forgive.debt_index);
                }
                return Ok(false);
            };
            if let Some(queue) = queues.get_mut(&token_id) {
                queue.slots.remove(&idx);
                if queue.head == idx {
                    queue.head = queue.head.saturating_add(1);
                }
            }
            write(
                &mut state.outgoing_debt_by_token,
                token_id,
                outstanding - remaining_amount,
            );
        }
    }
    Ok(true)
}

/// TS `draftFreeReserves`: reserve per token that the draft leaves spendable after its own
/// operations and the open debts; none when the draft does not fit.
pub(crate) fn draft_free_reserves(
    entity_id: [u8; 32],
    current_reserves: &BTreeMap<u16, BigInt>,
    batch: &JBatch,
    outgoing_debts: Option<&DebtLedger>,
) -> Result<BTreeMap<u16, BigInt>, EntityKernelError> {
    let simulation = simulate_draft_batch_reserve_availability(
        entity_id,
        current_reserves,
        batch,
        outgoing_debts,
    )?;
    if !simulation.issues.is_empty() {
        return Ok(BTreeMap::new());
    }
    let touched = touched_tokens(batch)?;
    let mut free = BTreeMap::new();
    for (&token_id, reserve) in &simulation.reserves_by_token {
        // The simulation tracks the debt of the tokens the draft moves; the rest still owe all of it.
        let debt = if touched.contains(&token_id) {
            read(&simulation.outgoing_debt_by_token, token_id)
        } else {
            outgoing_debts.map_or_else(BigInt::default, |ledger| {
                ledger.open_total(u64::from(token_id))
            })
        };
        if reserve > &debt {
            free.insert(token_id, reserve - debt);
        }
    }
    Ok(free)
}

pub fn simulate_draft_batch_reserve_availability(
    entity_id: [u8; 32],
    current_reserves: &BTreeMap<u16, BigInt>,
    batch: &JBatch,
    outgoing_debts: Option<&DebtLedger>,
) -> Result<DraftBatchReserveSimulation, EntityKernelError> {
    simulate_draft_batch_reserve_availability_with_control(
        entity_id,
        current_reserves,
        batch,
        outgoing_debts,
        None,
    )
}

pub fn simulate_draft_batch_reserve_availability_with_control(
    entity_id: [u8; 32],
    current_reserves: &BTreeMap<u16, BigInt>,
    batch: &JBatch,
    outgoing_debts: Option<&DebtLedger>,
    locked_own_control: Option<&LockedOwnControl>,
) -> Result<DraftBatchReserveSimulation, EntityKernelError> {
    let starting_reserves = current_reserves.clone();
    let tokens = touched_tokens(batch)?;
    let mut starting_debts = BTreeMap::new();
    if let Some(ledger) = outgoing_debts {
        for &token_id in &tokens {
            let total = ledger.open_total(u64::from(token_id));
            if total > BigInt::from(0) {
                starting_debts.insert(token_id, total);
            }
        }
    }
    let entity_hex = hex_word(&entity_id);
    let (mut queues, incomplete) =
        index_debt_queues(&entity_hex, &tokens, &starting_debts, outgoing_debts);
    let mut state = DraftBatchReserveSimulation {
        issues: Vec::new(),
        reserves_by_token: starting_reserves.clone(),
        outgoing_debt_by_token: starting_debts.clone(),
        flash_deficit_by_token: BTreeMap::new(),
    };
    let mut settlement_sweeps = BTreeMap::<u16, DebtSweep>::new();
    let mut deficit_origins = DeficitOrigins::new();

    // Same order as Depository._processBatch: inflows first, then outflows,
    // then the initiator's implicit flash deficit must be back to zero.
    for op in &batch.external_token_to_reserve {
        if op.entity == entity_id || op.entity == [0_u8; 32] {
            inflow(
                &mut state,
                &mut deficit_origins,
                token(op.internal_token_id)?,
                amount(op.amount),
            );
        }
    }
    for (index, op) in batch.reserve_to_reserve.iter().enumerate() {
        let token_id = token(op.token_id)?;
        let value = amount(op.amount);
        if spend_or_issue(
            &mut state,
            &mut deficit_origins,
            &mut queues,
            &incomplete,
            locked_own_control,
            token_id,
            value.clone(),
            DraftBatchReserveOpType::ReserveToReserve,
            index,
            Some(&op.receiving_entity),
        ) && op.receiving_entity == entity_id
        {
            inflow(&mut state, &mut deficit_origins, token_id, value);
        }
    }
    for op in &batch.collateral_to_reserve {
        inflow(
            &mut state,
            &mut deficit_origins,
            token(op.token_id)?,
            amount(op.amount),
        );
    }

    if !forgive_settlement_debts(&mut state, &mut queues, &entity_id, &batch.settlements)? {
        state.reserves_by_token = starting_reserves;
        state.outgoing_debt_by_token = starting_debts;
        state.flash_deficit_by_token = BTreeMap::new();
        return Ok(state);
    }

    for settlement in &batch.settlements {
        let Some(is_left) = settlement_side(&entity_id, settlement) else {
            continue;
        };
        for diff in &settlement.diffs {
            let own = if is_left {
                &diff.left_diff
            } else {
                &diff.right_diff
            };
            if own.sign() != Sign::Minus {
                continue;
            }
            let token_id = token(diff.token_id)?;
            let swept = sweep(
                &mut state,
                &mut queues,
                &incomplete,
                locked_own_control,
                token_id,
            );
            settlement_sweeps
                .entry(token_id)
                .and_modify(|prior| {
                    prior.available_after_debt = swept.available_after_debt.clone();
                    prior.debt_claim_paid += &swept.debt_claim_paid;
                    prior.remaining_debt_after_sweep = swept.remaining_debt_after_sweep.clone();
                })
                .or_insert(swept);
        }
    }
    for (index, settlement) in batch.settlements.iter().enumerate() {
        let Some(is_left) = settlement_side(&entity_id, settlement) else {
            continue;
        };
        let mut failed = false;
        for diff in &settlement.diffs {
            let own = if is_left {
                &diff.left_diff
            } else {
                &diff.right_diff
            };
            if own.sign() != Sign::Minus {
                continue;
            }
            let token_id = token(diff.token_id)?;
            let required = -own.clone();
            if is_blocked_control_outflow(
                locked_own_control,
                token_id,
                DraftBatchReserveOpType::Settlement,
                None,
            ) {
                let remaining_debt = read(&state.outgoing_debt_by_token, token_id);
                let swept = settlement_sweeps.get(&token_id);
                issue(
                    &mut state,
                    DebtSweep {
                        available_after_debt: BigInt::from(0),
                        debt_claim_paid: swept
                            .map(|prior| prior.debt_claim_paid.clone())
                            .unwrap_or_default(),
                        remaining_debt_after_sweep: remaining_debt,
                    },
                    token_id,
                    DraftBatchReserveOpType::Settlement,
                    index,
                    required,
                    BigInt::from(0),
                );
                failed = true;
                break;
            }
            let available = spendable(&state, token_id);
            if !can_spend(&state, token_id, &required) {
                let swept = settlement_sweeps
                    .get(&token_id)
                    .cloned()
                    .unwrap_or(DebtSweep {
                        available_after_debt: available,
                        debt_claim_paid: BigInt::from(0),
                        remaining_debt_after_sweep: read(&state.outgoing_debt_by_token, token_id),
                    });
                issue(
                    &mut state,
                    swept,
                    token_id,
                    DraftBatchReserveOpType::Settlement,
                    index,
                    required,
                    BigInt::from(0),
                );
                failed = true;
                break;
            }
        }
        if failed {
            continue;
        }
        for diff in &settlement.diffs {
            let own = if is_left {
                diff.left_diff.clone()
            } else {
                diff.right_diff.clone()
            };
            let token_id = token(diff.token_id)?;
            if own.sign() == Sign::Minus {
                let required = -own;
                let swept = DebtSweep {
                    available_after_debt: read(&state.reserves_by_token, token_id),
                    debt_claim_paid: settlement_sweeps
                        .get(&token_id)
                        .map(|prior| prior.debt_claim_paid.clone())
                        .unwrap_or_default(),
                    remaining_debt_after_sweep: read(&state.outgoing_debt_by_token, token_id),
                };
                if decrease(&mut state, token_id, required.clone()) {
                    record_deficit_origin(
                        &mut deficit_origins,
                        token_id,
                        swept,
                        DraftBatchReserveOpType::Settlement,
                        index,
                        required,
                    );
                }
            } else {
                inflow(&mut state, &mut deficit_origins, token_id, own);
            }
        }
    }
    for (index, op) in batch.reserve_to_collateral.iter().enumerate() {
        let total = op
            .pairs
            .iter()
            .fold(BigInt::from(0), |sum, pair| sum + amount(pair.amount));
        spend_or_issue(
            &mut state,
            &mut deficit_origins,
            &mut queues,
            &incomplete,
            locked_own_control,
            token(op.token_id)?,
            total,
            DraftBatchReserveOpType::ReserveToCollateral,
            index,
            Some(&op.receiving_entity),
        );
    }
    for (index, op) in batch.reserve_to_external_token.iter().enumerate() {
        spend_or_issue(
            &mut state,
            &mut deficit_origins,
            &mut queues,
            &incomplete,
            locked_own_control,
            token(op.token_id)?,
            amount(op.amount),
            DraftBatchReserveOpType::ReserveToExternalToken,
            index,
            Some(&op.receiving_entity),
        );
    }
    let deficits: Vec<(u16, BigInt)> = state
        .flash_deficit_by_token
        .iter()
        .filter(|(_, owed)| **owed != BigInt::from(0))
        .map(|(token_id, owed)| (*token_id, owed.clone()))
        .collect();
    // Depository._processBatch tail: every unrepaid deficit reverts the batch and
    // is reported against the op that opened it (same shape as TS).
    for (token_id, owed) in deficits {
        let origin = deficit_origins
            .get(&token_id)
            .cloned()
            .ok_or_else(|| invalid(format!("DEFICIT_WITHOUT_ORIGIN:{token_id}")))?;
        issue(
            &mut state,
            origin.sweep,
            token_id,
            origin.op_type,
            origin.op_index,
            origin.required_amount,
            owed,
        );
    }
    if !state.issues.is_empty() {
        state.reserves_by_token = starting_reserves;
        state.outgoing_debt_by_token = starting_debts;
        state.flash_deficit_by_token = BTreeMap::new();
    }
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::j_batch::{
        EntityAmount, ReserveToCollateral, ReserveToExternalToken, ReserveToReserve,
    };

    #[test]
    fn first_control_collateral_deposit_allowed_until_external_control_circulates() {
        let issuer = [0x12_u8; 32];
        let counterparty = [0x22_u8; 32];
        let mut treasury = [0_u8; 32];
        treasury[12..].copy_from_slice(&[0xab_u8; 20]);
        let reserves = BTreeMap::from([(7_u16, BigInt::from(9))]);

        let mut r2c_batch = JBatch::default();
        r2c_batch.reserve_to_collateral.push(ReserveToCollateral {
            token_id: U256::from(7),
            receiving_entity: issuer,
            pairs: vec![EntityAmount {
                entity: counterparty,
                amount: U256::from(5),
            }],
        });

        // Unlocked (before external C circulates): issuer's first C collateral deposit succeeds.
        let unlocked =
            simulate_draft_batch_reserve_availability(issuer, &reserves, &r2c_batch, None).unwrap();
        assert!(unlocked.issues.is_empty());
        assert_eq!(unlocked.reserves_by_token.get(&7), Some(&BigInt::from(4)));

        // Locked (external C circulates): r2c, r2r, and non-treasury r2e fail; treasury r2e passes.
        let locked = LockedOwnControl {
            token_ids: BTreeSet::from([7_u16]),
            treasury_entity_id: treasury,
        };
        let locked_r2c = simulate_draft_batch_reserve_availability_with_control(
            issuer,
            &reserves,
            &r2c_batch,
            None,
            Some(&locked),
        )
        .unwrap();
        assert_eq!(locked_r2c.issues.len(), 1);
        assert_eq!(
            locked_r2c.issues[0].op_type,
            DraftBatchReserveOpType::ReserveToCollateral
        );

        let mut r2r_batch = JBatch::default();
        r2r_batch.reserve_to_reserve.push(ReserveToReserve {
            receiving_entity: counterparty,
            token_id: U256::from(7),
            amount: U256::from(5),
        });
        let locked_r2r = simulate_draft_batch_reserve_availability_with_control(
            issuer,
            &reserves,
            &r2r_batch,
            None,
            Some(&locked),
        )
        .unwrap();
        assert_eq!(locked_r2r.issues.len(), 1);
        assert_eq!(
            locked_r2r.issues[0].op_type,
            DraftBatchReserveOpType::ReserveToReserve
        );

        let mut r2e_treasury = JBatch::default();
        r2e_treasury
            .reserve_to_external_token
            .push(ReserveToExternalToken {
                receiving_entity: treasury,
                token_id: U256::from(7),
                amount: U256::from(5),
            });
        let allowed_r2e = simulate_draft_batch_reserve_availability_with_control(
            issuer,
            &reserves,
            &r2e_treasury,
            None,
            Some(&locked),
        )
        .unwrap();
        assert!(allowed_r2e.issues.is_empty());
        assert_eq!(
            allowed_r2e.reserves_by_token.get(&7),
            Some(&BigInt::from(4))
        );
    }
}
