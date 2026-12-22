//! The reveal registry takes a write from anyone. These are the ways a stranger, the Hub or the user
//! could try to turn that into a smaller payout, a stopped Runtime or somebody else's gas bill.
//! TS: `hash-ladder-open-registry` and `hash-ladder-reveal-queue`.
use super::*;

const SEED: &str = "runtime-seed";
const KIND: EntityTxKind = EntityTxKind::DisputeStart;
const SOURCE_STACK: &str = "stack:1:0x1111111111111111111111111111111111111111";
const TARGET_STACK: &str = "stack:2:0x2222222222222222222222222222222222222222";
const SOURCE_HUB: &str = "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1";
const SOURCE_USER: &str = "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2";
const TARGET_HUB: &str = "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3";
const TARGET_USER: &str = "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4";
const PARTIES: [(&str, &str, &str); 4] = [
    (SOURCE_USER, "source", SOURCE_STACK),
    (SOURCE_HUB, "source", SOURCE_STACK),
    (TARGET_HUB, "target", TARGET_STACK),
    (TARGET_USER, "target", TARGET_STACK),
];

fn resting() -> CanonicalValue {
    let mut next = prepared_route(&route("intent", false), SEED, 1_000).unwrap();
    set(&mut next, "status", string("resting")).unwrap();
    next
}

fn party(entity_id: &str, route: &CanonicalValue) -> EntityStateSlice {
    let mut state = EntityStateSlice::empty(entity_id, 1_000);
    store(&mut state, route.clone());
    state
}

fn store(state: &mut EntityStateSlice, route: CanonicalValue) {
    collection(&mut state.cross_jurisdiction_swaps)
        .insert("order-1".into(), route)
        .unwrap();
}

fn stored(state: &EntityStateSlice) -> &CanonicalValue {
    let routes = state.cross_jurisdiction_swaps.as_ref().unwrap();
    routes.get("order-1").unwrap()
}

fn with(value: &CanonicalValue, name: &str, next: CanonicalValue) -> CanonicalValue {
    let mut value = value.clone();
    set(&mut value, name, next).unwrap();
    value
}

fn count(value: impl Into<u64>) -> CanonicalValue {
    number(value.into(), KIND, "COUNT").unwrap()
}

fn deadline(route: &CanonicalValue, leg: &str) -> u64 {
    unsigned(field(route, &format!("{leg}Pull")).unwrap(), "deadline").unwrap()
}

fn binary(fill_ratio: u16) -> String {
    let route_hash = text(&resting(), "routeHash").unwrap().to_string();
    reveal_binary(&hash_ladder_proof(SEED, &route_hash), fill_ratio)
}

fn witness(fill_ratio: u16) -> HashLadderWitness {
    reveal_witness(&binary(fill_ratio), u64::from(fill_ratio), KIND).unwrap()
}

/// One finalized chain event. The Runtime cannot tell who paid for it.
fn observe(
    state: &mut EntityStateSlice,
    stack: &str,
    pull: &CanonicalValue,
    fill_ratio: u16,
) -> Vec<(String, String)> {
    let registration = pull_registration(pull, witness(fill_ratio), KIND).unwrap();
    let (ladder_hash, deadline) = registration.slot();
    let event = HashLadderRevealRegisteredEvent {
        metadata: Default::default(),
        ladder_hash,
        deadline,
        fill_ratio,
        full_secret: registration.witness.full_secret,
        reveals: registration.witness.reveals,
    };
    apply_hash_ladder_reveal_registered(state, &event, stack).unwrap()
}

#[test]
fn reveals_from_strangers_in_any_order_leave_the_highest_ratio_and_stop_nothing() {
    let route = resting();
    for (entity_id, leg, stack) in PARTIES {
        let pull = field(&route, &format!("{leg}Pull")).unwrap();
        let known = format!("{leg}RegistryFillRatio");
        for ratios in [
            [1, 0x0fff, 0x1000, 65_535],
            [65_535, 0x1000, 0x0fff, 1],
            [0x1000, 1, 65_535, 0x0fff],
            [0x0fff, 0x0fff, 0x1000, 0x1000],
        ] {
            let mut state = party(entity_id, &route);
            let mut highest = 0;
            for ratio in ratios {
                let raised = ratio > highest;
                highest = highest.max(ratio);
                let raised_target_pulls = observe(&mut state, stack, pull, ratio);
                assert_eq!(stored(&state), &with(&route, &known, count(highest)));
                // Only a raised Target slot can answer a dispute that waits for it.
                assert_eq!(
                    raised_target_pulls.len(),
                    usize::from(leg == "target" && raised)
                );
            }
        }
    }
}

#[test]
fn a_reveal_in_another_slot_of_the_same_ladder_changes_neither_leg() {
    let route = resting();
    for (entity_id, leg, stack) in PARTIES {
        let sibling = if leg == "source" { "target" } else { "source" };
        let own = field(&route, &format!("{leg}Pull")).unwrap();
        let due = deadline(&route, leg);
        let mut state = party(entity_id, &route);
        // The other leg's deadline on this chain, the neighbouring seconds, then another ladder.
        for pull in [
            field(&route, &format!("{sibling}Pull")).unwrap().clone(),
            with(own, "deadline", count(due - 1)),
            with(own, "deadline", count(due + 1)),
            with(
                own,
                "partialRoot",
                string(&format!("0x{}", "ab".repeat(32))),
            ),
        ] {
            assert!(observe(&mut state, stack, &pull, 65_535).is_empty());
            assert_eq!(stored(&state), &route);
        }
        // Its own slot on the sibling's chain is not its slot either.
        let foreign = if leg == "source" {
            TARGET_STACK
        } else {
            SOURCE_STACK
        };
        observe(&mut state, foreign, own, 65_535);
        assert_eq!(stored(&state), &route);
    }
}

/// The Entity root tells an absent collection from an empty one.
#[test]
fn a_reveal_that_no_route_waits_for_changes_nothing() {
    let route = resting();
    for (entity_id, leg, stack) in PARTIES {
        let mut state = EntityStateSlice::empty(entity_id, 1_000);
        let before = state.clone();
        let pull = field(&route, &format!("{leg}Pull")).unwrap();
        assert!(observe(&mut state, stack, pull, 65_535).is_empty());
        assert_eq!(state, before);
    }
}

#[test]
fn a_finished_route_still_records_a_late_reveal() {
    for status in ["settled", "cancelled", "expired"] {
        let route = with(&resting(), "status", string(status));
        let mut state = party(SOURCE_USER, &route);
        let pull = field(&route, "sourcePull").unwrap();
        observe(&mut state, SOURCE_STACK, pull, 65_535);
        assert_eq!(
            stored(&state),
            &with(&route, "sourceRegistryFillRatio", count(65_535_u64))
        );
    }
}

#[test]
fn a_raise_is_worth_a_transaction_if_it_is_large_or_the_last_one() {
    for (disclosed, carried, before_close, after_close) in [
        (0, 0, false, false),
        (1, 0, true, true),
        (2, 1, true, true),
        (3, 2, false, true),
        (0x1fff, 0x1000, false, true),
        (0x2000, 0x1000, true, true),
        (0x8fff, 0x8000, false, true),
        (0x9000, 0x8000, true, true),
        (5, 9, false, false),
    ] {
        let worth = |is_closed| is_reveal_worth_carrying(disclosed, carried, is_closed);
        assert_eq!([worth(false), worth(true)], [before_close, after_close]);
    }
    // A hub that raises its slot as slowly as it can.
    let mut steps = vec![0];
    for disclosed in 1..=0xffff {
        if is_reveal_worth_carrying(disclosed, steps[steps.len() - 1], false) {
            steps.push(disclosed);
        }
    }
    assert_eq!(steps.len() - 1, 27);
}

#[test]
fn a_port_is_due_while_target_lacks_much_and_once_the_source_slot_is_closed() {
    let route = resting();
    let source = |ratio: u64| {
        party(
            SOURCE_USER,
            &with(&route, "sourceRegistryFillRatio", count(ratio)),
        )
    };
    let target = |ratio: u64| with(&route, "targetRegistryFillRatio", count(ratio));
    let due = |entities: &[EntityStateSlice], now| {
        due_reveal_ports(entities.iter(), now).unwrap().len() == 1
    };
    let (source_due, target_due) = (deadline(&route, "source"), deadline(&route, "target"));
    for (now, disclosed, carried, is_due) in [
        (source_due, 0, 0, false),
        (source_due, 1, 0, true),
        (source_due, 1, 1, false),
        (source_due, 0x8421, 1, true),
        (source_due + 1, 0, 0, true),
        (source_due + 1, 1, 1, true),
        (target_due, 1, 1, true),
        (target_due + 1, 1, 0, false),
    ] {
        let paid = target(carried);
        assert_eq!(
            due(&[source(disclosed), party(TARGET_USER, &paid)], now),
            is_due
        );
        for status in ["settled", "cancelled", "expired"] {
            let over = party(TARGET_USER, &with(&paid, "status", string(status)));
            assert!(!due(&[source(disclosed), over], now));
        }
    }
    // Two copies of the Source route can be at different events. The highest one counts.
    let user = party(TARGET_USER, &target(1));
    assert!(due(&[source(0x8421), source(1), user], source_due));
}

#[test]
fn only_the_target_user_needs_a_port_and_one_slot_is_one_order() {
    let route = resting();
    let now = deadline(&route, "target");
    let due = |state: &EntityStateSlice| due_reveal_ports(std::iter::once(state), now).unwrap();
    let mut state = party(TARGET_USER, &route);
    collection(&mut state.cross_jurisdiction_swaps)
        .insert("order-2".into(), with(&route, "orderId", string("order-2")))
        .unwrap();
    let ports = due(&state);
    let order = ports.first().unwrap();
    assert_eq!(ports.len(), 1);
    for (stack, name, slot) in [
        (
            SOURCE_STACK,
            "source",
            (order.ladder_hash(), order.source_deadline),
        ),
        (
            TARGET_STACK,
            "target",
            (order.ladder_hash(), order.target_deadline()),
        ),
    ] {
        assert_eq!(
            route_registry_slot(&route, name, stack).unwrap(),
            Some(slot)
        );
    }
    assert_eq!(
        [&order.source[..], &order.target[..]],
        [SOURCE_STACK, TARGET_STACK]
    );
    for entity_id in [SOURCE_USER, SOURCE_HUB, TARGET_HUB] {
        assert!(due(&party(entity_id, &route)).is_empty());
    }
    let mut unagreed = route.clone();
    remove(&mut unagreed, "sourcePull").unwrap();
    assert!(due(&party(TARGET_USER, &unagreed)).is_empty());
}

/// A copy that claims a paid slot would make this Entity skip its own reveal and lose the leg.
#[test]
fn no_peer_can_hand_this_entity_registry_evidence() {
    let route = resting();
    let mut claimed = route.clone();
    for (name, value) in [
        ("sourceRegistryFillRatio", count(65_535_u64)),
        ("targetRegistryFillRatio", count(65_535_u64)),
        (
            "sourceReveal",
            witness_value(&witness(0x1000), KIND).unwrap(),
        ),
    ] {
        set(&mut claimed, name, value).unwrap();
    }
    for (entity_id, peer) in [
        (SOURCE_USER, SOURCE_HUB),
        (SOURCE_HUB, SOURCE_USER),
        (TARGET_HUB, TARGET_USER),
        (TARGET_USER, TARGET_HUB),
    ] {
        let mut state = EntityStateSlice::empty(entity_id, 1_000);
        state.known_accounts.insert(peer.into());
        let command = tx(EntityTxKind::RegisterCrossJurisdictionSwap, claimed.clone());
        let error = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &BTreeMap::new(),
            &[command],
            None,
            &authority("any", 1, "0x1111111111111111111111111111111111111111"),
        )
        .unwrap_err();
        assert!(
            matches!(error, EntityKernelError::RejectedEntityTx { detail, .. }
            if detail == "CROSS_J_REGISTER_ROUTE_NOT_OPENING:order-1")
        );
        assert!(state.cross_jurisdiction_swaps.is_none());
    }
    let mut owner = EntityStateSlice::empty(route_book_owner(&route), 1_000);
    let admit = tx(
        EntityTxKind::AdmitCrossJurisdictionBookOrder,
        claimed.clone(),
    );
    apply_admit(&mut owner, &admit).unwrap();
    let admissions = owner.cross_jurisdiction_book_admissions.as_ref().unwrap();
    let admission = admissions.get(&format!("{SOURCE_USER}:order-1")).unwrap();
    assert_eq!(field(admission, "route"), Some(&route));
    // Removal and its acknowledgement read the peer's copy through the same door.
    let removal = EntityTxKind::RemoveCrossJurisdictionBookOrder;
    assert_eq!(peer_route(&claimed, removal).unwrap(), route);
}

fn queue(state: &mut EntityStateSlice, fill_ratio: u16) -> RevealQueueResult {
    queue_source_reveal(state, "order-1", witness(fill_ratio), KIND).unwrap()
}

fn queued_ratios(state: &EntityStateSlice) -> Vec<u16> {
    state.j_batch_state.as_ref().map_or_else(Vec::new, |j| {
        let registrations = &j.batch.hash_ladder_registrations;
        registrations.iter().map(|r| r.witness.fill_ratio).collect()
    })
}

/// The broadcast took the draft; the chain has not answered yet.
fn send_draft(state: &mut EntityStateSlice) {
    let j_state = state.j_batch_state.get_or_insert_with(Default::default);
    j_state.sent_batch = Some(crate::j_batch::SentJBatch {
        batch: std::mem::take(&mut j_state.batch),
        batch_hash: [0; 32],
        encoded_batch: Vec::new(),
        entity_nonce: 1,
        first_submitted_at: 1,
        last_submitted_at: 1,
        submit_attempts: 1,
        fee_overrides: None,
        transaction_hash: None,
        last_failure: None,
        terminal_failure: None,
    });
}

#[test]
fn a_source_reveal_is_taken_through_the_whole_deadline_second_and_not_after() {
    let route = resting();
    let due = deadline(&route, "source");
    let mut timely = party(SOURCE_HUB, &route);
    timely.timestamp = due * 1_000 + 999;
    assert_eq!(queue(&mut timely, 0x1000), RevealQueueResult::Queued);
    let queued = &timely.j_batch_state.as_ref().unwrap().batch;
    let [registration] = &queued.hash_ladder_registrations[..] else {
        panic!("one registration")
    };
    assert_eq!(
        Some(registration.slot()),
        route_registry_slot(&route, "source", SOURCE_STACK).unwrap()
    );
    assert_eq!(registration.witness, witness(0x1000));

    // Nothing is disclosed after it, so nothing is latched either.
    let mut late = party(SOURCE_HUB, &route);
    late.timestamp = (due + 1) * 1_000;
    let before = late.clone();
    assert_eq!(queue(&mut late, 0x1000), RevealQueueResult::WindowExpired);
    assert_eq!(late, before);
}

/// 0x0fff beside 0x1000 would let anyone derive 0x1fff.
#[test]
fn the_hub_never_discloses_a_second_ratio_of_one_ladder() {
    let mut state = party(SOURCE_HUB, &resting());
    let underway =
        |state: &EntityStateSlice| is_source_reveal_underway(state, stored(state), KIND).unwrap();
    assert!(!underway(&state));
    assert_eq!(queue(&mut state, 0x0fff), RevealQueueResult::Queued);
    // A late fill raised the committed ratio.
    assert_eq!(queue(&mut state, 0x1000), RevealQueueResult::AlreadyQueued);
    send_draft(&mut state);
    assert_eq!(queue(&mut state, 0x1000), RevealQueueResult::AlreadyQueued);
    assert!(queued_ratios(&state).is_empty());
    assert!(underway(&state));
    let lane = state.j_batch_state.as_mut().unwrap();
    let sent = lane.sent_batch.take().unwrap();
    lane.recovery_batches.push(sent.batch);
    assert!(underway(&state));
    assert_eq!(queue(&mut state, 0x1000), RevealQueueResult::AlreadyQueued);
    assert!(queued_ratios(&state).is_empty());
    // Withdrawn and queued again: it is still the first witness.
    state
        .j_batch_state
        .as_mut()
        .unwrap()
        .recovery_batches
        .clear();
    assert!(!underway(&state));
    assert_eq!(queue(&mut state, 0x1000), RevealQueueResult::Queued);
    assert_eq!(queued_ratios(&state), [0x0fff]);
    assert_eq!(
        field(stored(&state), "sourceReveal"),
        Some(&witness_value(&witness(0x0fff), KIND).unwrap())
    );
}

#[test]
fn only_a_slot_that_already_pays_the_ratio_saves_the_hub_its_reveal() {
    for (on_chain, result, queued) in [
        (0x0fff_u64, RevealQueueResult::Queued, vec![0x1000]),
        (0x1000, RevealQueueResult::AlreadyQueued, vec![]),
        (0xffff, RevealQueueResult::AlreadyQueued, vec![]),
    ] {
        let route = with(&resting(), "sourceRegistryFillRatio", count(on_chain));
        let mut state = party(SOURCE_HUB, &route);
        assert_eq!(queue(&mut state, 0x1000), result);
        assert_eq!(queued_ratios(&state), queued);
    }
}

#[test]
fn a_draft_of_any_size_takes_it_and_one_behind_a_sent_batch_asks_for_the_next_broadcast() {
    let route = resting();
    let mut state = party(SOURCE_HUB, &route);
    send_draft(&mut state);
    let pull = field(&route, "sourcePull").unwrap();
    let draft = &mut state.j_batch_state.as_mut().unwrap().batch;
    for index in 0..40 {
        let mut other = pull_registration(pull, witness(1), KIND).unwrap();
        other.full_hash = [index; 32];
        draft.hash_ladder_registrations.push(other);
    }
    assert_eq!(queue(&mut state, 0x1000), RevealQueueResult::Queued);
    assert_eq!(queued_ratios(&state).len(), 41);
    assert!(state.j_batch_state.as_ref().unwrap().auto_broadcast_draft);
}

#[test]
fn an_unusable_ratio_is_a_caller_bug_and_stays_loud() {
    for ratio in [0, 65_536] {
        assert!(reveal_witness(&binary(1), ratio, KIND).is_err());
    }
}
