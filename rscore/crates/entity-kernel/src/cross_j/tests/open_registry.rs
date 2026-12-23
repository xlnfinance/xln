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
    observe_at(state, stack, pull, fill_ratio, 1, None)
}

fn observe_at(
    state: &mut EntityStateSlice,
    stack: &str,
    pull: &CanonicalValue,
    fill_ratio: u16,
    raised_at: u64,
    dispute_start: Option<u64>,
) -> Vec<(String, String)> {
    let registration = pull_registration(pull, witness(fill_ratio), KIND).unwrap();
    let event = HashLadderRevealRegisteredEvent {
        metadata: Default::default(),
        ladder_hash: registration.ladder_hash(),
        raised_at,
        fill_ratio,
        full_secret: registration.witness.full_secret,
        reveals: registration.witness.reveals,
    };
    apply_hash_ladder_reveal_registered(state, &event, stack, |_| dispute_start).unwrap()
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
fn a_reveal_of_another_ladder_or_on_another_chain_changes_neither_leg() {
    let route = resting();
    for (entity_id, leg, stack) in PARTIES {
        let own = field(&route, &format!("{leg}Pull")).unwrap();
        let mut state = party(entity_id, &route);
        let other = with(
            own,
            "partialRoot",
            string(&format!("0x{}", "ab".repeat(32))),
        );
        assert!(observe(&mut state, stack, &other, 65_535).is_empty());
        assert_eq!(stored(&state), &route);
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
fn a_finished_route_ignores_a_reveal() {
    for status in ["settled", "cancelled"] {
        let route = with(&resting(), "status", string(status));
        let mut state = party(SOURCE_USER, &route);
        let pull = field(&route, "sourcePull").unwrap();
        assert!(observe(&mut state, SOURCE_STACK, pull, 65_535).is_empty());
        assert_eq!(stored(&state), &route);
    }
}

/// The contract reads a Source slot that rose after the window as zero, so nobody can use a late raise to take more than
/// the other chain can still copy. Target has no such rule: its window is longer and the user is the one who writes it.
#[test]
fn a_source_raise_after_its_window_voids_the_ratio() {
    let route = resting();
    let start = Some(100);
    let last = 100 + u64::from(xln_rscore_engine::cross_j_route::RESPONSE_SECONDS);
    for entity_id in [SOURCE_USER, SOURCE_HUB] {
        let mut state = party(entity_id, &route);
        let pull = field(&route, "sourcePull").unwrap();
        observe_at(&mut state, SOURCE_STACK, pull, 0x1000, last, start);
        assert_eq!(
            stored(&state),
            &with(&route, "sourceRegistryFillRatio", count(0x1000_u64))
        );
        observe_at(&mut state, SOURCE_STACK, pull, 65_535, last + 1, start);
        assert_eq!(
            stored(&state),
            &with(&route, "sourceRegistryFillRatio", count(0_u64))
        );
    }
    let mut state = party(TARGET_USER, &route);
    let pull = field(&route, "targetPull").unwrap();
    observe_at(&mut state, TARGET_STACK, pull, 65_535, last + 1, start);
    assert_eq!(
        stored(&state),
        &with(&route, "targetRegistryFillRatio", count(65_535_u64))
    );
}

/// The user copies his own reveal. No other party and no watchtower does it for him.
#[test]
fn only_the_target_user_carries_and_one_ladder_is_one_carry() {
    let route = resting();
    let mut state = party(TARGET_USER, &route);
    collection(&mut state.cross_jurisdiction_swaps)
        .insert("order-2".into(), with(&route, "orderId", string("order-2")))
        .unwrap();
    let open = open_target_swaps(&state).unwrap();
    let slots = open.iter().cloned().collect::<BTreeSet<_>>();
    assert_eq!((open.len(), slots.len()), (2, 1));
    let (hub, carry) = &open[0];
    assert_eq!(hub, &[0xf3; 32]);
    for (leg, stack) in [("source", SOURCE_STACK), ("target", TARGET_STACK)] {
        assert_eq!(
            leg_ladder_hash(&route, leg, stack).unwrap(),
            Some(carry.ladder_hash())
        );
    }
    assert_eq!(
        [&carry.source[..], &carry.target[..]],
        [SOURCE_STACK, TARGET_STACK]
    );
    for entity_id in [SOURCE_USER, SOURCE_HUB, TARGET_HUB] {
        assert!(open_target_swaps(&party(entity_id, &route)).unwrap().is_empty());
    }
    let mut unagreed = route.clone();
    remove(&mut unagreed, "targetPull").unwrap();
    let over = with(&route, "status", string("settled"));
    for closed in [unagreed, over] {
        assert!(open_target_swaps(&party(TARGET_USER, &closed)).unwrap().is_empty());
    }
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
    // A materialization reads the peer's copy through the same door.
    let materialize = EntityTxKind::MaterializeCrossJurisdictionSwap;
    assert_eq!(peer_route(&claimed, materialize).unwrap(), route);
}

fn queue(state: &mut EntityStateSlice, fill_ratio: u16) -> RevealQueueResult {
    queue_source_reveal(state, "order-1", witness(fill_ratio), Some(1), KIND).unwrap()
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
fn a_source_reveal_is_taken_through_the_whole_last_second_and_not_after() {
    let route = resting();
    let due = 1 + u64::from(xln_rscore_engine::cross_j_route::RESPONSE_SECONDS);
    let mut timely = party(SOURCE_HUB, &route);
    timely.timestamp = due * 1_000 + 999;
    assert_eq!(queue(&mut timely, 0x1000), RevealQueueResult::Queued);
    let queued = &timely.j_batch_state.as_ref().unwrap().batch;
    let [registration] = &queued.hash_ladder_registrations[..] else {
        panic!("one registration")
    };
    assert_eq!(
        Some(registration.ladder_hash()),
        leg_ladder_hash(&route, "source", SOURCE_STACK).unwrap()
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
