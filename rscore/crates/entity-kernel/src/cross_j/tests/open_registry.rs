//! The reveal registry takes a write from anyone. These are the ways a stranger, the Hub or the user
//! could try to turn that into a smaller payout, a stopped Runtime or somebody else's gas bill.
//! TS: `hash-ladder-open-registry`, `hash-ladder-reveal-queue` and the stepped Hub of
//! `cross-jurisdiction-swap-part-3b`.
use super::*;

const SEED: &str = "runtime-seed";
const KIND: EntityTxKind = EntityTxKind::CrossJurisdictionSalvage;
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
) -> HashLadderRevealApplyResult {
    let HashLadderWitness {
        full_secret,
        reveals,
        ..
    } = witness(fill_ratio);
    let event = HashLadderRevealRegisteredEvent {
        metadata: Default::default(),
        ladder_hash: pull_ladder_hash(pull).unwrap(),
        deadline: unsigned(pull, "deadline").unwrap(),
        fill_ratio,
        full_secret,
        reveals,
    };
    apply_hash_ladder_reveal_registered(state, &event, stack).unwrap()
}

fn ported(applied: &HashLadderRevealApplyResult) -> Vec<u64> {
    let mut ratios = Vec::new();
    for output in &applied.outputs {
        assert_eq!(output.entity_id, TARGET_USER);
        for tx in &output.entity_txs {
            let LocalEntityOutputTx::Projected(tx) = tx else {
                panic!("a port is a projected Entity transaction");
            };
            assert_eq!(tx.kind, KIND);
            ratios.push(unsigned(tx.frame_data().unwrap(), "fillRatio").unwrap());
        }
    }
    ratios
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
                let applied = observe(&mut state, stack, pull, ratio);
                assert_eq!(stored(&state), &with(&route, &known, count(highest)));
                // Only the source user hands a reveal on, and only one that pays more than the last.
                let port = entity_id == SOURCE_USER && raised;
                assert_eq!(ported(&applied), vec![u64::from(ratio); usize::from(port)]);
                // Only a raised Target slot can answer a dispute that waits for it.
                assert_eq!(
                    applied.raised_target_pulls.len(),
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
            let applied = observe(&mut state, stack, &pull, 65_535);
            assert!(applied.outputs.is_empty() && applied.raised_target_pulls.is_empty());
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

#[test]
fn a_finished_route_records_a_late_reveal_and_does_nothing_else() {
    for status in ["settled", "cancelled", "expired"] {
        let route = with(&resting(), "status", string(status));
        let mut state = party(SOURCE_USER, &route);
        let pull = field(&route, "sourcePull").unwrap();
        let applied = observe(&mut state, SOURCE_STACK, pull, 65_535);
        assert!(applied.outputs.is_empty());
        assert_eq!(
            stored(&state),
            &with(&route, "sourceRegistryFillRatio", count(65_535_u64))
        );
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
        (
            "targetReveal",
            witness_value(&witness(65_535), KIND).unwrap(),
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
        review_counterexamples::register(&mut state, claimed.clone(), i64::MAX, &[]).unwrap();
        assert_eq!(stored(&state), &route);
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
    // Withdrawn and queued again: it is still the first witness.
    state.j_batch_state.as_mut().unwrap().sent_batch = None;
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

fn target_authority() -> EntityFrameAuthority {
    let mut authority = authority(
        "target-user-signer",
        2,
        "0x2222222222222222222222222222222222222222",
    );
    let jurisdiction = authority.config.jurisdiction.as_mut().unwrap();
    set(jurisdiction, "name", string("Target")).unwrap();
    authority
}

/// The publications one ported reveal makes at `at_ms`: the registration and its send time.
fn port(
    state: &mut EntityStateSlice,
    fill_ratio: u16,
    at_ms: u64,
) -> Vec<(HashLadderRegistration, u64)> {
    state.timestamp = at_ms;
    let data = obj(vec![
        ("routeId", string("order-1")),
        ("binary", string(&binary(fill_ratio))),
        ("fillRatio", count(fill_ratio)),
    ]);
    let command = projected(KIND, data).unwrap();
    let result = apply_salvage(state, &BTreeMap::new(), &command, &target_authority()).unwrap();
    assert!(result.outputs.is_empty() && result.events.is_empty());
    let sent = result.j_outputs.into_iter().map(|output| match output {
        crate::EntityJOutput::TargetReveal {
            registration,
            timestamp,
            ..
        } => (registration, timestamp),
        other => panic!("{other:?}"),
    });
    sent.collect()
}

#[test]
fn a_hub_that_raises_its_reveal_step_by_step_costs_the_user_two_transactions() {
    let route = resting();
    let mut state = party(TARGET_USER, &route);
    let source_due = deadline(&route, "source");
    let first = port(&mut state, 0x1000, (source_due - 100) * 1_000).remove(0);
    assert_eq!(first.1, (source_due - 100) * 1_000);
    assert_eq!(
        Some(first.0.slot()),
        route_registry_slot(&route, "target", TARGET_STACK).unwrap()
    );
    // Every raise waits for the first second after the Source slot closes: no larger one can appear
    // after it.
    let second = port(&mut state, 0x2000, (source_due - 50) * 1_000).remove(0);
    let third = port(&mut state, 0x3000, source_due * 1_000).remove(0);
    for raise in [&second, &third] {
        assert_eq!(raise.1, (source_due + 1) * 1_000);
    }
    assert!(port(&mut state, 0x2000, source_due * 1_000).is_empty());
    assert_eq!(
        stored(&state),
        &with(
            &route,
            "targetReveal",
            witness_value(&witness(0x3000), KIND).unwrap()
        )
    );

    let committed = stored(&state).clone();
    let mut live = |registry: Option<u16>, status: &str| {
        let mut observed = with(&committed, "status", string(status));
        if let Some(ratio) = registry {
            set(&mut observed, "targetRegistryFillRatio", count(ratio)).unwrap();
        }
        store(&mut state, observed);
        [&first, &second, &third].map(|(registration, timestamp)| {
            let authority = target_authority();
            let scheduled = *timestamp > source_due * 1_000;
            !is_target_reveal_settled(&state, Some(&authority), registration, scheduled).unwrap()
        })
    };
    // The first is out already and may still need a resend. The second never leaves: the third
    // carries more.
    assert_eq!(live(None, "resting"), [true, false, true]);
    // Someone else, a watchtower or a stranger, wrote the highest ratio: nothing is left to pay for.
    assert_eq!(live(Some(0x3000), "resting"), [false, false, false]);
    // A smaller one of theirs saves nothing: the user still owes the chain the highest.
    assert_eq!(live(Some(0x2000), "resting"), [false, false, true]);
    assert_eq!(live(None, "settled"), [false, false, false]);
}

#[test]
fn a_port_with_nothing_to_raise_publishes_nothing() {
    let paid = with(&resting(), "targetRegistryFillRatio", count(0x2000_u64));
    let settled = with(&resting(), "status", string("settled"));
    for route in [&paid, &settled] {
        let mut state = party(TARGET_USER, route);
        assert!(port(&mut state, 0x2000, 1_000).is_empty());
        assert_eq!(stored(&state), route);
    }
    // More than somebody else wrote goes out at once.
    let sent = port(&mut party(TARGET_USER, &paid), 0x3000, 1_000).remove(0);
    assert_eq!((sent.0.witness, sent.1), (witness(0x3000), 1_000));
}

#[test]
fn a_target_reveal_is_published_through_the_whole_deadline_second_and_not_after() {
    let route = resting();
    let due = deadline(&route, "target");
    let mut timely = party(TARGET_USER, &route);
    assert_eq!(
        port(&mut timely, 0x1000, due * 1_000 + 999),
        [(
            pull_registration(field(&route, "targetPull").unwrap(), witness(0x1000), KIND).unwrap(),
            due * 1_000 + 999
        )]
    );
    let mut late = party(TARGET_USER, &route);
    assert!(port(&mut late, 0x1000, (due + 1) * 1_000).is_empty());
    assert_eq!(stored(&late), &route);
}
