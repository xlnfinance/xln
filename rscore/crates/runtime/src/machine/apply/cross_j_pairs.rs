//! A cross-market swap commits on two Accounts of two Entities. One leg alone would move money on
//! one jurisdiction only, so a leg reaches Account consensus next to its sibling or not at all.
//! Do not split the pair into two messages: `sequential_legs_loses` in proofs/lean/CrossJ.lean is
//! the run in which the user then loses the whole amount.
//! Parity target: `core/runtime/frame/cross-j/atomic-admission.ts`.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::{Value, json};
use xln_rscore_batch::{AccountId, AccountInputKind};
use xln_rscore_engine::AccountTx;
use xln_rscore_entity_kernel::ResidentEntityConsensusReplica;

use super::super::types::{EntityPendingWork, RuntimeAtomicCrossJurisdictionPair as Marker};
use super::super::{
    AppliedRuntimeInput, RuntimeEntityInput, RuntimeEntityKey, RuntimeEntityState,
    RuntimeMachineError, RuntimeMempool, RuntimeReplica,
};
use super::{AppliedEntityGroup, EntityApplySlot, input_merge};
use crate::cross_j_cohort::CrossFrame;
use crate::tagged_json::tagged_json_from_canonical_value;

/// One bilateral Account frame, as an input names it.
#[derive(Clone, Copy)]
pub(super) struct AccountFrameName {
    account: AccountId,
    height: u64,
    hash: [u8; 32],
}

/// An Account input that carries cross-market work.
struct Leg {
    input: usize,
    /// Position among the Entity transactions of its input.
    tx: usize,
    phase: &'static str,
    committed: bool,
    txs: Vec<Value>,
}

/// Position of an Account input in its Entity input, and the frame it settles in this phase.
fn named_frames(
    input: &RuntimeEntityInput,
    phase: &str,
) -> impl Iterator<Item = (usize, AccountFrameName)> {
    input.pending_work().iter().filter_map(move |work| {
        let EntityPendingWork::Account { row, .. } = work else {
            return None;
        };
        let (height, hash) = match (&row.input.kind, phase) {
            (AccountInputKind::AckFrame { frame, .. }, "proposal") => {
                (frame.frame.height, frame.state_hash)
            }
            (
                AccountInputKind::Ack(ack) | AccountInputKind::AckFrame { ack: Some(ack), .. },
                "ack",
            ) => (ack.height, ack.frame_hash),
            _ => return None,
        };
        let account = row.account_id;
        Some((
            usize::try_from(row.operation_index).ok()?,
            AccountFrameName {
                account,
                height,
                hash,
            },
        ))
    })
}

/// `None` unless the leg carries exactly one Account input and that input names a frame.
pub(super) fn expected_account_frame(leg: &RuntimeEntityInput) -> Option<AccountFrameName> {
    let phase = &leg.atomic_pair()?.phase;
    (leg.account_input_count() == 1)
        .then(|| named_frames(leg, phase).next())
        .flatten()
        .map(|(_, name)| name)
}

fn wire_tx(tx: &AccountTx) -> Result<Value, RuntimeMachineError> {
    let (AccountTx::CrossPullLock { data } | AccountTx::CrossPullClose { data }) = tx else {
        return Ok(Value::Null);
    };
    let data = tagged_json_from_canonical_value(data)
        .map_err(|error| RuntimeMachineError::EntityInputEncoding(error.to_string()))?;
    Ok(json!({"type": tx.wire_name(), "data": data}))
}

/// A Hub settles what it proposed, so its legs are the peer's ACKs of its own cross-market frames.
/// Any other Entity is offered the proposals themselves.
fn cross_legs(
    replica: &mut RuntimeReplica,
    inputs: &[RuntimeEntityInput],
) -> Result<Vec<Leg>, RuntimeMachineError> {
    let mut named = BTreeMap::<_, BTreeMap<AccountId, Vec<_>>>::new();
    for (index, input) in inputs.iter().enumerate() {
        let key = RuntimeEntityKey::new(*input.entity_id(), input.signer_id())?;
        let entity = &replica
            .state
            .e_replicas
            .get(&key)
            .ok_or(RuntimeMachineError::EntityOwnerMismatch)?
            .entity;
        let trades = entity
            .cross_jurisdiction_swaps
            .as_ref()
            .is_some_and(|routes| !routes.is_empty());
        let hub = entity.profile.is_hub;
        if hub && !trades {
            continue;
        }
        let phase = if hub { "ack" } else { "proposal" };
        for (tx, name) in named_frames(input, phase) {
            let offered = (!hub)
                .then(|| &input.canonical()["entityTxs"][tx]["data"]["proposal"]["frame"])
                .and_then(|frame| frame["accountTxs"].as_array());
            if hub || offered.is_some_and(|txs| CrossFrame::read(txs, "proposal").is_some()) {
                let rows = named.entry(key.clone()).or_default();
                let rows = rows.entry(name.account).or_default();
                rows.push((index, tx, phase, name, offered));
            }
        }
    }
    let mut legs = Vec::new();
    for (key, accounts) in named {
        let live = replica
            .e_replicas
            .get_mut(&key)
            .ok_or(RuntimeMachineError::EntityOwnerMismatch)?;
        let frames = live.accounts.cross_j_frames(
            accounts
                .iter()
                .map(|(account, rows)| {
                    let names = rows.iter().map(|(.., name, _)| (name.height, name.hash));
                    (*account, names.collect())
                })
                .collect(),
        )?;
        for (account, rows) in accounts {
            let held = frames
                .get(&account)
                .into_iter()
                .flatten()
                .map(Option::as_ref);
            let held = held.chain(std::iter::repeat(None));
            for ((input, tx, phase, _, offered), held) in rows.into_iter().zip(held) {
                let txs = match (offered, held) {
                    (Some(txs), _) => txs.clone(),
                    (None, Some(frame)) => {
                        frame.txs.iter().map(wire_tx).collect::<Result<_, _>>()?
                    }
                    (None, None) => continue,
                };
                legs.push(Leg {
                    input,
                    tx,
                    phase,
                    committed: held.is_some_and(|frame| frame.committed),
                    txs,
                });
            }
        }
    }
    Ok(legs)
}

/// The envelope that carried an input: siblings share the peer and its Runtime frame.
fn envelope(input: &RuntimeEntityInput) -> (Option<&str>, String) {
    let frame = &input.canonical()["sourceRuntimeFrame"];
    (input.source_runtime_id(), frame.to_string())
}

/// Remove Account inputs, and the marker with them: the same pair can never form again.
/// `None` when nothing else was in the input.
fn without_account_inputs(
    input: &RuntimeEntityInput,
    dropped: &BTreeSet<usize>,
) -> Result<Option<RuntimeEntityInput>, RuntimeMachineError> {
    let mut wire = input.canonical().clone();
    let mut left = false;
    if let Some(fields) = wire.as_object_mut() {
        fields.remove("atomicCrossJurisdictionPair");
        left = fields.contains_key("jPrefixAttestations");
        if let Some(txs) = fields.get_mut("entityTxs").and_then(Value::as_array_mut) {
            let mut index = 0;
            txs.retain(|tx| {
                let keep = tx["type"] != "accountInput"
                    || !(dropped.is_empty() || dropped.contains(&index));
                index += 1;
                keep
            });
            left |= !txs.is_empty();
        }
    }
    left.then(|| RuntimeEntityInput::decode(wire)).transpose()
}

/// Admit each cross-market leg next to its exact sibling, and drop every lone, ambiguous or
/// mismatched leg before Account consensus. Other work in those inputs stays.
pub(super) fn admit(
    replica: &mut RuntimeReplica,
    inputs: Vec<RuntimeEntityInput>,
) -> Result<Vec<RuntimeEntityInput>, RuntimeMachineError> {
    let legs = cross_legs(replica, &inputs)?;
    if legs.is_empty() && inputs.iter().all(|input| input.atomic_pair().is_none()) {
        return Ok(inputs);
    }
    let lanes = input_merge::merge_positions(&inputs);
    let lone = |input: usize| inputs[input].account_input_count() == 1;
    let mut dropped = BTreeMap::<usize, BTreeSet<usize>>::new();
    // A byte-exact repeat of a committed frame moves nothing, so it needs no sibling.
    let mut repeated = BTreeSet::new();
    let mut crowd = BTreeMap::<usize, usize>::new();
    let mut cohorts = BTreeMap::<_, Vec<_>>::new();
    for leg in &legs {
        let Some(frame) = CrossFrame::read(&leg.txs, leg.phase) else {
            continue;
        };
        if leg.committed {
            repeated.insert(leg.input);
            continue;
        }
        dropped.entry(leg.input).or_default().insert(leg.tx);
        *crowd.entry(lanes[leg.input]).or_default() += 1;
        let cohort = (frame.key.clone(), envelope(&inputs[leg.input]));
        cohorts
            .entry(cohort)
            .or_default()
            .push((leg.input, leg.phase, frame));
    }
    let mut pairs = BTreeMap::new();
    for ((key, _), cohort) in &cohorts {
        let [(left, phase, left_frame), (right, _, right_frame)] = cohort.as_slice() else {
            continue;
        };
        if [left, right]
            .iter()
            .all(|leg| crowd[&lanes[**leg]] == 1 && lone(**leg))
            && inputs[*left].entity_id() != inputs[*right].entity_id()
            && left_frame.pairs_with(right_frame)
        {
            let marker = Marker {
                phase: (*phase).to_owned(),
                pair_key: key.clone(),
            };
            let (first, second) = (*left.min(right), *left.max(right));
            pairs.insert(first, (second, marker));
            dropped.remove(left);
            dropped.remove(right);
        }
    }
    // The authenticated marker survives when a corrupt ACK names no frame of ours. It still
    // promises two legs, so it must not slip past this gate as ordinary work.
    let mut marked = BTreeMap::<_, Vec<usize>>::new();
    for (index, input) in inputs.iter().enumerate() {
        if let Some(marker) = input.atomic_pair() {
            let cohort = (&marker.phase, &marker.pair_key, envelope(input));
            marked.entry(cohort).or_default().push(index);
        }
    }
    for group in marked.values() {
        let whole = matches!(group.as_slice(), [first, second]
            if pairs.get(first).is_some_and(|(sibling, _)| sibling == second)
                || [first, second].iter().all(|leg| repeated.contains(leg) && lone(**leg)));
        if !whole {
            for leg in group {
                dropped.entry(*leg).or_default();
            }
        }
    }
    pairs
        .retain(|first, (second, _)| !dropped.contains_key(first) && !dropped.contains_key(second));
    let seconds = pairs
        .values()
        .map(|(second, _)| *second)
        .collect::<BTreeSet<_>>();
    let mut inputs = inputs.into_iter().map(Some).collect::<Vec<_>>();
    let mut admitted = Vec::with_capacity(inputs.len());
    for index in 0..inputs.len() {
        if seconds.contains(&index) {
            continue;
        }
        let Some(input) = inputs[index].take() else {
            continue;
        };
        if let Some(txs) = dropped.get(&index) {
            eprintln!(
                "RSCORE_CROSS_J_LEG_DROPPED:entity={}:from={}",
                super::render_word(input.entity_id()),
                input.source_runtime_id().unwrap_or("local"),
            );
            admitted.extend(without_account_inputs(&input, txs)?);
            continue;
        }
        let Some((second, marker)) = pairs.remove(&index) else {
            admitted.push(input);
            continue;
        };
        for leg in [Some(input), inputs[second].take()].into_iter().flatten() {
            admitted.push(with_marker(leg, &marker)?);
        }
    }
    Ok(admitted)
}

fn with_marker(
    leg: RuntimeEntityInput,
    marker: &Marker,
) -> Result<RuntimeEntityInput, RuntimeMachineError> {
    if leg.atomic_pair() == Some(marker) {
        return Ok(leg);
    }
    let mut wire = leg.into_parts().0;
    wire["atomicCrossJurisdictionPair"] =
        json!({"phase": marker.phase, "pairKey": marker.pair_key});
    RuntimeEntityInput::decode(wire)
}

/// One leg's Entity before the pair ran, kept until both legs are known to commit.
pub(super) struct LegRestorePoint {
    state: RuntimeEntityState,
    entity_consensus: ResidentEntityConsensusReplica,
    replica_metadata: Value,
    entity_mempool: VecDeque<EntityPendingWork>,
    last_materialized_height: u64,
}

impl LegRestorePoint {
    pub(super) fn take(slot: &mut EntityApplySlot) -> Self {
        // From here on an abort can only undo what the pair did.
        slot.replica.accounts.complete_entity_round();
        Self {
            state: slot.state.clone(),
            entity_consensus: slot.replica.entity_consensus.clone(),
            replica_metadata: slot.replica.replica_metadata.clone(),
            entity_mempool: slot.replica.entity_mempool.clone(),
            last_materialized_height: slot.replica.last_materialized_height,
        }
    }

    pub(super) fn restore(
        self,
        applied: AppliedEntityGroup,
    ) -> Result<EntityApplySlot, RuntimeMachineError> {
        let mut replica = applied.replica;
        replica.accounts.abort_entity_round()?;
        replica.entity_consensus = self.entity_consensus;
        replica.replica_metadata = self.replica_metadata;
        replica.entity_mempool = self.entity_mempool;
        replica.last_materialized_height = self.last_materialized_height;
        Ok(EntityApplySlot {
            state: self.state,
            replica,
        })
    }
}

pub(super) fn leg_committed(
    applied: &mut AppliedEntityGroup,
    expected: Option<AccountFrameName>,
) -> Result<bool, RuntimeMachineError> {
    let Some(name) = expected.filter(|_| applied.outputs.is_some()) else {
        return Ok(false);
    };
    if applied.account_commits.iter().any(|commit| {
        commit.account_id == name.account
            && commit.frame_height == name.height
            && commit.state_hash == name.hash
    }) {
        return Ok(true);
    }
    let names = vec![(name.account, vec![(name.height, name.hash)])];
    let held = applied.replica.accounts.cross_j_frames(names)?;
    let mut held = held.into_values().flatten().flatten();
    Ok(held.any(|frame| frame.committed))
}

/// This evidence is kept only until Runtime resolves the staged pair.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum OpeningResult {
    Fresh,
    Refused,
    /// The input also carried an ACK that is no repayment, so only a refusal of both legs counts.
    RefusedAfterAck,
}

pub(super) fn opening_result(
    rows: &[xln_rscore_batch::AccountInputResult],
) -> Option<OpeningResult> {
    use xln_rscore_batch::AccountInputVerdict as Verdict;
    let [row] = rows else { return None };
    match &row.verdict {
        Verdict::FrameCommitted {
            rolled_back: None, ..
        } => Some(OpeningResult::Fresh),
        Verdict::FrameRefused { .. } => Some(OpeningResult::Refused),
        Verdict::AckFrameApplied { ack, frame }
            if matches!(
                ack.as_ref(),
                Verdict::AckCommitted { .. } | Verdict::AckAccepted { .. }
            ) =>
        {
            match frame.as_ref() {
                Verdict::FrameRefused {
                    target_repayment_prefix: true,
                    ..
                } => Some(OpeningResult::Refused),
                Verdict::FrameRefused { .. } => Some(OpeningResult::RefusedAfterAck),
                _ => None,
            }
        }
        _ => None,
    }
}

/// The Account refused the opening and answered with its unchanged state, signed again.
pub(super) fn refuses_opening(applied: &AppliedEntityGroup) -> bool {
    applied.outputs.is_some()
        && matches!(
            applied.opening_result,
            Some(OpeningResult::Refused | OpeningResult::RefusedAfterAck)
        )
}

fn opening(leg: &RuntimeEntityInput) -> Option<(&xln_rscore_batch::AccountInput, CrossFrame<'_>)> {
    let [EntityPendingWork::Account { row, .. }] = leg.pending_work() else {
        return None;
    };
    if leg.atomic_pair()?.phase != "proposal" || leg.j_prefix_attestation().is_some() {
        return None;
    }
    let txs =
        leg.canonical()["entityTxs"][0]["data"]["proposal"]["frame"]["accountTxs"].as_array()?;
    let frame = CrossFrame::read(txs, "proposal")?;
    (leg.atomic_pair()?.pair_key == frame.key).then_some((&row.input, frame))
}

/// Recheck both original inputs on replay too. The decision keeps only
/// the target refusal, plus the verified ACK of a partial payment if present.
pub(super) fn credit_refusal(
    source: &RuntimeEntityInput,
    target: &RuntimeEntityInput,
    left: &AppliedEntityGroup,
    right: &AppliedEntityGroup,
) -> Option<()> {
    use xln_rscore_entity_kernel::LocalEntityOutputTx;
    if left.opening_result != Some(OpeningResult::Fresh)
        || right.opening_result != Some(OpeningResult::Refused)
        || !source.is_sibling_leg(target)
        || envelope(source) != envelope(target)
        || [left, right].iter().any(|leg| {
            leg.selected_count != 1
                || leg.pending_count != 0
                || !leg.post_commit_j_actions.is_empty()
                || leg.synthetic_input.is_some()
                || leg.state.entity.profile.is_hub
        })
    {
        return None;
    }
    let (from, a) = opening(source)?;
    let (to, b) = opening(target)?;
    let AccountInputKind::AckFrame {
        ack: None,
        frame: src,
    } = &from.kind
    else {
        return None;
    };
    let AccountInputKind::AckFrame { frame: dst, .. } = &to.kind else {
        return None;
    };
    if !a.pairs_with(&b)
        || !matches!(src.frame.txs.as_slice(), [AccountTx::CrossPullLock { .. }])
        || !left.account_commits.iter().any(|commit| {
            commit.state_hash == src.state_hash && commit.frame_height == src.frame.height
        })
        || dst.frame.height <= 1
        || to.envelope.from_entity_id >= to.envelope.to_entity_id
    {
        return None;
    }
    dst.frame.isolated_target_token()?;
    let [reply] = right.outputs.as_ref()?.local_entity_outputs.as_slice() else {
        return None;
    };
    let [LocalEntityOutputTx::AccountInput(input)] = reply.entity_txs.as_slice() else {
        return None;
    };
    let AccountInputKind::Dispute(proof) = &input.kind else {
        return None;
    };
    let proposed = dst.dispute.as_ref()?;
    (input.envelope.from_entity_id == to.envelope.to_entity_id
        && input.envelope.to_entity_id == to.envelope.from_entity_id
        && proof.proposer_is_left
        && proposed.proposer_is_left
        && proposed.hanko.is_some()
        && proof.hanko.is_some()
        && proposed.nonce.checked_add(1) == Some(proof.nonce))
    .then_some(())
}

/// A refused pair ends the Runtime frame and leaves no WAL row, so replay cannot repeat the
/// proposals it forced out. Its other work and everything behind it open the next frame, ahead of
/// the inputs a cap or the height barrier already left there.
pub(super) fn withdraw(
    mempool: &mut RuntimeMempool,
    receipt: &mut AppliedRuntimeInput,
    timestamp: u64,
    inputs: Vec<RuntimeEntityInput>,
    drop_pair: bool,
) -> Result<(), RuntimeMachineError> {
    for (index, input) in inputs.into_iter().enumerate().rev() {
        receipt.entity_inputs -= 1;
        receipt.account_inputs -= input.account_input_count();
        receipt.canonical_wire_bytes -= input.canonical_wire_bytes();
        let kept = if drop_pair && index < 2 {
            without_account_inputs(&input, &BTreeSet::new())?
        } else {
            Some(input)
        };
        if let Some(input) = kept {
            mempool.entity_inputs.push_front(input);
        }
    }
    if !mempool.entity_inputs.is_empty() {
        mempool.queued_at.get_or_insert(timestamp);
    }
    Ok(())
}
