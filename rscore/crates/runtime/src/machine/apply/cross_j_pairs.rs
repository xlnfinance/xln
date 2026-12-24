//! A cross-market swap commits on two Accounts of two Entities. One leg alone would move money on
//! one jurisdiction only, so a leg reaches Account consensus next to its sibling or not at all.
//! Do not split the pair into two messages: `sequential_legs_loses` in proofs/lean/CrossJ.lean is
//! the run in which the user then loses the whole amount.
//! The wallet answers an opening once: it signs both halves, or refuses both, or says nothing yet.
//! Parity targets: `core/runtime/frame/cross-j/atomic-admission.ts` and
//! `core/runtime/admit/entity-input-atomic.ts`.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::{Value, json};
use xln_rscore_batch::{AccountId, AccountInputKind};
use xln_rscore_engine::cross_j_route::{OpeningRefusal, is_opening_late};
use xln_rscore_engine::{AccountTx, CanonicalValue, IncomingFrame};
use xln_rscore_entity_kernel::{
    EntityStateSlice, ReceivedOpeningHalf, ResidentEntityConsensusReplica, is_opening_permitted,
    shares_opening_ladder,
};

use super::super::types::{EntityPendingWork, RuntimeAtomicCrossJurisdictionPair as Marker};
use super::super::{
    AppliedRuntimeInput, RuntimeEntityInput, RuntimeEntityKey, RuntimeEntityReplica,
    RuntimeEntityState, RuntimeMachineError, RuntimeMempool, RuntimeReplica,
};
use super::{AppliedEntityGroup, EntityApplySlot, input_merge};
use crate::cross_j_cohort::CrossFrame;
use crate::tagged_json::tagged_json_from_canonical_value;

/// One bilateral Account frame, as an input names it.
#[derive(Clone, Copy)]
struct AccountFrameName {
    account: AccountId,
    height: u64,
    hash: [u8; 32],
}

/// What a leg needs beside it in this Runtime frame.
#[derive(Clone, Copy, PartialEq, Eq)]
enum LegNeed {
    /// It moves money, so it needs its exact sibling.
    Sibling,
    /// A byte-exact repeat of a committed frame moves nothing.
    Repeat,
    /// Its order is over, so it travels alone.
    Nothing,
    /// It closes an order that is over while the other lock is still held here: no sibling makes it right.
    Unmet,
}

/// An Account input that carries cross-market work.
struct Leg {
    input: usize,
    /// Position among the Entity transactions of its input.
    tx: usize,
    phase: &'static str,
    need: LegNeed,
    /// A proposal above the committed head of its Account.
    is_ahead: bool,
    txs: Vec<Value>,
}

/// Position of an Account input in its Entity input, and the frame it settles in this phase. A
/// proposal comes with its frame.
fn named_frames<'a>(
    input: &'a RuntimeEntityInput,
    phase: &str,
) -> impl Iterator<Item = (usize, AccountFrameName, Option<&'a IncomingFrame>)> {
    input.pending_work().iter().filter_map(move |work| {
        let EntityPendingWork::Account { row, .. } = work else {
            return None;
        };
        let (height, hash, proposal) = match (&row.input.kind, phase) {
            (AccountInputKind::AckFrame { frame, .. }, "proposal") => {
                (frame.frame.height, frame.state_hash, Some(&**frame))
            }
            (
                AccountInputKind::Ack(ack) | AccountInputKind::AckFrame { ack: Some(ack), .. },
                "ack",
            ) => (ack.height, ack.frame_hash, None),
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
            proposal,
        ))
    })
}

/// One lock of a proposed frame.
struct OpeningLock<'a> {
    order_id: &'a str,
    is_source: bool,
    route: &'a CanonicalValue,
}

fn opening_locks(frame: &IncomingFrame) -> impl Iterator<Item = OpeningLock<'_>> {
    frame.frame.txs.iter().filter_map(|tx| {
        let AccountTx::CrossPullLock { data } = tx else {
            return None;
        };
        let route = data.field("route")?;
        Some(OpeningLock {
            order_id: route.text_field("orderId")?,
            is_source: data.text_field("leg")? == "source",
            route,
        })
    })
}

/// A lock that arrived in this Runtime frame, and the half that brought it.
struct ReceivedLock<'a> {
    input: usize,
    tx: usize,
    half: ReceivedOpeningHalf<'a>,
    lock: OpeningLock<'a>,
}

impl ReceivedLock<'_> {
    fn permission(&self) -> Option<&CanonicalValue> {
        let permissions = self.half.state.cross_jurisdiction_authorizations.as_ref()?;
        permissions.get(self.lock.order_id)
    }

    /// Both halves of an order lock its two legs.
    fn is_other_half_of(&self, other: &Self) -> bool {
        self.lock.order_id == other.lock.order_id && self.lock.is_source != other.lock.is_source
    }
}

fn entity_state<'a>(
    replica: &'a RuntimeReplica,
    input: &RuntimeEntityInput,
) -> Result<&'a EntityStateSlice, RuntimeMachineError> {
    let key = RuntimeEntityKey::new(*input.entity_id(), input.signer_id())?;
    let state = replica.state.e_replicas.get(&key);
    let state = state.ok_or(RuntimeMachineError::EntityOwnerMismatch)?;
    Ok(&state.entity)
}

/// Only a user is offered an opening. A lock that a user puts beside its ACK for a Hub is no reason to keep
/// that ACK without its sibling.
fn received_locks<'a>(
    replica: &'a RuntimeReplica,
    inputs: &'a [RuntimeEntityInput],
) -> Result<Vec<ReceivedLock<'a>>, RuntimeMachineError> {
    let mut locks = Vec::new();
    for (index, input) in inputs.iter().enumerate() {
        let state = entity_state(replica, input)?;
        if state.profile.is_hub {
            continue;
        }
        for work in input.pending_work() {
            let EntityPendingWork::Account { row, .. } = work else {
                continue;
            };
            let AccountInputKind::AckFrame { frame, .. } = &row.input.kind else {
                continue;
            };
            let tx = usize::try_from(row.operation_index)
                .map_err(|_| RuntimeMachineError::InputCountOverflow)?;
            let half = ReceivedOpeningHalf {
                state,
                signer_id: input.signer_id(),
                hub: &row.input.envelope.from_entity_id,
            };
            locks.extend(opening_locks(frame).map(|lock| ReceivedLock {
                input: index,
                tx,
                half,
                lock,
            }));
        }
    }
    Ok(locks)
}

/// The Account that a zero close of a Source lock must find without its Target lock: the user's
/// Target Entity in this Runtime, its Hub, and the Pull. `None` for any other close.
fn target_beside_zero_close(
    state: &EntityStateSlice,
    close: &CanonicalValue,
) -> Option<(RuntimeEntityKey, AccountId, String)> {
    let binding = close.field("crossJurisdiction")?;
    let is_zero_source =
        close.text_field("binary")? == "0x" && binding.text_field("leg")? == "source";
    let routes = state.cross_jurisdiction_swaps.as_ref()?;
    let route = routes
        .get(binding.text_field("orderId")?)
        .filter(|_| is_zero_source)?;
    let target = route.field("target")?;
    let user = super::parse_hex32(target.text_field("counterpartyEntityId")?)?;
    let hub = super::parse_hex32(target.text_field("entityId")?)?;
    let pull_id = route.field("targetPull")?.text_field("pullId")?;
    let key = RuntimeEntityKey::new(user, route.text_field("targetSignerId")?).ok()?;
    Some((key, AccountId::from_bytes(hub), pull_id.to_string()))
}

/// A frame of an order that did not open travels alone. With a lock the Account refuses all of it,
/// so no close in it moves anything. Without a lock it may only give back a lone Source lock in
/// full: with the Target lock still held here, the wallet would lose Source and keep nothing.
/// TS `travelsAlone`.
fn travels_alone(
    replica: &mut RuntimeReplica,
    input: &RuntimeEntityInput,
    frame: &IncomingFrame,
) -> Result<bool, RuntimeMachineError> {
    if frame.opening_refusal.is_none() {
        return Ok(false);
    }
    if opening_locks(frame).next().is_some() {
        return Ok(true);
    }
    for tx in &frame.frame.txs {
        let AccountTx::CrossPullClose { data } = tx else {
            continue;
        };
        let target = target_beside_zero_close(entity_state(replica, input)?, data);
        let Some((key, hub, pull_id)) = target else {
            return Ok(false);
        };
        let live = replica.e_replicas.get_mut(&key);
        let Some(live) = live.filter(|live| live.accounts.contains_account(hub)) else {
            return Ok(false);
        };
        let views = live
            .accounts
            .cross_j_materialization_views(vec![(hub, vec![pull_id])])?;
        if views.iter().any(|(_, view)| !view.pull_ids.is_empty()) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn wire_tx(tx: &AccountTx) -> Result<Value, RuntimeMachineError> {
    let (AccountTx::CrossPullLock { data } | AccountTx::CrossPullClose { data }) = tx else {
        return Ok(Value::Null);
    };
    let data = tagged_json_from_canonical_value(data)
        .map_err(|error| RuntimeMachineError::EntityInputEncoding(error.to_string()))?;
    Ok(json!({"type": tx.wire_name(), "data": data}))
}

/// The other half of an order that is over here was refused, so an ACK of this one has no partner.
/// Only the wallet that signed it loses.
fn is_over(state: &EntityStateSlice, tx: &AccountTx) -> bool {
    let routes = state.cross_jurisdiction_swaps.as_ref();
    let route = routes.and_then(|routes| routes.get(tx.cross_j_order_id()?));
    route.is_some_and(|route| route.field("openingRefusal").is_some())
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
        let entity = entity_state(replica, input)?;
        let trades = entity
            .cross_jurisdiction_swaps
            .as_ref()
            .is_some_and(|routes| !routes.is_empty());
        let hub = entity.profile.is_hub;
        if hub && !trades {
            continue;
        }
        let phase = if hub { "ack" } else { "proposal" };
        for (tx, name, proposal) in named_frames(input, phase) {
            let need = match proposal.filter(|frame| frame.opening_refusal.is_some()) {
                Some(frame) if travels_alone(replica, input, frame)? => LegNeed::Nothing,
                Some(_) => LegNeed::Unmet,
                None => LegNeed::Sibling,
            };
            let offered = (!hub)
                .then(|| &input.canonical()["entityTxs"][tx]["data"]["proposal"]["frame"])
                .and_then(|frame| frame["accountTxs"].as_array());
            if hub || offered.is_some_and(|txs| CrossFrame::read(txs, "proposal").is_some()) {
                let rows = named.entry(key.clone()).or_default();
                let rows = rows.entry(name.account).or_default();
                rows.push((index, tx, phase, name, offered, need));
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
                    let names = rows
                        .iter()
                        .map(|(_, _, _, name, ..)| (name.height, name.hash));
                    (*account, names.collect())
                })
                .collect(),
        )?;
        let state = replica.state.e_replicas.get(&key);
        let state = &state
            .ok_or(RuntimeMachineError::EntityOwnerMismatch)?
            .entity;
        for (account, rows) in accounts {
            let base = live.accounts.peer_base(account)?;
            let held = frames
                .get(&account)
                .into_iter()
                .flatten()
                .map(Option::as_ref);
            let held = held.chain(std::iter::repeat(None));
            for ((input, tx, phase, name, offered, need), held) in rows.into_iter().zip(held) {
                let txs: Vec<Value> = match (offered, held) {
                    (Some(txs), _) => txs.clone(),
                    (None, Some(frame)) => {
                        frame.txs.iter().map(wire_tx).collect::<Result<_, _>>()?
                    }
                    (None, None) => continue,
                };
                if CrossFrame::read(&txs, phase).is_none() {
                    continue;
                }
                let answers_an_end = offered.is_none()
                    && held.is_some_and(|frame| frame.txs.iter().any(|tx| is_over(state, tx)));
                let need = match need {
                    LegNeed::Sibling if held.is_some_and(|frame| frame.committed) => {
                        LegNeed::Repeat
                    }
                    LegNeed::Sibling if answers_an_end => LegNeed::Nothing,
                    need => need,
                };
                legs.push(Leg {
                    input,
                    tx,
                    phase,
                    need,
                    is_ahead: base.is_some_and(|base| name.height > base.current_height),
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

/// What an Account input is told when it found no sibling.
#[derive(Clone, Copy, PartialEq, Eq)]
enum LegAnswer {
    Keep,
    Drop,
    /// The Account refuses the whole frame for this reason.
    Refuse(OpeningRefusal),
}

/// Answer the Account inputs by their position and remove the marker: the same pair never forms again.
/// `None` when nothing else was in the input.
fn answered_input(
    input: &RuntimeEntityInput,
    answer: impl Fn(usize) -> LegAnswer,
) -> Result<Option<RuntimeEntityInput>, RuntimeMachineError> {
    let mut wire = input.canonical().clone();
    let mut left = false;
    if let Some(fields) = wire.as_object_mut() {
        fields.remove("atomicCrossJurisdictionPair");
        left = fields.contains_key("jPrefixAttestations");
        if let Some(txs) = fields.get_mut("entityTxs").and_then(Value::as_array_mut) {
            let mut index = 0;
            txs.retain_mut(|tx| {
                let answer = if tx["type"] == "accountInput" {
                    answer(index)
                } else {
                    LegAnswer::Keep
                };
                index += 1;
                if let LegAnswer::Refuse(reason) = answer {
                    tx["data"]["openingRefusal"] = json!(reason.as_str());
                }
                answer != LegAnswer::Drop
            });
            left |= !txs.is_empty();
        }
    }
    left.then(|| RuntimeEntityInput::decode(wire)).transpose()
}

/// Whether both user Entities still allow every order that the pair opens. TS `openingPairAuthorizationFailure`.
fn is_permitted_pair(
    replica: &RuntimeReplica,
    locks: &[ReceivedLock],
    pair: [usize; 2],
    timestamp: u64,
) -> bool {
    let locks = locks
        .iter()
        .filter(|lock| pair.contains(&lock.input))
        .collect::<Vec<_>>();
    let mut sources = locks.iter().filter(|lock| lock.lock.is_source);
    sources.all(|source| {
        let route = source.lock.route;
        let now = timestamp.max(source.half.state.timestamp);
        let target = locks.iter().find(|target| target.is_other_half_of(source));
        let is_permitted = target
            .is_some_and(|target| is_opening_permitted(&source.half, &target.half, route, now));
        let mut entities = replica.state.e_replicas.values();
        is_permitted && !entities.any(|live| shares_opening_ladder(&live.entity, route))
    })
}

/// Why the wallet refuses a half without a sibling, or `None` for a frame that opens nothing. Every
/// check looks at all halves of its orders before the next check, so both halves of a pair get one
/// reason. TS `unpairedOpeningRefusal`.
fn unpaired_refusal(locks: &[ReceivedLock], leg: &Leg, timestamp: u64) -> Option<OpeningRefusal> {
    let own = locks
        .iter()
        .filter(|lock| lock.input == leg.input && lock.tx == leg.tx)
        .collect::<Vec<_>>();
    if own.is_empty() {
        return None;
    }
    let is_named = |id: &str| own.iter().any(|lock| lock.lock.order_id == id);
    let halves = locks
        .iter()
        .filter(|lock| is_named(lock.lock.order_id))
        .collect::<Vec<_>>();
    if halves.iter().any(|lock| lock.permission().is_none()) {
        return Some(OpeningRefusal::NoPermission);
    }
    let is_late = halves.iter().any(|lock| {
        let now = timestamp.max(lock.half.state.timestamp);
        lock.permission()
            .is_some_and(|permission| is_opening_late(permission, now))
    });
    if is_late {
        return Some(OpeningRefusal::TooLate);
    }
    let is_alone = own
        .iter()
        .any(|lock| !halves.iter().any(|other| other.is_other_half_of(lock)));
    Some(if is_alone {
        OpeningRefusal::Alone
    } else {
        OpeningRefusal::Invalid
    })
}

/// Admit each cross-market leg next to its exact sibling. The wallet refuses any other new opening, so
/// the Hub can take it back. Every other lone, ambiguous or mismatched leg is dropped before Account
/// consensus. Other work in those inputs stays.
pub(super) fn admit(
    replica: &mut RuntimeReplica,
    mut inputs: Vec<RuntimeEntityInput>,
    timestamp: u64,
) -> Result<Vec<RuntimeEntityInput>, RuntimeMachineError> {
    // One envelope can wait here twice. Its second copy says nothing new, and would hide the pair.
    let mut seen = BTreeSet::new();
    inputs.retain(|input| {
        input.atomic_pair().is_none() || seen.insert(input.canonical().to_string())
    });
    let legs = cross_legs(replica, &inputs)?;
    if legs.is_empty() && inputs.iter().all(|input| input.atomic_pair().is_none()) {
        return Ok(inputs);
    }
    let locks = received_locks(replica, &inputs)?;
    let lanes = input_merge::merge_positions(&inputs);
    let lone = |input: usize| inputs[input].account_input_count() == 1;
    // Legs that need no sibling, by input: whether the leg repeats a committed frame.
    let mut free = BTreeMap::<usize, bool>::new();
    let mut crowd = BTreeMap::<usize, usize>::new();
    let mut cohorts = BTreeMap::<_, Vec<_>>::new();
    for leg in &legs {
        match leg.need {
            LegNeed::Repeat | LegNeed::Nothing => {
                free.insert(leg.input, leg.need == LegNeed::Repeat);
            }
            LegNeed::Unmet => {}
            LegNeed::Sibling => {
                let Some(frame) = CrossFrame::read(&leg.txs, leg.phase) else {
                    continue;
                };
                *crowd.entry(lanes[leg.input]).or_default() += 1;
                let cohort = (frame.key.clone(), envelope(&inputs[leg.input]));
                cohorts.entry(cohort).or_default().push((leg, frame));
            }
        }
    }
    let mut pairs = BTreeMap::new();
    let mut waiting = BTreeSet::new();
    for ((key, _), cohort) in &cohorts {
        let [(left, left_frame), (right, right_frame)] = cohort.as_slice() else {
            continue;
        };
        let pair = [left.input, right.input];
        if !pair.iter().all(|leg| lone(*leg))
            || inputs[left.input].entity_id() == inputs[right.input].entity_id()
            || !left_frame.pairs_with(right_frame)
            || !is_permitted_pair(replica, &locks, pair, timestamp)
        {
            continue;
        }
        // A good pair that shares its lane with other work comes again, and finds the lane free.
        if pair.iter().any(|leg| crowd[&lanes[*leg]] > 1) {
            waiting.extend(pair);
            continue;
        }
        let marker = Marker {
            phase: left.phase.to_owned(),
            pair_key: key.clone(),
        };
        let (first, second) = (left.input.min(right.input), left.input.max(right.input));
        pairs.insert(first, (second, marker));
    }
    let mut marked = BTreeMap::<_, Vec<usize>>::new();
    for (index, input) in inputs.iter().enumerate() {
        if let Some(marker) = input.atomic_pair() {
            let cohort = (&marker.phase, &marker.pair_key, envelope(input));
            marked.entry(cohort).or_default().push(index);
        }
    }
    let mut broken = BTreeSet::new();
    for group in marked.values() {
        let whole = matches!(group.as_slice(), [first, second]
            if pairs.get(first).is_some_and(|(sibling, _)| sibling == second)
                || [first, second]
                    .iter()
                    .all(|leg| free.get(*leg) == Some(&true) && lone(**leg)));
        if !whole {
            broken.extend(group.iter().copied());
        }
    }
    pairs.retain(|first, (second, _)| !broken.contains(first) && !broken.contains(second));
    let seconds = pairs
        .values()
        .map(|(second, _)| *second)
        .collect::<BTreeSet<_>>();
    let mut answers = BTreeMap::<usize, BTreeMap<usize, LegAnswer>>::new();
    for leg in &legs {
        let is_paired = pairs.contains_key(&leg.input) || seconds.contains(&leg.input);
        if is_paired || matches!(leg.need, LegNeed::Repeat | LegNeed::Nothing) {
            continue;
        }
        let answer = unpaired_refusal(&locks, leg, timestamp)
            .filter(|_| leg.is_ahead && !waiting.contains(&leg.input))
            .map_or(LegAnswer::Drop, LegAnswer::Refuse);
        let of_input = answers.entry(leg.input).or_default();
        of_input.insert(leg.tx, answer);
    }
    // The authenticated marker survives when a corrupt ACK names no frame of ours. It still
    // promises two legs, so it must not slip past this gate as ordinary work.
    for input in broken {
        answers.entry(input).or_default();
    }
    let mut inputs = inputs.into_iter().map(Some).collect::<Vec<_>>();
    let mut admitted = Vec::with_capacity(inputs.len());
    for index in 0..inputs.len() {
        if seconds.contains(&index) {
            continue;
        }
        let Some(input) = inputs[index].take() else {
            continue;
        };
        if let Some(legs) = answers.get(&index) {
            let others = if legs.is_empty() && !free.contains_key(&index) {
                LegAnswer::Drop
            } else {
                LegAnswer::Keep
            };
            if others == LegAnswer::Drop || legs.values().any(|leg| *leg == LegAnswer::Drop) {
                eprintln!(
                    "RSCORE_CROSS_J_LEG_DROPPED:entity={}:from={}",
                    super::render_word(input.entity_id()),
                    input.source_runtime_id().unwrap_or("local"),
                );
            }
            let answer = |tx: usize| legs.get(&tx).copied().unwrap_or(others);
            admitted.extend(answered_input(&input, answer)?);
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

/// What one leg of a pair is about, read before its input is taken apart.
pub(super) struct ExpectedLeg {
    /// `None` unless the leg carries exactly one Account input and that input names a frame.
    frame: Option<AccountFrameName>,
    /// The orders that this frame would open.
    opens: Vec<String>,
    is_target: bool,
}

pub(super) fn expected_leg(leg: &RuntimeEntityInput) -> ExpectedLeg {
    let named = leg
        .atomic_pair()
        .filter(|_| leg.account_input_count() == 1)
        .and_then(|marker| named_frames(leg, &marker.phase).next());
    let proposal = named.and_then(|(.., proposal)| proposal);
    let locks: Vec<_> = proposal.into_iter().flat_map(opening_locks).collect();
    ExpectedLeg {
        frame: named.map(|(_, name, _)| name),
        opens: locks.iter().map(|lock| lock.order_id.to_string()).collect(),
        is_target: locks.first().is_some_and(|lock| !lock.is_source),
    }
}

/// One leg's Entity before the pair ran, kept until both legs are known to commit.
pub(super) struct LegRestorePoint {
    expected: ExpectedLeg,
    is_permitted: bool,
    state: RuntimeEntityState,
    entity_consensus: ResidentEntityConsensusReplica,
    replica_metadata: Value,
    entity_mempool: VecDeque<EntityPendingWork>,
    last_materialized_height: u64,
}

impl LegRestorePoint {
    pub(super) fn take(
        slot: &mut EntityApplySlot,
        expected: ExpectedLeg,
    ) -> Result<Self, RuntimeMachineError> {
        // From here on an abort can only undo what the pair did.
        slot.replica.accounts.complete_entity_round();
        let permissions = slot.state.entity.cross_jurisdiction_authorizations.as_ref();
        let is_allowed = |order_id: &String| {
            permissions.is_some_and(|permissions| permissions.get(order_id).is_some())
        };
        let is_permitted = expected.opens.iter().all(is_allowed)
            || is_committed(&mut slot.replica, expected.frame)?;
        Ok(Self {
            expected,
            is_permitted,
            state: slot.state.clone(),
            entity_consensus: slot.replica.entity_consensus.clone(),
            replica_metadata: slot.replica.replica_metadata.clone(),
            entity_mempool: slot.replica.entity_mempool.clone(),
            last_materialized_height: slot.replica.last_materialized_height,
        })
    }

    /// Whether the Entity may see this leg. An order that lost its permission earlier in this Runtime
    /// frame has nothing to commit against, and a signed lock without a permission stops the Entity.
    pub(super) fn may_run(&self) -> bool {
        self.is_permitted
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

    /// What this leg came to after its Entity ran it alone. TS `judgeOpeningHalf`.
    pub(super) fn judge(
        &self,
        applied: &mut AppliedEntityGroup,
    ) -> Result<JudgedLeg, RuntimeMachineError> {
        let answer = if leg_committed(applied, self.expected.frame)? {
            HalfAnswer::Signed
        } else if let Some(reason) = self.recorded_refusal(applied) {
            HalfAnswer::Refused(reason)
        } else if self.is_early(applied)? {
            HalfAnswer::NotNow
        } else if self.is_permitted {
            HalfAnswer::Refused(OpeningRefusal::Invalid)
        } else {
            HalfAnswer::Refused(OpeningRefusal::NoPermission)
        };
        Ok(JudgedLeg {
            opens: !self.expected.opens.is_empty(),
            is_target: self.expected.is_target,
            answer,
        })
    }

    /// The reason that the Entity stored when its Account refused the half. A record of an order that
    /// was over before this leg ran says nothing about it.
    fn recorded_refusal(&self, applied: &AppliedEntityGroup) -> Option<OpeningRefusal> {
        let routes = applied.state.entity.cross_jurisdiction_swaps.as_ref()?;
        let mut opened = self.expected.opens.iter().filter(|_| self.is_permitted);
        opened.find_map(|order_id| {
            let refusal = routes.get(order_id)?.text_field("openingRefusal")?;
            OpeningRefusal::parse(refusal)
        })
    }

    /// The Account cannot sign this height now, but may soon. TS `cannotSignOpeningNow`.
    fn is_early(&self, applied: &mut AppliedEntityGroup) -> Result<bool, RuntimeMachineError> {
        let Some(name) = self.expected.frame else {
            return Ok(true);
        };
        let base = applied.replica.accounts.peer_base(name.account)?;
        Ok(base.is_some_and(|base| !base.takes(name.height)))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HalfAnswer {
    Signed,
    Refused(OpeningRefusal),
    NotNow,
}

pub(super) struct JudgedLeg {
    opens: bool,
    is_target: bool,
    answer: HalfAnswer,
}

/// The one answer to a pair.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum PairAnswer {
    Signed,
    Refused(OpeningRefusal),
    NotNow,
}

/// Both halves signed, or both refused for one reason, Source first. Anything else says nothing yet:
/// the Hub sends the pair again. A pair of closes is never refused. TS `answerOpeningPair`.
pub(super) fn pair_answer(legs: &[JudgedLeg]) -> PairAnswer {
    let [first, second] = legs else {
        return PairAnswer::NotNow;
    };
    if first.answer == HalfAnswer::Signed && second.answer == HalfAnswer::Signed {
        return PairAnswer::Signed;
    }
    if !(first.opens && second.opens) {
        return PairAnswer::NotNow;
    }
    let source_first = if first.is_target {
        [second, first]
    } else {
        [first, second]
    };
    let refusal = source_first.into_iter().find_map(|leg| match leg.answer {
        HalfAnswer::Refused(reason) => Some(reason),
        HalfAnswer::Signed | HalfAnswer::NotNow => None,
    });
    refusal.map_or(PairAnswer::NotNow, PairAnswer::Refused)
}

fn is_committed(
    replica: &mut RuntimeEntityReplica,
    name: Option<AccountFrameName>,
) -> Result<bool, RuntimeMachineError> {
    let Some(name) = name else {
        return Ok(false);
    };
    let names = vec![(name.account, vec![(name.height, name.hash)])];
    let held = replica.accounts.cross_j_frames(names)?;
    let mut held = held.into_values().flatten().flatten();
    Ok(held.any(|frame| frame.committed))
}

fn leg_committed(
    applied: &mut AppliedEntityGroup,
    expected: Option<AccountFrameName>,
) -> Result<bool, RuntimeMachineError> {
    let Some(name) = expected.filter(|_| applied.outputs.is_some()) else {
        return Ok(false);
    };
    let is_signed_here = applied.account_commits.iter().any(|commit| {
        commit.account_id == name.account
            && commit.frame_height == name.height
            && commit.state_hash == name.hash
    });
    Ok(is_signed_here || is_committed(&mut applied.replica, expected)?)
}

/// A pair that was not signed ends the Runtime frame and leaves no WAL row, so replay cannot repeat
/// the proposals it forced out. Its other work and everything behind it open the next frame, ahead of
/// the inputs a cap or the height barrier already left there. Refused halves go first, Source before
/// Target, as ordinary work with the reason: each Account then refuses its own half. Halves without a
/// refusal are dropped, and the Hub sends them again.
pub(super) fn withdraw(
    mempool: &mut RuntimeMempool,
    receipt: &mut AppliedRuntimeInput,
    timestamp: u64,
    mut inputs: Vec<RuntimeEntityInput>,
    refusal: Option<OpeningRefusal>,
) -> Result<(), RuntimeMachineError> {
    if refusal.is_some() && inputs.len() > 1 && expected_leg(&inputs[0]).is_target {
        inputs.swap(0, 1);
    }
    let answer = refusal.map_or(LegAnswer::Drop, LegAnswer::Refuse);
    for (index, input) in inputs.into_iter().enumerate().rev() {
        receipt.entity_inputs -= 1;
        receipt.account_inputs -= input.account_input_count();
        receipt.canonical_wire_bytes -= input.canonical_wire_bytes();
        let kept = if index < 2 {
            answered_input(&input, |_| answer)?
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
