use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::Value;
use xln_rscore_protocol::CanonicalValue;

use super::{
    AppliedRuntimeInput, RuntimeEntityInput, RuntimeEntityKey, RuntimeFrameContext, RuntimeInput,
    RuntimeLimits, RuntimeMachineError, RuntimeMempool, RuntimeTx,
};

pub struct SelectedRuntimeFrame {
    pub runtime_txs: Vec<RuntimeTx>,
    pub entity_inputs: Vec<RuntimeEntityInput>,
    pub frame: RuntimeFrameContext,
    pub receipt: AppliedRuntimeInput,
}

fn checked_next(current: usize, added: usize) -> Result<usize, RuntimeMachineError> {
    current
        .checked_add(added)
        .ok_or(RuntimeMachineError::InputCountOverflow)
}

fn require_capacity(
    lane: &'static str,
    actual: usize,
    limit: usize,
) -> Result<(), RuntimeMachineError> {
    if actual > limit {
        return Err(RuntimeMachineError::MempoolCapacity {
            lane,
            actual,
            limit,
        });
    }
    Ok(())
}

/// Validate the whole ingress before appending any of it. A rejected batch
/// cannot leave a valid prefix in the Runtime FIFO.
pub fn enqueue_runtime_input(
    mempool: &mut RuntimeMempool,
    input: &mut RuntimeInput,
    limits: RuntimeLimits,
) -> Result<(), RuntimeMachineError> {
    let checkpoint_barriers = input
        .runtime_txs
        .iter()
        .filter(|tx| matches!(tx, RuntimeTx::CheckpointBarrier))
        .count();
    if checkpoint_barriers > 0
        && (checkpoint_barriers != 1
            || input.runtime_txs.len() != 1
            || !input.entity_inputs.is_empty())
    {
        return Err(RuntimeMachineError::CheckpointBarrierNotIsolated);
    }
    if let Some(RuntimeTx::Unsupported { kind }) = input
        .runtime_txs
        .iter()
        .find(|tx| matches!(tx, RuntimeTx::Unsupported { .. }))
    {
        return Err(RuntimeMachineError::UnsupportedRuntimeTx { kind: kind.clone() });
    }
    for entity_input in &input.entity_inputs {
        if entity_input.canonical_wire_bytes() == 0 {
            return Err(RuntimeMachineError::EmptyCanonicalWire);
        }
    }
    let runtime_txs = checked_next(mempool.runtime_txs.len(), input.runtime_txs.len())?;
    let entity_inputs = checked_next(mempool.entity_inputs.len(), input.entity_inputs.len())?;
    let total = checked_next(runtime_txs, entity_inputs)?;
    require_capacity("runtimeTxs", runtime_txs, limits.max_mempool_runtime_txs)?;
    require_capacity(
        "entityInputs",
        entity_inputs,
        limits.max_mempool_entity_inputs,
    )?;
    require_capacity("total", total, limits.max_mempool_total_items)?;

    mempool.runtime_txs.extend(input.runtime_txs.drain(..));
    mempool.entity_inputs.extend(input.entity_inputs.drain(..));
    if !mempool.is_empty() {
        mempool.queued_at = Some(match mempool.queued_at {
            Some(queued_at) => queued_at.max(input.frame.timestamp),
            None => input.frame.timestamp,
        });
    }
    Ok(())
}

fn cap_reached(current: usize, added: usize, cap: usize) -> Result<bool, RuntimeMachineError> {
    if cap == 0 {
        return Ok(false);
    }
    Ok(checked_next(current, added)? > cap)
}

/// Drain one whole-input FIFO prefix. An Entity input is atomic: no Account
/// row is split away from the envelope that authenticated and ordered it.
pub fn select_runtime_frame(
    mempool: &mut RuntimeMempool,
    limits: RuntimeLimits,
    entity_heights: &BTreeMap<RuntimeEntityKey, u64>,
    mut frame: RuntimeFrameContext,
    live: bool,
) -> Result<Option<SelectedRuntimeFrame>, RuntimeMachineError> {
    if mempool.is_empty() {
        return Ok(None);
    }
    frame.timestamp = mempool.queued_at.unwrap_or(frame.timestamp);
    // All fallible barrier and cap checks run against borrowed inputs.
    // Leave the complete FIFO and its clock intact even on a bad head.
    let blocked = entity_height_barrier(&mempool.entity_inputs, entity_heights, live)?;
    let mut selected_count = 0_usize;
    let mut account_inputs = 0_usize;
    let mut wire_bytes = 0_usize;

    let ready = mempool
        .entity_inputs
        .iter()
        .zip(&blocked)
        .filter_map(|(input, deferred)| (!deferred).then_some(input))
        .collect::<Vec<_>>();
    while let Some(front) = ready.get(selected_count) {
        // A cross-market pair enters one frame whole. Alone in the frame it may
        // exceed the input cap: its size is fixed, and it could never shrink.
        let pair = ready
            .get(selected_count + 1)
            .is_some_and(|next| front.is_sibling_leg(next));
        let unit = &ready[selected_count..selected_count + 1 + usize::from(pair)];
        let unit_account_inputs = unit.iter().map(|input| input.account_input_count()).sum();
        let next_account_inputs = checked_next(account_inputs, unit_account_inputs)?;
        let next_wire_bytes = unit
            .iter()
            .try_fold(wire_bytes, |total, input| {
                total.checked_add(input.canonical_wire_bytes())
            })
            .ok_or(RuntimeMachineError::WireBytesOverflow)?;
        let crowded = selected_count > 0
            && cap_reached(
                selected_count,
                unit.len(),
                limits.max_entity_inputs_per_frame,
            )?;
        if crowded
            || cap_reached(
                account_inputs,
                unit_account_inputs,
                limits.max_account_inputs_per_frame,
            )?
            || cap_reached(next_wire_bytes, 0, limits.max_entity_wire_bytes_per_frame)?
        {
            if selected_count == 0 {
                if limits.max_entity_wire_bytes_per_frame > 0
                    && next_wire_bytes > limits.max_entity_wire_bytes_per_frame
                {
                    return Err(RuntimeMachineError::HeadWireUnfittable {
                        actual: next_wire_bytes,
                        limit: limits.max_entity_wire_bytes_per_frame,
                    });
                }
                return Err(RuntimeMachineError::HeadAccountInputsUnfittable {
                    actual: next_account_inputs,
                    limit: limits.max_account_inputs_per_frame,
                });
            }
            break;
        }
        selected_count = checked_next(selected_count, unit.len())?;
        account_inputs = next_account_inputs;
        wire_bytes = next_wire_bytes;
    }

    let runtime_txs = mempool.runtime_txs.drain(..).collect::<Vec<_>>();
    let mut selected = Vec::with_capacity(selected_count);
    let mut height_deferred = VecDeque::new();
    for (input, deferred) in std::mem::take(&mut mempool.entity_inputs)
        .into_iter()
        .zip(blocked)
    {
        if deferred {
            height_deferred.push_back(input);
        } else if selected.len() < selected_count {
            selected.push(input);
        } else {
            mempool.entity_inputs.push_back(input);
        }
    }
    // TypeScript prepends each cap overflow ahead of the already-deferred
    // barrier tail, so the height tail keeps its position behind whatever the
    // frame caps sent back. The single Runtime FIFO stays the only store.
    mempool.entity_inputs.extend(height_deferred);
    if mempool.is_empty() {
        mempool.queued_at = None;
    }
    Ok(Some(SelectedRuntimeFrame {
        runtime_txs,
        receipt: AppliedRuntimeInput {
            entity_inputs: selected.len(),
            account_inputs,
            canonical_wire_bytes: wire_bytes,
            entity_txs_selected: 0,
            entity_txs_pending: 0,
            wakes: Vec::new(),
        },
        entity_inputs: selected,
        frame,
    }))
}

/// TS `entityInputMergeKey` over the resident input domain. Entity id and
/// signer id are fixed for this replica and normalized at decode, and a
/// resident input carries no precommit bundle or leader vote. The key only
/// decides which scheduled wakes collide, and no cross-market leg carries one,
/// so the transaction-origin suffix is enough: an input without `entityTxs`
/// shares the bare lane key, otherwise the authenticated `from` separates it.
fn merge_group(input: &RuntimeEntityInput) -> Option<String> {
    if !input.has_entity_txs() {
        return None;
    }
    Some(
        input
            .canonical()
            .get("from")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_lowercase(),
    )
}

/// A `scheduledWake` is computed from Entity-frame-start state. Its kind fixes
/// the transaction shape, so the retained wire data is the whole identity TS
/// compares.
fn scheduled_wake(input: &RuntimeEntityInput) -> Option<&CanonicalValue> {
    input.scheduled_wake()
}

/// Port of `core/runtime/mempool/entity-height-barrier.ts` for the single
/// resident entity+signer lane: one Runtime frame may make at most one new
/// certified Entity height durable. H and H+1 in one WAL frame would make
/// certified lineage unreplayable, so the tail stays in the Runtime FIFO and
/// is applied only after H is durably saved.
///
/// Resident admission rejects `proposedFrame` and `hashPrecommits` by field
/// name, so no input names an exact height: every one of them is a candidate
/// for exactly `entity_height + 1`, and the TS certificate-lane and
/// future-height branches cannot be reached here. What does occur is a second
/// wake: two different `scheduledWake` bodies inside one merge group were
/// computed from two different Entity frame starts, which closes the lane and
/// defers the whole remaining tail in arrival order.
struct LaneBarrier {
    accepted_group: Option<Option<String>>,
    accepted_wake: Option<CanonicalValue>,
    closed: bool,
}

/// After an answered cross-market pair, everything else its sender has for the same two Accounts waits for
/// the next Runtime frame. A user answers a pair once, but its next Account frame carries the same
/// ACK again and builds on that answer. Read in one frame, the two would compete for the ACK, or
/// the next frame would join an earlier input and overtake the pair. In the next frame it is an
/// ordinary successor with a repeated ACK. Only live work is held: the log has each frame as selected,
/// and it marks legs that arrived unmarked, so replay would hold work that live did not.
/// TS: `holdWorkBehindAnswers`.
pub(super) fn hold_work_behind_answers(
    inputs: &VecDeque<RuntimeEntityInput>,
    deferred: &mut [bool],
) {
    let is_answer =
        |input: &RuntimeEntityInput| input.atomic_pair().is_some_and(|pair| pair.phase == "ack");
    if !inputs.iter().any(is_answer) {
        return;
    }
    let accounts_of = |input: &RuntimeEntityInput| {
        let txs = input.canonical()["entityTxs"].as_array();
        txs.into_iter()
            .flatten()
            .filter(|tx| tx["type"] == "accountInput")
            .map(|tx| {
                let peer = tx["data"]["fromEntityId"].as_str().unwrap_or_default();
                (
                    input.source_runtime_id().map(str::to_owned),
                    *input.entity_id(),
                    peer.trim().to_lowercase(),
                )
            })
            .collect::<Vec<_>>()
    };
    let mut waiting = BTreeSet::new();
    let mut start = 0;
    while let Some(first) = inputs.get(start) {
        // A pair waits whole, so both its Accounts wait: a later frame of the free leg's Account must not overtake that leg.
        let pair = inputs
            .get(start + 1)
            .is_some_and(|next| first.is_sibling_leg(next));
        let unit = start..start + 1 + usize::from(pair);
        let accounts = inputs
            .range(unit.clone())
            .flat_map(accounts_of)
            .collect::<Vec<_>>();
        let held = deferred[unit.clone()].contains(&true)
            || accounts.iter().any(|account| waiting.contains(account));
        deferred[unit.clone()].fill(held);
        if held || inputs.range(unit.clone()).any(is_answer) {
            waiting.extend(accounts);
        }
        start = unit.end;
    }
}

fn entity_height_barrier(
    inputs: &VecDeque<RuntimeEntityInput>,
    entity_heights: &BTreeMap<RuntimeEntityKey, u64>,
    live: bool,
) -> Result<Vec<bool>, RuntimeMachineError> {
    let mut deferred = vec![false; inputs.len()];
    let mut lanes = BTreeMap::<RuntimeEntityKey, LaneBarrier>::new();
    for (input, blocked) in inputs.iter().zip(&mut deferred) {
        let key = RuntimeEntityKey::new(*input.entity_id(), input.signer_id())?;
        let height = entity_heights
            .get(&key)
            .ok_or(RuntimeMachineError::EntityOwnerMismatch)?;
        if height.checked_add(1).is_none() {
            return Err(RuntimeMachineError::EntityHeightOverflow);
        }
        let lane = lanes.entry(key).or_insert(LaneBarrier {
            accepted_group: None,
            accepted_wake: None,
            closed: false,
        });
        if lane.closed {
            *blocked = true;
            continue;
        }
        let group = merge_group(input);
        let wake = scheduled_wake(input);
        match lane.accepted_group.as_ref() {
            None => {
                lane.accepted_wake = wake.cloned();
                lane.accepted_group = Some(group);
            }
            // A distinct merge group on a lane that carries no height
            // certificate still collapses into this Entity frame.
            Some(accepted) if *accepted != group => {}
            Some(_) => match (wake, lane.accepted_wake.as_ref()) {
                (Some(wake), Some(accepted)) if wake != accepted => {
                    lane.closed = true;
                    *blocked = true;
                    continue;
                }
                (Some(wake), None) => lane.accepted_wake = Some(wake.clone()),
                _ => {}
            },
        }
    }
    if live {
        hold_work_behind_answers(inputs, &mut deferred);
    }
    // A pair waits whole when the barrier holds one of its legs.
    let mut leg = 0;
    while leg + 1 < inputs.len() {
        if !inputs[leg].is_sibling_leg(&inputs[leg + 1]) {
            leg += 1;
            continue;
        }
        let held = deferred[leg] || deferred[leg + 1];
        deferred[leg..leg + 2].fill(held);
        leg += 2;
    }
    Ok(deferred)
}
