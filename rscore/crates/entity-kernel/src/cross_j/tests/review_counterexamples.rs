use super::*;
use crate::LocalAccountFinancialView;
use crate::local_financial::test_fixtures::dispute_view;
use xln_rscore_engine::{Side as AccountSide, TokenId};

fn stored(state: &mut EntityStateSlice, route: CanonicalValue) {
    collection(&mut state.cross_jurisdiction_swaps)
        .insert("order-1".into(), route)
        .unwrap();
}

pub(super) use crate::local_financial::test_fixtures::account_view;

/// The Account worker's verdict on this Hub's lock, with `available` left for the payer.
fn lock_verdict(
    lock: &AccountTx,
    route: &CanonicalValue,
    available: i64,
) -> LocalAccountFinancialView {
    let AccountTx::CrossPullLock { data } = lock else {
        panic!("a registration starts with its lock")
    };
    let amount = bigint(data, "amount").unwrap();
    let verdict = xln_rscore_engine::cross_j_route::validate_pull_binding(route).map(|()| {
        xln_rscore_engine::PullLockPreflight {
            payer: if amount < 0.into() {
                AccountSide::Left
            } else {
                AccountSide::Right
            },
            token_id: TokenId::new(unsigned(data, "tokenId").unwrap() as u32).unwrap(),
            amount: amount.magnitude().clone().into(),
            available: available.into(),
            gas_error: None,
        }
    });
    let mut view = account_view();
    view.pull_preflights = vec![(data.clone(), verdict)];
    view
}

fn register(
    state: &mut EntityStateSlice,
    route: CanonicalValue,
    available: i64,
    staged: &[AccountTx],
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let kind = EntityTxKind::RegisterCrossJurisdictionSwap;
    let views = registration_work(state, &route, kind)
        .unwrap_or_default()
        .iter()
        .map(|work| {
            let mut view = lock_verdict(&work.txs[0], &route, available);
            view.staged = staged.to_vec();
            (work.account_id.clone(), view)
        })
        .collect();
    apply_register(state, &views, &tx(kind, route))
}

fn resting_route() -> CanonicalValue {
    let mut next = prepared_route(&route("intent", false), "runtime-seed", 1_000).unwrap();
    set(&mut next, "status", string("resting")).unwrap();
    next
}

#[test]
fn registration_counts_locks_staged_in_the_same_entity_frame() {
    let hub = || {
        let mut state = EntityStateSlice::empty(
            "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
            1_000,
        );
        state
            .known_accounts
            .insert("0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4".into());
        state
    };
    let next = resting_route();
    let work =
        registration_work(&hub(), &next, EntityTxKind::RegisterCrossJurisdictionSwap).unwrap();
    let staged = [work[0].txs[0].clone()];
    let AccountTx::CrossPullLock { data } = &staged[0] else {
        panic!("target lock")
    };
    let need = i64::try_from(bigint(data, "amount").unwrap().magnitude().clone()).unwrap();

    let mut state = hub();
    let admitted = register(&mut state, next.clone(), 2 * need, &staged).unwrap();
    assert_eq!(admitted.proposal_work, work);

    let mut state = hub();
    let refused = register(&mut state, next.clone(), 2 * need - 1, &staged).unwrap();
    assert!(refused.proposal_work.is_empty());
    assert!(state.cross_jurisdiction_swaps.is_none());
    assert_eq!(
        refused.events,
        vec![EntityFrameEvent::Status {
            message: format!(
                "❌ Cross-j register order-1 rejected before Account queue: Insufficient pull capacity: need {need}, available {}",
                need - 1
            ),
        }]
    );

    let mut unknown = EntityStateSlice::empty(
        "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
        1_000,
    );
    assert!(matches!(
        register(&mut unknown, next, i64::MAX, &[]),
        Err(EntityKernelError::RejectedEntityTx { detail, .. })
            if detail == format!("CROSS_J_REGISTER_ACCOUNT_MISSING:order-1:0x{}", "f4".repeat(32))
    ));
}

#[test]
fn an_intent_opens_only_beside_everything_already_on_its_way() {
    let named = |order: &str, status: &str| {
        let mut named = route(status, false);
        set(&mut named, "orderId", string(order)).unwrap();
        canonical_route(&named, EntityTxKind::MaterializeCrossJurisdictionSwap).unwrap()
    };
    let hub = |rows: &[(&str, &str)]| {
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            1_000,
        );
        for (order, status) in rows {
            collection(&mut state.cross_jurisdiction_swaps)
                .insert((*order).into(), named(order, status))
                .unwrap();
        }
        state
    };
    let opened = |state: &EntityStateSlice, room: &CrossJOpeningRoom, pending: &[&str]| {
        build_proposer_materializations(
            state,
            "runtime-seed",
            1_000,
            "source-hub-signer",
            &authority(
                "source-hub-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            ),
            &BTreeMap::new(),
            room,
            &pending
                .iter()
                .map(|order| format!("setup:{order}"))
                .collect(),
            false,
        )
        .unwrap()
        .iter()
        .map(|tx| {
            nested_text(tx.frame_data().unwrap(), "route", "orderId")
                .unwrap()
                .to_string()
        })
        .collect::<Vec<_>>()
    };
    let legs = opening_legs(&named("a", "intent")).unwrap();
    let need = legs
        .iter()
        .map(|(_, amount)| i64::try_from(amount).unwrap())
        .max()
        .unwrap();
    let two = hub(&[("a", "intent"), ("b", "intent")]);
    assert_eq!(opened(&two, &opening_room(&two, 2 * need), &[]), ["a", "b"]);
    assert_eq!(opened(&two, &opening_room(&two, 2 * need - 1), &[]), ["a"]);
    assert!(opened(&two, &opening_room(&two, 2 * need - 1), &["a"]).is_empty());
    let prepared = hub(&[("a", "target_prepared"), ("b", "intent")]);
    assert!(opened(&prepared, &opening_room(&prepared, 2 * need - 1), &[]).is_empty());
    assert_eq!(
        opened(&prepared, &opening_room(&prepared, 2 * need), &[]),
        ["b"]
    );

    // The target leg alone is enough to hold an order back.
    let mut room = opening_room(&two, 2 * need);
    for (leg, left) in room.iter_mut() {
        if leg.target_hub.is_some() {
            left.0 = &legs[1].1 * 2 - 1;
        }
    }
    assert_eq!(opened(&two, &room, &[]), ["a"]);

    // Either full Account holds an order back, and an order on its way already takes a place.
    for target in [false, true] {
        for (places, expected) in [(0, &[][..]), (1, &["a"][..]), (2, &["a", "b"][..])] {
            let mut room = opening_room(&two, 2 * need);
            for (leg, left) in room.iter_mut() {
                if leg.target_hub.is_some() == target {
                    left.1 = places;
                }
            }
            assert_eq!(opened(&two, &room, &[]), expected);
            if places == 1 {
                assert!(opened(&two, &room, &["a"]).is_empty());
            }
        }
    }

    // The user named a target Hub this Runtime does not run.
    room.retain(|leg, _| leg.target_hub.is_none());
    assert!(opened(&two, &room, &[]).is_empty());
}

#[test]
fn a_disputed_account_leaves_no_open_admission_behind() {
    let hub = format!("0x{}", "f1".repeat(32));
    let user = format!("0x{}", "f2".repeat(32));
    let mut opened = route("resting", false);
    set(&mut opened, "bookOwnerEntityId", string(&hub)).unwrap();
    let resting = prepared_route(&opened, "runtime-seed", 1).unwrap();
    let mut state = EntityStateSlice::empty(&hub, 1_000);
    stored(&mut state, resting.clone());
    let kind = EntityTxKind::AdmitCrossJurisdictionBookOrder;
    collection(&mut state.cross_jurisdiction_book_admissions)
        .insert(
            format!("{user}:order-1"),
            new_admission(&resting, 1_000, kind).unwrap(),
        )
        .unwrap();
    let mut view = dispute_view();
    let route_hash = text(&resting, "routeHash").unwrap().to_string();
    view.source_orders = vec![("order-1".into(), route_hash)];
    crate::local_financial::remove_resting_orders(
        &mut state,
        &user,
        &view,
        &mut Vec::new(),
        &mut Vec::new(),
        &mut Vec::new(),
    )
    .unwrap();
    let admissions = state.cross_jurisdiction_book_admissions.unwrap();
    let statuses: Vec<_> = admissions
        .keyed_values()
        .map(|(_, row)| text(row, "status"))
        .collect();
    assert_eq!(statuses, [Some("closed")]);
}

#[test]
fn a_cancel_beside_a_late_opening_waits_and_one_for_a_same_chain_offer_does_not() {
    let hub = format!("0x{}", "f1".repeat(32));
    let user = format!("0x{}", "f2".repeat(32));
    let mut opened = route("resting", false);
    set(&mut opened, "bookOwnerEntityId", string(&hub)).unwrap();
    let resting = prepared_route(&opened, "runtime-seed", 1).unwrap();
    let committed =
        |is_cross_chain: bool, tx: AccountTx, output: xln_rscore_engine::AccountOutput| {
            let mut state = EntityStateSlice::empty(&hub, 1_000);
            stored(&mut state, resting.clone());
            state.known_accounts.insert(user.clone());
            let offer = xln_rscore_engine::SwapOfferSnapshot {
                offer_id: "order-1".into(),
                left_entity: hub.clone(),
                right_entity: user.clone(),
                give_token_id: 1,
                give_token_decimals: 6,
                give_amount: 100.into(),
                want_token_id: 2,
                want_token_decimals: 6,
                want_amount: 200.into(),
                max_fee: 0.into(),
                min_net_receive: 1.into(),
                price_ticks: 20_000.into(),
                time_in_force: None,
                maker_is_left: false,
                created_height: 1,
            };
            state.orderbook = Some(crate::OrderbookState::empty(10_000));
            let mut view = account_view();
            if is_cross_chain {
                let binding = obj(vec![
                    ("orderId", string("order-1")),
                    ("routeHash", field(&resting, "routeHash").unwrap().clone()),
                    ("leg", string("source")),
                ]);
                let pull = obj(vec![("crossJurisdiction", binding)]);
                view.pulls.insert("source-pull".into(), pull);
            } else {
                view.swap_offers.insert("order-1".into(), offer);
            }
            let transition = crate::CommittedAccountTransition {
                tx,
                outputs: vec![output],
            };
            let commit = crate::OrderedAccountCommit {
                account_id: user.clone(),
                domain: dispute_view().domain,
                scope: crate::JurisdictionScope::Same,
                committed_via_new_frame: true,
                frame_state_hash: format!("0x{}", "44".repeat(32)),
                frame_height: 2,
                frame_timestamp: 1_000,
                inbound_position: 0,
                transitions: vec![transition],
            };
            crate::kernel::apply_entity_transitions(
                state,
                Default::default(),
                vec![commit],
                &Default::default(),
                Vec::new(),
                &BTreeMap::from([(user.clone(), view)]),
                None,
                None,
                None,
                &crate::DeterministicContext::hlt_default(),
            )
            .unwrap()
            .orderbook_deltas
        };
    let cancel = |is_cross_chain| {
        committed(
            is_cross_chain,
            AccountTx::SwapCancelRequest {
                offer_id: "order-1".into(),
            },
            xln_rscore_engine::AccountOutput::SwapCancelRequest {
                offer_id: "order-1".into(),
            },
        )
    };
    use crate::swapbook::SameJOutputDelta;
    assert!(cancel(true).is_empty());
    assert!(matches!(
        cancel(false).as_slice(),
        [SameJOutputDelta::CancelRequest { offer_id, .. }] if offer_id == "order-1"
    ));
    // The committed resolve then frees the same-chain row beside the waiting order.
    let resolve = AccountTx::SwapResolve {
        offer_id: "order-1".into(),
        give_token_id: 1,
        want_token_id: 2,
        expected_resting_give_amount: BigInt::from(1),
        give_amount: BigInt::from(0),
        want_amount: BigInt::from(0),
        fee_amount: BigInt::from(0),
        cancel_remainder: true,
        comment: None,
    };
    let removed = xln_rscore_engine::AccountOutput::SwapOfferRemove {
        offer_id: "order-1".into(),
        maker_is_left: false,
    };
    assert!(matches!(
        committed(false, resolve, removed).as_slice(),
        [SameJOutputDelta::Remove { offer_id, .. }] if offer_id == "order-1"
    ));
}

fn salvage_authority() -> EntityFrameAuthority {
    let mut auth = authority(
        "target-user-signer",
        2,
        "0x2222222222222222222222222222222222222222",
    );
    set(
        auth.config.jurisdiction.as_mut().unwrap(),
        "name",
        string("Target"),
    )
    .unwrap();
    auth
}

fn salvage_setup() -> (
    EntityStateSlice,
    BTreeMap<String, crate::local_financial::LocalAccountFinancialView>,
    CanonicalEntityTx,
) {
    let hub = format!("0x{}", "33".repeat(32));
    let user = format!("0x{}", "44".repeat(32));
    let mut raw = route("intent", false);
    let mut target = field(&raw, "target").unwrap().clone();
    set(&mut target, "entityId", string(&hub)).unwrap();
    set(&mut target, "counterpartyEntityId", string(&user)).unwrap();
    set(&mut raw, "target", target).unwrap();
    let next = prepared_route(&raw, "runtime-seed", 1_000).unwrap();
    let proof = hash_ladder_proof("runtime-seed", text(&next, "routeHash").unwrap());
    let mut state = EntityStateSlice::empty(user, 1_000);
    stored(&mut state, next);
    let mut view = account_view();
    view.dispute = Some(xln_rscore_batch::ResidentAccountDisputeView {
        lending_claims: vec![],
        status: "disputed".into(),
        active_dispute: Some(obj(vec![])),
        proof_body: Err("not used by salvage".into()),
        owner_is_left: false,
        pull_count: 1,
        source_orders: Vec::new(),
        ..dispute_view()
    });
    let command = projected(
        EntityTxKind::CrossJurisdictionSalvage,
        obj(vec![
            ("routeId", string("order-1")),
            ("binary", string(&reveal_binary(&proof, 65535))),
            (
                "fillRatio",
                number(65535, EntityTxKind::CrossJurisdictionSalvage, "RATIO").unwrap(),
            ),
        ]),
    )
    .unwrap();
    (state, BTreeMap::from([(hub, view)]), command)
}

#[test]
fn finalized_reveal_after_bilateral_target_close_records_evidence_without_followups() {
    let (mut state, views, command) = salvage_setup();
    let publication = apply_salvage(&mut state, &views, &command, &salvage_authority()).unwrap();
    assert_eq!(publication.j_outputs.len(), 1);
    let binary = text(command.frame_data().unwrap(), "binary").unwrap();
    let witness = salvage_witness(binary, 65535, command.kind).unwrap();
    let mut route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap()
        .clone();
    let full_ratio = number(65535, command.kind, "RATIO").unwrap();
    set(&mut route, "cumulativeFillRatio", full_ratio).unwrap();
    let proof = build_close_proof(&route, binary, EntityTxKind::CrossPullClose).unwrap();
    let hub = nested_text(&route, "target", "entityId")
        .unwrap()
        .to_string();
    let close = AccountTx::CrossPullClose {
        data: obj(vec![
            (
                "pullId",
                field(field(&route, "targetPull").unwrap(), "pullId")
                    .unwrap()
                    .clone(),
            ),
            ("binary", string(binary)),
            ("proof", proof),
        ]),
    };
    stored(&mut state, route);
    // The target Account cannot see a misstated source amount, so the user's Entity refuses the frame.
    for field_name in ["cumulativeSourceAmount", "cumulativeTargetAmount"] {
        let AccountTx::CrossPullClose { data } = &close else {
            unreachable!()
        };
        let mut misstated = data.clone();
        let mut wrong = field(data, "proof").unwrap().clone();
        let amount = bigint(&wrong, field_name).unwrap() + 1;
        set(&mut wrong, field_name, CanonicalValue::BigInt(amount)).unwrap();
        set(&mut misstated, "proof", wrong).unwrap();
        let before = state.clone();
        let refused = apply_committed_account_tx_followup(
            &mut state,
            &hub,
            1000,
            &AccountTx::CrossPullClose { data: misstated },
        );
        assert!(matches!(
            refused,
            Err(EntityKernelError::RejectedEntityTx { .. })
        ));
        assert!(state.cross_jurisdiction_swaps == before.cross_jurisdiction_swaps);
    }
    let closed = apply_committed_account_tx_followup(&mut state, &hub, 1000, &close)
        .unwrap()
        .unwrap();
    assert!(closed.outputs.is_empty());
    let before = state
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap()
        .clone();
    assert_eq!(text(&before, "status"), Some("settled"));
    let event = HashLadderRevealRegisteredEvent {
        metadata: Default::default(),
        entity: state.entity_id.clone(),
        counterparty_entity: hub,
        ladder_hash: pull_ladder_hash(field(&before, "targetPull").unwrap()).unwrap(),
        fill_ratio: 65535,
        full_secret: witness.full_secret,
        reveals: witness.reveals,
        target_role: true,
        revealed_at: 1,
    };
    let applied = apply_hash_ladder_reveal_registered(&mut state, &event).unwrap();
    let projected = state
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap();
    assert_eq!(
        unsigned(
            field(projected, "targetRegistryRecord").unwrap(),
            "fillRatio"
        ),
        Some(65535)
    );
    assert_eq!(
        unsigned(
            field(projected, "targetRegistryRecord").unwrap(),
            "revealedAt"
        ),
        Some(1)
    );
    let mut expected = before;
    let record = registry_record(&expected, &event, true, "order-1").unwrap();
    set(&mut expected, "targetRegistryRecord", record).unwrap();
    assert_eq!(projected, &expected);
    assert!(applied.outputs.is_empty());
    assert_eq!(applied.port_lane_count, 0);
    let again = apply_hash_ladder_reveal_registered(&mut state, &event).unwrap();
    assert!(again.outputs.is_empty());
    assert_eq!(
        state
            .cross_jurisdiction_swaps
            .as_ref()
            .unwrap()
            .get("order-1"),
        Some(&expected)
    );
    // A delayed foreign Source event is still observed, but must not port
    // another claim after close.
    let mut observer = state.clone();
    observer.entity_id = nested_text(&expected, "source", "entityId").unwrap().into();
    let source_event = HashLadderRevealRegisteredEvent {
        entity: nested_text(&expected, "source", "counterpartyEntityId")
            .unwrap()
            .into(),
        counterparty_entity: observer.entity_id.clone(),
        target_role: false,
        ..event
    };
    let observed = apply_hash_ladder_reveal_registered(&mut observer, &source_event).unwrap();
    assert!(observed.outputs.is_empty());
    assert_eq!(observed.port_lane_count, 0);
    let mirror = observer
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap();
    assert_eq!(
        unsigned(field(mirror, "sourceRegistryRecord").unwrap(), "fillRatio"),
        Some(65535)
    );
}

#[test]
fn review_3_confirmed_equal_target_ratio_is_not_requeued() {
    let (mut state, views, command) = salvage_setup();
    let mut prior = state
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap()
        .clone();
    set(
        &mut prior,
        "targetRegistryRecord",
        CanonicalValue::Object(vec![
            (
                "fillRatio".into(),
                number(65535, command.kind, "RATIO").unwrap(),
            ),
            (
                "revealedAt".into(),
                number(1, command.kind, "REVEALED_AT").unwrap(),
            ),
        ]),
    )
    .unwrap();
    stored(&mut state, prior);
    let result = apply_salvage(&mut state, &views, &command, &salvage_authority()).unwrap();
    assert!(result.outputs.is_empty());
    assert!(
        state
            .j_batch_state
            .as_ref()
            .is_none_or(|batch| batch.batch.hash_ladder_registrations.is_empty())
    );
}

#[test]
fn review_7_full_draft_salvage_publishes_independently() {
    let (mut state, views, command) = salvage_setup();
    let registration = target_registration(&state, 65535);
    let batch = state.j_batch_state.get_or_insert_with(Default::default);
    for i in 0..32 {
        let mut unrelated = registration.clone();
        unrelated.full_hash = [i; 32];
        batch.batch.hash_ladder_registrations.push(unrelated);
    }
    let before = state.j_batch_state.clone();
    let result = apply_salvage(&mut state, &views, &command, &salvage_authority()).unwrap();
    assert_eq!(result.j_outputs.len(), 1);
    assert_eq!(result.hashes_to_sign.len(), 1);
    assert!(result.outputs.is_empty());
    assert!(result.proposal_work.is_empty());
    assert!(result.events.is_empty());
    assert_eq!(state.j_batch_state, before);
    assert!(
        field(
            state
                .cross_jurisdiction_swaps
                .as_ref()
                .unwrap()
                .get("order-1")
                .unwrap(),
            "pendingTargetRegistryReveal"
        )
        .is_some()
    );
}

#[test]
fn review_2_target_hub_rejects_different_ladders() {
    let mut state = EntityStateSlice::empty(
        "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
        1_000,
    );
    state
        .known_accounts
        .insert("0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4".into());
    let mut next = prepared_route(&route("intent", false), "runtime-seed", 1_000).unwrap();
    set(&mut next, "status", string("resting")).unwrap();
    let mut target = field(&next, "targetPull").unwrap().clone();
    set(
        &mut target,
        "partialRoot",
        string(&format!("0x{}", "ab".repeat(32))),
    )
    .unwrap();
    set(&mut next, "targetPull", target).unwrap();
    let result = register(&mut state, next, i64::MAX, &[]);
    let result = result.expect("binding refusal is a committed status, not tx rejection");
    assert!(result.proposal_work.is_empty());
    assert!(result.outputs.is_empty());
    assert!(
        matches!(&result.events[..], [EntityFrameEvent::Status { message }]
        if message == "❌ Cross-j register order-1 rejected before Account queue: Cross-j pull ladders do not match")
    );
    assert!(state.cross_jurisdiction_swaps.is_none());
}

#[test]
fn review_2_reamend_missing_opening_pull_is_typed_reject_for_every_participant() {
    for local in [
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
        "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
        "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
    ] {
        let state = EntityStateSlice::empty(local, 1_000);
        let mut next = prepared_route(&route("intent", false), "runtime-seed", 1_000).unwrap();
        set(&mut next, "status", string("resting")).unwrap();
        remove(&mut next, "targetPull").unwrap();
        let command = tx(EntityTxKind::RegisterCrossJurisdictionSwap, next);
        let authority = authority("any", 1, "0x1111111111111111111111111111111111111111");
        let error = setup::opening_refusal(&state, &command, &authority)
            .expect_err("a missing opening pull is a typed peer rejection");
        assert!(
            matches!(error, EntityKernelError::RejectedEntityTx { detail, .. }
            if detail == "CROSS_J_REGISTER_OPENING_PULLS_MISSING:order-1")
        );
    }
}

/// The route hash covers no progress, so a repeated opening must not teach a book trades it never made.
#[test]
fn a_registration_carries_no_progress() {
    let state = EntityStateSlice::empty(
        "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
        1_000,
    );
    for (field, value) in [
        ("status", string("partially_filled")),
        ("executionSourceAmount", CanonicalValue::BigInt(1.into())),
    ] {
        let mut next = resting_route();
        set(&mut next, field, value).unwrap();
        let command = tx(EntityTxKind::RegisterCrossJurisdictionSwap, next);
        let authority = authority("any", 1, "0x1111111111111111111111111111111111111111");
        let error = setup::opening_refusal(&state, &command, &authority).unwrap_err();
        assert!(
            matches!(error, EntityKernelError::RejectedEntityTx { detail, .. }
            if detail == "CROSS_J_REGISTER_ROUTE_NOT_OPENING:order-1")
        );
    }
}

#[test]
fn review_2_reamend_users_store_mismatched_ladders_without_hub_admission() {
    for local in [
        "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
        "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
    ] {
        let mut state = EntityStateSlice::empty(local, 1_000);
        let mut next = prepared_route(&route("intent", false), "runtime-seed", 1_000).unwrap();
        set(&mut next, "status", string("resting")).unwrap();
        let mut target = field(&next, "targetPull").unwrap().clone();
        set(
            &mut target,
            "partialRoot",
            string(&format!("0x{}", "ab".repeat(32))),
        )
        .unwrap();
        set(&mut next, "targetPull", target).unwrap();
        let result = register(&mut state, next.clone(), i64::MAX, &[]).unwrap();
        assert_eq!(
            state
                .cross_jurisdiction_swaps
                .as_ref()
                .unwrap()
                .get("order-1"),
            Some(&next)
        );
        assert!(result.outputs.is_empty());
        assert!(result.proposal_work.is_empty());
        assert_eq!(
            result.events,
            vec![EntityFrameEvent::Status {
                message: "🌉 Cross-j swap order-1 registered".into(),
            }]
        );
    }
}

#[test]
fn review_4_terminal_register_cannot_resurrect() {
    let mut state = EntityStateSlice::empty(
        "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
        1_000,
    );
    state
        .known_accounts
        .insert("0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4".into());
    let mut next = prepared_route(&route("intent", false), "runtime-seed", 1_000).unwrap();
    set(&mut next, "status", string("resting")).unwrap();
    let mut prior = next.clone();
    set(&mut prior, "status", string("cancelled")).unwrap();
    stored(&mut state, prior.clone());
    let result = register(&mut state, next, i64::MAX, &[]).unwrap();
    assert!(result.proposal_work.is_empty());
    assert_eq!(
        state
            .cross_jurisdiction_swaps
            .as_ref()
            .unwrap()
            .get("order-1"),
        Some(&prior)
    );
}

#[test]
fn review_4_duplicate_register_emits_no_opening_work() {
    let mut state = EntityStateSlice::empty(
        "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
        1_000,
    );
    state
        .known_accounts
        .insert("0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4".into());
    let mut next = prepared_route(&route("intent", false), "runtime-seed", 1_000).unwrap();
    set(&mut next, "status", string("resting")).unwrap();
    stored(&mut state, next.clone());
    let result = register(&mut state, next, i64::MAX, &[]).unwrap();
    assert!(result.proposal_work.is_empty());
}

#[test]
fn review_5_expired_prepare_cannot_become_durable() {
    let mut state = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        61_000,
    );
    let result = setup::apply_prepare(
        &mut state,
        &BTreeMap::new(),
        &tx(
            EntityTxKind::PrepareCrossJurisdictionSwap,
            route("intent", false),
        ),
    )
    .unwrap();
    assert!(result.outputs.is_empty());
    assert!(
        state
            .cross_jurisdiction_swaps
            .as_ref()
            .is_none_or(|routes| routes.get("order-1").is_none())
    );
}

/// The Account refuses these offers in every state, so a stored intent would stop the Hub at its proposal.
#[test]
fn an_order_that_no_account_accepts_is_refused_before_it_is_stored() {
    let prepare = |change: &dyn Fn(&mut CanonicalValue)| {
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            61_000,
        );
        let mut intent = route("intent", false);
        change(&mut intent);
        let result = setup::apply_prepare(
            &mut state,
            &BTreeMap::new(),
            &tx(EntityTxKind::PrepareCrossJurisdictionSwap, intent),
        );
        assert!(state.cross_jurisdiction_swaps.is_none());
        result.map(|_| ())
    };
    let refused = |change: &dyn Fn(&mut CanonicalValue)| {
        let error = format!("{:?}", prepare(change).unwrap_err());
        assert!(
            error.contains("CROSS_J_RAW_PREPARE_OFFER_INVALID"),
            "{error}"
        );
    };
    prepare(&|_| ()).expect("the unchanged order only expires");
    refused(&|route| set(route, "orderId", string("a/b")).unwrap());
    refused(&|route| {
        set(
            route,
            "makerEntityId",
            string("0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"),
        )
        .unwrap();
    });
}

#[test]
fn review_5_response_window_mismatch_does_not_become_durable() {
    let mut state = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        1_000,
    );
    state
        .known_accounts
        .insert("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into());
    let result = apply_cross_jurisdiction_entity_txs(
        &mut state,
        &BTreeMap::from([(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into(),
            source_clock_view(10, 10),
        )]),
        &[tx(
            EntityTxKind::PrepareCrossJurisdictionSwap,
            route("intent", false),
        )],
        None,
        &authority(
            "source-hub-signer",
            1,
            "0x1111111111111111111111111111111111111111",
        ),
    )
    .unwrap();
    assert!(result.outputs.is_empty());
    assert!(state.cross_jurisdiction_swaps.is_none());
}

#[test]
fn review_5_expiry_between_prepare_and_wake_does_not_halt() {
    let mut state = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        1_000,
    );
    stored(&mut state, route("intent", false));
    let result = build_proposer_materializations(
        &state,
        "runtime-seed",
        61_000,
        "source-hub-signer",
        &authority(
            "source-hub-signer",
            1,
            "0x1111111111111111111111111111111111111111",
        ),
        &BTreeMap::new(),
        &BTreeMap::new(),
        &BTreeSet::new(),
        false,
    )
    .unwrap();
    assert!(result.is_empty());
}

#[test]
fn review_9_clear_intent_is_typed_reject() {
    let mut state = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        1_000,
    );
    stored(&mut state, route("intent", false));
    let command = projected(
        EntityTxKind::RequestCrossJurisdictionClear,
        obj(vec![
            ("orderId", string("order-1")),
            ("cancelRemainder", CanonicalValue::Bool(true)),
        ]),
    )
    .unwrap();
    let error = apply_clear_request(
        &mut state,
        &BTreeMap::from([(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into(),
            account_view(),
        )]),
        &command,
    )
    .unwrap_err();
    assert!(matches!(error, EntityKernelError::RejectedEntityTx { .. }));
}

#[test]
fn review_10_materialization_of_just_cancelled_exact_intent_is_absorbed() {
    let mut state = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        1_000,
    );
    let next = prepared_route(&route("intent", false), "runtime-seed", 1_000).unwrap();
    let mut prior = next.clone();
    remove(&mut prior, "sourcePull").unwrap();
    remove(&mut prior, "targetPull").unwrap();
    set(&mut prior, "status", string("cancelled")).unwrap();
    stored(&mut state, prior.clone());
    let result = apply_materialize_swap(
        &mut state,
        &BTreeMap::new(),
        &tx(EntityTxKind::MaterializeCrossJurisdictionSwap, next),
    )
    .unwrap();
    assert!(result.outputs.is_empty());
    assert_eq!(
        state
            .cross_jurisdiction_swaps
            .as_ref()
            .unwrap()
            .get("order-1"),
        Some(&prior)
    );
}

#[test]
fn review_11_same_sequence_different_execution_amounts_is_typed_reject() {
    let mut state = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        1_000,
    );
    let mut next = canonical_route(
        &route("resting", false),
        EntityTxKind::CrossJurisdictionFillNotice,
    )
    .unwrap();
    for (key, value) in [
        (
            "fillSeq",
            number(1, EntityTxKind::CrossJurisdictionFillNotice, "SEQ").unwrap(),
        ),
        (
            "cumulativeFillRatio",
            number(100, EntityTxKind::CrossJurisdictionFillNotice, "RATIO").unwrap(),
        ),
        ("executionSourceAmount", CanonicalValue::BigInt(1.into())),
        ("executionTargetAmount", CanonicalValue::BigInt(1.into())),
    ] {
        set(&mut next, key, value).unwrap();
    }
    let data = obj(vec![
        ("orderId", string("order-1")),
        ("routeHash", field(&next, "routeHash").unwrap().clone()),
        ("fillSeq", field(&next, "fillSeq").unwrap().clone()),
        (
            "cumulativeExecutionSourceAmount",
            CanonicalValue::BigInt(2.into()),
        ),
        (
            "cumulativeExecutionTargetAmount",
            CanonicalValue::BigInt(1.into()),
        ),
    ]);
    stored(&mut state, next);
    let error = committed::apply_source_hub_fill_progress(
        &mut state,
        &data,
        EntityTxKind::CrossJurisdictionFillNotice,
        rejected,
    )
    .unwrap_err();
    assert!(matches!(error, EntityKernelError::RejectedEntityTx { .. }));
}

/// A wrong delivered notice is refused alone; the same fault in our own book stops the Runtime.
/// A later notice carries the totals of every notice before it, so a lost one is not missed.
#[test]
fn review_13_a_wrong_delivered_notice_is_refused_alone() {
    let kind = EntityTxKind::CrossJurisdictionFillNotice;
    let resting = canonical_route(&route("resting", false), kind).unwrap();
    let hash = field(&resting, "routeHash").unwrap().clone();
    let notice = |field: &str, value: CanonicalValue| {
        let mut data = obj(vec![
            ("orderId", string("order-1")),
            ("routeHash", hash.clone()),
            ("fillSeq", number(3, kind, "SEQ").unwrap()),
            (
                "cumulativeExecutionSourceAmount",
                CanonicalValue::BigInt(1.into()),
            ),
            (
                "cumulativeExecutionTargetAmount",
                CanonicalValue::BigInt(1.into()),
            ),
        ]);
        set(&mut data, field, value).unwrap();
        data
    };
    let mut state = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        1_000,
    );
    stored(&mut state, resting);
    let before = state.clone();
    for (name, value) in [
        ("orderId", string("never-stored")),
        ("routeHash", string(&format!("0x{}", "ee".repeat(32)))),
        (
            "routeHash",
            string(&format!(
                " {}",
                text(&obj(vec![("hash", hash.clone())]), "hash").unwrap()
            )),
        ),
        (
            "cumulativeExecutionSourceAmount",
            CanonicalValue::BigInt(0.into()),
        ),
        (
            "cumulativeExecutionTargetAmount",
            CanonicalValue::BigInt(BigInt::from(10).pow(40)),
        ),
    ] {
        let data = notice(name, value);
        let delivered =
            committed::apply_source_hub_fill_progress(&mut state, &data, kind, rejected);
        assert!(
            matches!(delivered, Err(EntityKernelError::RejectedEntityTx { .. })),
            "{name}"
        );
        let own = committed::apply_source_hub_fill_progress(&mut state, &data, kind, invalid);
        assert!(
            matches!(own, Err(EntityKernelError::InvalidLocalEntityTx { .. })),
            "{name}"
        );
        assert_eq!(state, before);
    }
    let good = notice("orderId", string("order-1"));
    for status in ["intent", "target_prepared"] {
        let mut early = state.clone();
        let mut unopened = canonical_route(&route("resting", false), kind).unwrap();
        set(&mut unopened, "status", string(status)).unwrap();
        stored(&mut early, unopened);
        let result = committed::apply_source_hub_fill_progress(&mut early, &good, kind, rejected);
        let error = result.unwrap_err().to_string();
        assert!(error.contains(&format!("CROSS_J_FILL_ROUTE_NOT_OPEN:order-1:{status}")));
    }
    committed::apply_source_hub_fill_progress(&mut state, &good, kind, rejected)
        .unwrap()
        .expect("progress");
    let routes = state.cross_jurisdiction_swaps.as_ref().unwrap();
    assert_eq!(unsigned(routes.get("order-1").unwrap(), "fillSeq"), Some(3));
}

#[test]
fn review_12_forged_salvage_ratio_is_absorbed() {
    let mut state = EntityStateSlice::empty(
        "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
        1_000,
    );
    let next = prepared_route(&route("intent", false), "runtime-seed", 1_000).unwrap();
    let proof = hash_ladder_proof("runtime-seed", text(&next, "routeHash").unwrap());
    stored(&mut state, next);
    let command = projected(
        EntityTxKind::CrossJurisdictionSalvage,
        obj(vec![
            ("routeId", string("order-1")),
            ("binary", string(&reveal_binary(&proof, 65535))),
            (
                "fillRatio",
                number(1, EntityTxKind::CrossJurisdictionSalvage, "RATIO").unwrap(),
            ),
        ]),
    )
    .unwrap();
    let before = state.clone();
    let result =
        apply_salvage(&mut state, &BTreeMap::new(), &command, &salvage_authority()).unwrap();
    assert!(result.outputs.is_empty());
    assert_eq!(state, before);
}

#[test]
fn review_13_runtime_seed_whitespace_is_canonical() {
    let plain = hash_ladder_proof("runtime-seed", "0x1234");
    let spaced = hash_ladder_proof(" runtime-seed\n", "0x1234");
    assert_eq!(plain.full_hash, spaced.full_hash);
    assert_eq!(plain.partial_root, spaced.partial_root);
}

fn target_registration(
    state: &EntityStateSlice,
    ratio: u16,
) -> crate::j_batch::HashLadderRegistration {
    let route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap();
    let pull = field(route, "targetPull").unwrap();
    let kind = EntityTxKind::CrossJurisdictionSalvage;
    crate::j_batch::HashLadderRegistration {
        counterparty_entity: word(
            nested_text(route, "target", "entityId").unwrap(),
            kind,
            "PEER",
        )
        .unwrap(),
        target_role: true,
        full_hash: word(text(pull, "fullHash").unwrap(), kind, "HASH").unwrap(),
        partial_root: word(text(pull, "partialRoot").unwrap(), kind, "ROOT").unwrap(),
        witness: crate::j_batch::HashLadderWitness {
            fill_ratio: ratio,
            full_secret: [0; 32],
            reveals: [[0; 32]; 4],
        },
    }
}

fn source_queue_setup() -> (
    EntityStateSlice,
    BTreeMap<String, crate::local_financial::LocalAccountFinancialView>,
    CanonicalEntityTx,
) {
    let (mut state, views, command) = salvage_setup();
    let mut route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap()
        .clone();
    let mut source = field(&route, "source").unwrap().clone();
    set(
        &mut source,
        "entityId",
        string(&format!("0x{}", "11".repeat(32))),
    )
    .unwrap();
    set(
        &mut source,
        "counterpartyEntityId",
        string(&format!("0x{}", "22".repeat(32))),
    )
    .unwrap();
    set(&mut route, "source", source).unwrap();
    state.entity_id = format!("0x{}", "22".repeat(32));
    stored(&mut state, route);
    (state, views, command)
}

fn source_registration(
    state: &EntityStateSlice,
    ratio: u16,
) -> crate::j_batch::HashLadderRegistration {
    let route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap();
    let pull = field(route, "sourcePull").unwrap();
    let mut registration = target_registration(state, ratio);
    registration.target_role = false;
    registration.counterparty_entity = [0x11; 32];
    registration.full_hash = word(
        text(pull, "fullHash").unwrap(),
        EntityTxKind::CrossJurisdictionSalvage,
        "HASH",
    )
    .unwrap();
    registration.partial_root = word(
        text(pull, "partialRoot").unwrap(),
        EntityTxKind::CrossJurisdictionSalvage,
        "ROOT",
    )
    .unwrap();
    registration
}

#[test]
fn review_3_amend_membership_precedes_maximum_conflict() {
    for existing in ["confirmed", "queued", "pending"] {
        let (mut state, _, command) = source_queue_setup();
        let retry = source_registration(&state, 100);
        let newer = source_registration(&state, 200);
        let mut prior = state
            .cross_jurisdiction_swaps
            .as_ref()
            .unwrap()
            .get("order-1")
            .unwrap()
            .clone();
        if existing == "confirmed" {
            set(
                &mut prior,
                "sourceRegistryRecord",
                CanonicalValue::Object(vec![
                    (
                        "fillRatio".into(),
                        number(100, command.kind, "RATIO").unwrap(),
                    ),
                    (
                        "revealedAt".into(),
                        number(1, command.kind, "REVEALED_AT").unwrap(),
                    ),
                ]),
            )
            .unwrap();
        } else if existing == "pending" {
            set(
                &mut prior,
                "pendingSourceRegistryReveal",
                pending_witness_value(&retry.witness, command.kind).unwrap(),
            )
            .unwrap();
        }
        stored(&mut state, prior);
        let batch = state.j_batch_state.get_or_insert_with(Default::default);
        batch.batch.hash_ladder_registrations.push(newer);
        if existing == "queued" {
            batch.batch.hash_ladder_registrations.push(retry.clone());
        }
        let before = state.clone();
        assert!(
            matches!(
                queue_hash_ladder_registration(&mut state, retry, u64::MAX, command.kind),
                Ok(RevealQueueResult::AlreadyQueued)
            ),
            "{existing} 100 must survive queued 200"
        );
        assert_eq!(state, before);
        let stale = source_registration(&state, 150);
        assert!(queue_hash_ladder_registration(&mut state, stale, u64::MAX, command.kind).is_err());
        assert_eq!(state, before);
    }
}

#[test]
fn review_3_amend_pending_ratio_prevents_stale_admission() {
    let (mut state, _, command) = source_queue_setup();
    let pending = source_registration(&state, 200);
    let mut prior = state
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap()
        .clone();
    set(
        &mut prior,
        "pendingSourceRegistryReveal",
        pending_witness_value(&pending.witness, command.kind).unwrap(),
    )
    .unwrap();
    stored(&mut state, prior);
    state.j_batch_state = Some(Default::default());
    let before = state.clone();
    let stale = source_registration(&state, 150);
    assert!(queue_hash_ladder_registration(&mut state, stale, u64::MAX, command.kind).is_err());
    assert_eq!(state, before);
}

#[test]
fn q50_salvage_preserves_batch_and_retries_immutable_publication() {
    for sent in [false, true] {
        for full in [false, true] {
            let (mut state, views, command) = salvage_setup();
            let mut data = command.frame_data().unwrap().clone();
            let binary = text(&data, "binary").unwrap().to_string();
            set(&mut data, "binary", string(&binary.to_uppercase())).unwrap();
            let command = projected(command.kind, data).unwrap();
            let mut registration = target_registration(&state, 65535);
            registration.witness = salvage_witness(&binary, 65535, command.kind).unwrap();
            let batch = state.j_batch_state.get_or_insert_with(Default::default);
            if full {
                for i in 0..32 {
                    let mut unrelated = registration.clone();
                    unrelated.full_hash = [i; 32];
                    batch.batch.hash_ladder_registrations.push(unrelated);
                }
            }
            if sent {
                batch.status = crate::j_batch::JBatchStatus::Sent;
                batch.sent_batch = Some(crate::j_batch::SentJBatch {
                    batch: crate::j_batch::JBatch::default(),
                    batch_hash: [0xab; 32],
                    encoded_batch: vec![],
                    entity_nonce: 1,
                    first_submitted_at: 1000,
                    last_submitted_at: 1000,
                    submit_attempts: 1,
                    fee_overrides: None,
                    transaction_hash: None,
                    last_failure: None,
                    terminal_failure: None,
                });
            }
            let before_batch = state.j_batch_state.clone();
            let mut expected_route = state
                .cross_jurisdiction_swaps
                .as_ref()
                .unwrap()
                .get("order-1")
                .unwrap()
                .clone();
            set(
                &mut expected_route,
                "pendingTargetRegistryReveal",
                pending_witness_value(&registration.witness, command.kind).unwrap(),
            )
            .unwrap();
            let result = apply_salvage(&mut state, &views, &command, &salvage_authority()).unwrap();
            assert!(result.outputs.is_empty());
            assert!(result.events.is_empty());
            assert!(result.proposal_work.is_empty());
            assert!(
                matches!(&result.j_outputs[..], [crate::EntityJOutput::TargetReveal { registration: actual, .. }] if actual == &registration)
            );
            assert_eq!(result.hashes_to_sign.len(), 1);
            assert_eq!(state.j_batch_state, before_batch);
            assert_eq!(
                state
                    .cross_jurisdiction_swaps
                    .as_ref()
                    .unwrap()
                    .get("order-1"),
                Some(&expected_route)
            );
            let before_retry = state.clone();
            let retry = apply_salvage(&mut state, &views, &command, &salvage_authority()).unwrap();
            assert!(retry.outputs.is_empty());
            assert!(retry.j_outputs.is_empty());
            assert!(retry.hashes_to_sign.is_empty());
            assert!(retry.events.is_empty());
            assert!(retry.proposal_work.is_empty());
            assert_eq!(state, before_retry);
        }
    }
}

#[test]
fn q50_salvage_empty_route_id_preserves_status_precedence() {
    for fill_ratio in [0, 65535] {
        let (mut state, views, command) = salvage_setup();
        let mut data = command.frame_data().unwrap().clone();
        set(&mut data, "routeId", string("")).unwrap();
        set(
            &mut data,
            "fillRatio",
            number(fill_ratio, command.kind, "RATIO").unwrap(),
        )
        .unwrap();
        let command = projected(command.kind, data).unwrap();
        let before = state.clone();
        let result = apply_salvage(&mut state, &views, &command, &salvage_authority()).unwrap();
        assert!(result.outputs.is_empty());
        assert!(result.proposal_work.is_empty());
        assert_eq!(
            result.events,
            vec![EntityFrameEvent::Status {
                message: if fill_ratio == 0 {
                    "🌉 Cross-j reveal port ignored for : invalid result"
                } else {
                    "🌉 Cross-j reveal port  skipped: route not owned here"
                }
                .into()
            }]
        );
        assert_eq!(state, before);
    }
}

#[test]
fn q50_salvage_partial_ratio_prefix_follows_ts_parse_int() {
    for prefix in ["001g", "0x01", "+001", "  01"] {
        let (mut state, _, command) = salvage_setup();
        let route = state
            .cross_jurisdiction_swaps
            .as_ref()
            .unwrap()
            .get("order-1")
            .unwrap();
        let proof = hash_ladder_proof("runtime-seed", text(route, "routeHash").unwrap());
        let canonical = reveal_binary(&proof, 1);
        let mut data = command.frame_data().unwrap().clone();
        set(
            &mut data,
            "binary",
            string(&format!("0x{prefix}{}", &canonical[6..])),
        )
        .unwrap();
        set(
            &mut data,
            "fillRatio",
            number(1, command.kind, "RATIO").unwrap(),
        )
        .unwrap();
        let command = projected(command.kind, data).unwrap();
        let witness = salvage_witness(&canonical, 1, command.kind).unwrap();
        let result =
            apply_salvage(&mut state, &BTreeMap::new(), &command, &salvage_authority()).unwrap();
        assert!(result.outputs.is_empty());
        assert!(result.proposal_work.is_empty());
        assert!(result.events.is_empty());
        assert_eq!(result.j_outputs.len(), 1);
        assert_eq!(result.hashes_to_sign.len(), 1);
        assert_eq!(
            field(
                state
                    .cross_jurisdiction_swaps
                    .as_ref()
                    .unwrap()
                    .get("order-1")
                    .unwrap(),
                "pendingTargetRegistryReveal"
            ),
            Some(&pending_witness_value(&witness, command.kind).unwrap())
        );
        assert!(state.j_batch_state.is_none());
    }
}

#[test]
fn q50_salvage_invalid_evidence_has_exact_status_without_mutation() {
    for (binary, detail) in [
        ("abcd".into(), "HASHLADDER_BINARY_INVALID_HEX"),
        ("0x0".into(), "HASHLADDER_BINARY_INVALID_HEX"),
        (
            format!("0x{}", "gg".repeat(32)),
            "HASHLADDER_FULL_BINARY_INVALID",
        ),
        ("0xgg".into(), "HASHLADDER_BINARY_INVALID_LENGTH:1"),
        (
            format!("0x0000{}", "00".repeat(128)),
            "HASHLADDER_PARTIAL_BINARY_RATIO_INVALID:0",
        ),
        (
            format!("0xffff{}", "00".repeat(128)),
            "HASHLADDER_PARTIAL_BINARY_RATIO_INVALID:65535",
        ),
        (
            format!("0xgggg{}", "00".repeat(128)),
            "HASHLADDER_PARTIAL_BINARY_RATIO_INVALID:NaN",
        ),
        (
            format!("0x0001{}", "gg".repeat(128)),
            "HASHLADDER_PARTIAL_BINARY_REVEALS_INVALID",
        ),
        (
            format!("0x{}", "00".repeat(32)),
            "HASHLADDER_BINARY_VERIFY_FAILED",
        ),
    ] {
        let (mut state, views, command) = salvage_setup();
        let mut data = command.frame_data().unwrap().clone();
        set(&mut data, "binary", string(&binary)).unwrap();
        let command = projected(command.kind, data).unwrap();
        let before = state.clone();
        let result = apply_salvage(&mut state, &views, &command, &salvage_authority()).unwrap();
        assert_eq!(
            result.events,
            vec![EntityFrameEvent::Status {
                message: format!("❌ Cross-j reveal port order-1 invalid pull binary: {detail}")
            }]
        );
        assert!(result.outputs.is_empty());
        assert!(result.proposal_work.is_empty());
        assert_eq!(state, before);
    }
}

#[test]
fn q48_salvage_uppercase_prefix_full_evidence_publishes_before_dispute() {
    let (mut state, _, command) = salvage_setup();
    let mut route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap()
        .clone();
    set(&mut route, "status", string("resting")).unwrap();
    stored(&mut state, route.clone());
    let mut data = command.frame_data().unwrap().clone();
    let binary = text(&data, "binary").unwrap().to_string();
    set(&mut data, "binary", string(&binary.to_uppercase())).unwrap();
    let command = projected(command.kind, data).unwrap();
    let before = state.clone();
    let result =
        apply_salvage(&mut state, &BTreeMap::new(), &command, &salvage_authority()).unwrap();
    assert!(result.outputs.is_empty());
    assert!(result.proposal_work.is_empty());
    assert!(result.events.is_empty());
    assert_eq!(result.j_outputs.len(), 1);
    assert_eq!(result.hashes_to_sign.len(), 1);
    let pending = obj(vec![
        ("fillRatio", number(65535, command.kind, "RATIO").unwrap()),
        ("fullSecret", string(&binary)),
        (
            "reveals",
            CanonicalValue::Array(vec![string(&format!("0x{}", "00".repeat(32))); 4]),
        ),
    ]);
    set(&mut route, "pendingTargetRegistryReveal", pending).unwrap();
    set(
        &mut route,
        "updatedAt",
        number(state.timestamp, command.kind, "TIMESTAMP").unwrap(),
    )
    .unwrap();
    let mut expected = before;
    stored(&mut expected, route);
    assert_eq!(state, expected);
}

#[test]
fn q48_salvage_raw_uppercase_empty_prefix_is_zero_fill_without_state_mutation() {
    let (mut state, _, command) = salvage_setup();
    let mut route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap()
        .clone();
    set(&mut route, "status", string("resting")).unwrap();
    stored(&mut state, route);
    let mut data = command.frame_data().unwrap().clone();
    set(&mut data, "binary", string("0X")).unwrap();
    let command = projected(command.kind, data).unwrap();
    let before = state.clone();
    let result =
        apply_salvage(&mut state, &BTreeMap::new(), &command, &salvage_authority()).unwrap();
    assert_eq!(state, before);
    assert!(result.outputs.is_empty());
    assert!(result.proposal_work.is_empty());
    assert_eq!(
        result.events,
        vec![EntityFrameEvent::Status {
            message: "🌉 Cross-j reveal port ignored for order-1: zero fill".into(),
        }]
    );
}

#[test]
fn q46_salvage_empty_binary_preserves_owned_route_validation_and_finality() {
    for status in ["resting", "settled"] {
        for missing_pull in [false, true] {
            let (mut state, views, command) = salvage_setup();
            let mut route = state
                .cross_jurisdiction_swaps
                .as_ref()
                .unwrap()
                .get("order-1")
                .unwrap()
                .clone();
            set(&mut route, "status", string(status)).unwrap();
            if missing_pull {
                remove(&mut route, "targetPull").unwrap();
            }
            stored(&mut state, route);
            let mut data = command.frame_data().unwrap().clone();
            set(&mut data, "binary", string("0x")).unwrap();
            set(
                &mut data,
                "fillRatio",
                number(1, command.kind, "RATIO").unwrap(),
            )
            .unwrap();
            let command = projected(command.kind, data).unwrap();
            let before = state.clone();
            let result = apply_salvage(&mut state, &views, &command, &salvage_authority());
            assert_eq!(state, before);
            if missing_pull {
                assert!(
                    matches!(result.unwrap_err(), EntityKernelError::InvalidLocalEntityTx { detail, .. }
                    if detail.contains("TARGET_PULL_MISSING"))
                );
            } else {
                let result = result.unwrap();
                assert!(result.outputs.is_empty());
                assert!(result.proposal_work.is_empty());
                let events = if status == "settled" {
                    vec![]
                } else {
                    vec![EntityFrameEvent::Status {
                        message: "🌉 Cross-j reveal port ignored for order-1: empty result".into(),
                    }]
                };
                assert_eq!(result.events, events);
            }
        }
    }
}

#[test]
fn q46_salvage_unowned_positive_claim_is_status_only() {
    for ownership in ["missing collection", "unknown route", "non-owner"] {
        let (mut state, views, command) = salvage_setup();
        match ownership {
            "missing collection" => state.cross_jurisdiction_swaps = None,
            "unknown route" => {
                state
                    .cross_jurisdiction_swaps
                    .as_mut()
                    .unwrap()
                    .remove("order-1")
                    .unwrap();
            }
            "non-owner" => {
                state.entity_id = format!("0x{}", "33".repeat(32));
                let mut route = state
                    .cross_jurisdiction_swaps
                    .as_ref()
                    .unwrap()
                    .get("order-1")
                    .unwrap()
                    .clone();
                // Unowned corruption must not enter owned-route validation.
                remove(&mut route, "targetPull").unwrap();
                stored(&mut state, route);
            }
            _ => unreachable!(),
        }
        let mut data = command.frame_data().unwrap().clone();
        set(
            &mut data,
            "fillRatio",
            number(1, command.kind, "RATIO").unwrap(),
        )
        .unwrap();
        let command = projected(command.kind, data).unwrap();
        let before = state.clone();
        let result = apply_salvage(&mut state, &views, &command, &salvage_authority())
            .expect("unowned evidence cannot halt");
        assert_eq!(state, before);
        assert!(result.outputs.is_empty());
        assert!(result.proposal_work.is_empty());
        assert_eq!(
            result.events,
            vec![EntityFrameEvent::Status {
                message: "🌉 Cross-j reveal port order-1 skipped: route not owned here".into(),
            }]
        );
    }
}

#[test]
fn review_12_amend_out_of_range_claim_is_status_not_fatal() {
    for (ratio, normalized_claim) in [
        ("-1", None),
        ("-0.25", None),
        ("-1e-7", None),
        ("0", None),
        ("0.75", None),
        ("65536", Some("65536")),
        ("65536.75", Some("65536")),
        ("1e+21", Some("1e+21")),
    ] {
        let (mut state, views, command) = salvage_setup();
        let mut data = command.frame_data().unwrap().clone();
        set(
            &mut data,
            "fillRatio",
            CanonicalValue::Number(CanonicalNumber::parse_js_canonical(ratio).unwrap()),
        )
        .unwrap();
        let command = projected(command.kind, data).unwrap();
        let before = state.clone();
        let result = apply_salvage(&mut state, &views, &command, &salvage_authority())
            .expect("untrusted ratio cannot halt");
        assert!(result.outputs.is_empty());
        assert!(result.proposal_work.is_empty());
        assert_eq!(state, before);
        let expected = match normalized_claim {
            None => "🌉 Cross-j reveal port ignored for order-1: invalid result".to_string(),
            Some(claim) => format!(
                "❌ Cross-j reveal port order-1 fill mismatch: claimed {claim}, verified 65535"
            ),
        };
        assert_eq!(
            result.events,
            vec![EntityFrameEvent::Status { message: expected }]
        );
    }
}

#[test]
fn review_12_amend_missing_target_pull_stays_fatal() {
    for status in ["resting", "settled"] {
        let (mut state, views, command) = salvage_setup();
        let mut prior = state
            .cross_jurisdiction_swaps
            .as_ref()
            .unwrap()
            .get("order-1")
            .unwrap()
            .clone();
        remove(&mut prior, "targetPull").unwrap();
        set(&mut prior, "status", string(status)).unwrap();
        stored(&mut state, prior);
        let mut data = command.frame_data().unwrap().clone();
        set(
            &mut data,
            "fillRatio",
            number(65536, command.kind, "RATIO").unwrap(),
        )
        .unwrap();
        let command = projected(command.kind, data).unwrap();
        let before = state.clone();
        let error = apply_salvage(&mut state, &views, &command, &salvage_authority()).unwrap_err();
        assert!(
            matches!(error, EntityKernelError::InvalidLocalEntityTx { detail, .. } if detail.contains("TARGET_PULL_MISSING"))
        );
        assert_eq!(state, before);
    }
}

#[test]
fn review_3_reamend_salvage_retry_preserves_pending_publication_across_batch_flush() {
    for full in [false, true] {
        let (mut state, views, command) = salvage_setup();
        let first = apply_salvage(&mut state, &views, &command, &salvage_authority()).unwrap();
        assert_eq!(first.j_outputs.len(), 1);
        if full {
            let registration = target_registration(&state, 65535);
            let batch = state.j_batch_state.get_or_insert_with(Default::default);
            for i in 0..32 {
                let mut unrelated = registration.clone();
                unrelated.full_hash = [i; 32];
                batch.batch.hash_ladder_registrations.push(unrelated);
            }
        }
        let before = state.clone();
        let retry = apply_salvage(&mut state, &views, &command, &salvage_authority()).unwrap();
        assert_eq!(state, before);
        assert!(retry.j_outputs.is_empty());
        assert!(retry.hashes_to_sign.is_empty());
        assert!(retry.outputs.is_empty());
        assert_eq!(
            flush_deferred_hash_ladder_reveals(&mut state, None).unwrap(),
            0
        );
        assert_eq!(
            state, before,
            "batch flushing must not consume standalone publication evidence"
        );
    }
}

#[test]
fn review_5_amend_source_user_clock_failure_remains_fatal() {
    for missing in [false, true] {
        let mut state = EntityStateSlice::empty(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
            1_000,
        );
        state
            .known_accounts
            .insert("0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1".into());
        let views = if missing {
            BTreeMap::new()
        } else {
            BTreeMap::from([(
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1".into(),
                source_clock_view(10, 10),
            )])
        };
        let before = state.clone();
        let result = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &views,
            &[tx(
                EntityTxKind::PrepareCrossJurisdictionSwap,
                route("intent", false),
            )],
            None,
            &authority(
                "source-user-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            ),
        );
        let error =
            result.expect_err("source-user authority corruption must not become a hub status");
        let expected = if missing {
            "CROSS_J_PREPARED_SOURCE_ACCOUNT_MISSING"
        } else {
            "CROSS_J_PREPARED_SOURCE_ACCOUNT_CLOCK_MISMATCH"
        };
        assert!(
            matches!(error, EntityKernelError::InvalidLocalEntityTx { detail, .. } if detail.starts_with(expected))
        );
        assert_eq!(state, before);
    }
}

#[test]
fn review_13_amend_ecmascript_trim_not_rust_whitespace() {
    let plain = hash_ladder_proof("runtime-seed", "0x1234");
    let bom = hash_ladder_proof("\u{feff}runtime-seed\u{feff}", "0x1234");
    assert_eq!(plain.full_hash, bom.full_hash);
    assert_eq!(plain.partial_root, bom.partial_root);
    let nel = hash_ladder_proof("\u{0085}runtime-seed\u{0085}", "0x1234");
    assert_ne!(plain.full_hash, nel.full_hash);
    assert_ne!(plain.partial_root, nel.partial_root);
}

#[test]
fn review_13_amend_exact_trim_set_and_seed_presence() {
    let codepoints = [
        0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
        0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
        0xfeff,
    ];
    let state = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        1000,
    );
    let auth = authority(
        "source-hub-signer",
        1,
        "0x1111111111111111111111111111111111111111",
    );
    for codepoint in codepoints {
        let char = char::from_u32(codepoint).unwrap();
        assert_eq!(
            trim_ecmascript(&format!("{char}runtime-seed{char}")),
            "runtime-seed"
        );
        let result = build_proposer_materializations(
            &state,
            &char.to_string(),
            1000,
            "source-hub-signer",
            &auth,
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeSet::new(),
            false,
        );
        assert!(
            matches!(result, Err(EntityKernelError::InvalidLocalEntityTx { detail, .. }) if detail == "RUNTIME_SEED_MISSING")
        );
    }
    for codepoint in [0x85, 0x180e, 0x200b] {
        let char = char::from_u32(codepoint).unwrap();
        assert_eq!(trim_ecmascript(&char.to_string()), char.to_string());
        assert!(
            build_proposer_materializations(
                &state,
                &char.to_string(),
                1000,
                "source-hub-signer",
                &auth,
                &BTreeMap::new(),
                &BTreeMap::new(),
                &BTreeSet::new(),
                false
            )
            .unwrap()
            .is_empty()
        );
    }
}

/// The order shows what the chain paid, also when this side never saw a fill.
#[test]
fn dispute_finality_records_the_ratio_the_chain_paid() {
    let kind = EntityTxKind::DisputeFinalize;
    let vectors: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/cross-j-absolute-deadline.json"
    ))
    .unwrap();
    let encoded = vectors[0]["encodedBatch"].as_str().unwrap();
    let depository = "0x1111111111111111111111111111111111111111";
    let peer = "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1";
    let user = "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2";
    let mut next = prepared_route(&route("intent", false), "runtime-seed", 1_000).unwrap();
    let mut pull = field(&next, "sourcePull").unwrap().clone();
    for (name, value) in [
        ("signedAmount", CanonicalValue::BigInt(100.into())),
        ("fullHash", string(&format!("0x{}", "41".repeat(32)))),
        ("partialRoot", string(&format!("0x{}", "42".repeat(32)))),
        ("deadline", number(120, kind, "DEADLINE").unwrap()),
    ] {
        set(&mut pull, name, value).unwrap();
    }
    set(&mut next, "sourcePull", pull).unwrap();
    let record = obj(vec![
        ("fillRatio", number(32_768, kind, "RATIO").unwrap()),
        ("revealedAt", number(120, kind, "TIME").unwrap()),
    ]);
    set(&mut next, "sourceRegistryRecord", record).unwrap();
    let mut state = EntityStateSlice::empty(user, 150_000);
    stored(&mut state, next);
    let body = crate::j_batch::ProofBody {
        watch_seed: [0; 32],
        left_response_seconds: 10,
        right_response_seconds: 20,
        offdeltas: Vec::new(),
        token_ids: Vec::new(),
        transformers: vec![crate::j_batch::TransformerClause {
            transformer_address: [0x44; 20],
            encoded_batch: ::hex::decode(encoded.trim_start_matches("0x")).unwrap(),
            allowances: Vec::new(),
        }],
    };
    let view = xln_rscore_batch::ResidentAccountDisputeView {
        clause_evaluator: Some([0x44; 20]),
        active_dispute: Some(obj(vec![
            ("disputeStartTimestamp", number(110, kind, "START").unwrap()),
            ("disputeTimeout", number(140, kind, "TIMEOUT").unwrap()),
        ])),
        ..dispute_view()
    };
    settlement::terminalize_finalized_routes(
        &mut state,
        peer,
        Some(&authority("source-user-signer", 1, depository)),
        &body,
        &view,
        &mut Vec::new(),
    )
    .unwrap();
    let routes = state.cross_jurisdiction_swaps.as_ref().unwrap();
    let settled = routes.get("order-1").unwrap();
    assert_eq!(text(settled, "status"), Some("settled"));
    assert_eq!(unsigned(settled, "cumulativeFillRatio"), Some(32_768));
}

/// The close of a buyer pays the exact quote it spent, so a step that spends more than its ratio
/// claims must never be stored.
#[test]
fn a_fill_step_above_the_limit_price_is_refused() {
    let kind = EntityTxKind::CrossJurisdictionFillNotice;
    let mut buyer = canonical_route(&route("resting", false), kind).unwrap();
    if xln_rscore_engine::cross_j_route::canonical_source_is_base(&buyer).unwrap() {
        let source = field(&buyer, "source").unwrap().clone();
        let target = field(&buyer, "target").unwrap().clone();
        set(&mut buyer, "source", target).unwrap();
        set(&mut buyer, "target", source).unwrap();
    }
    assert!(!xln_rscore_engine::cross_j_route::canonical_source_is_base(&buyer).unwrap());
    for leg in ["source", "target"] {
        let mut value = field(&buyer, leg).unwrap().clone();
        set(
            &mut value,
            "amount",
            CanonicalValue::BigInt(65_535_000.into()),
        )
        .unwrap();
        set(&mut buyer, leg, value).unwrap();
    }
    let step = |source: i64, target: i64| {
        obj(vec![
            ("fillSeq", number(2, kind, "SEQ").unwrap()),
            (
                "cumulativeExecutionSourceAmount",
                CanonicalValue::BigInt(source.into()),
            ),
            (
                "cumulativeExecutionTargetAmount",
                CanonicalValue::BigInt(target.into()),
            ),
        ])
    };
    let before = buyer.clone();
    let refused = committed::with_fill_progress(
        &mut buyer,
        &step(40_000_000, 32_000_000),
        2_000,
        kind,
        rejected,
    );
    assert!(matches!(
        refused,
        Err(EntityKernelError::RejectedEntityTx { .. })
    ));
    assert_eq!(buyer, before);
    committed::with_fill_progress(
        &mut buyer,
        &step(32_000_000, 32_000_000),
        2_000,
        kind,
        rejected,
    )
    .expect("the limit price itself is a trade");
}

/// The route hash does not cover traded amounts, so a book never takes them from the order's Hub.
#[test]
fn a_book_admits_only_an_untraded_order() {
    let kind = EntityTxKind::AdmitCrossJurisdictionBookOrder;
    let opening = canonical_route(&route("resting", true), kind).unwrap();
    let mut state = EntityStateSlice::empty(route_book_owner(&opening), 1_000);
    let before = state.clone();
    for (name, value) in [
        ("status", string("partially_filled")),
        ("fillSeq", number(1, kind, "SEQ").unwrap()),
        (
            "executionSourceAmount",
            CanonicalValue::BigInt(BigInt::from(10).pow(40)),
        ),
    ] {
        let mut traded = opening.clone();
        set(&mut traded, name, value).unwrap();
        assert!(
            matches!(
                apply_admit(&mut state, &tx(kind, traded)),
                Err(EntityKernelError::RejectedEntityTx { .. })
            ),
            "{name}"
        );
        assert_eq!(state, before);
    }
    apply_admit(&mut state, &tx(kind, opening)).expect("an untraded order");
}

/// The route hash does not cover the Pulls.
#[test]
fn a_repeated_opening_message_never_rewrites_what_an_entity_holds() {
    let kind = EntityTxKind::AdmitCrossJurisdictionBookOrder;
    let register = EntityTxKind::RegisterCrossJurisdictionSwap;
    let opening = canonical_route(&route("resting", true), kind).unwrap();
    let mut other_pull = opening.clone();
    let mut pull = field(&other_pull, "targetPull").unwrap().clone();
    set(
        &mut pull,
        "pullId",
        string(&format!("0x{}", "ee".repeat(32))),
    )
    .unwrap();
    set(&mut other_pull, "targetPull", pull).unwrap();

    let mut state = EntityStateSlice::empty(route_book_owner(&opening), 1_000);
    apply_admit(&mut state, &tx(kind, opening.clone())).expect("the first admission");
    let held = state.clone();
    assert!(matches!(
        apply_admit(&mut state, &tx(kind, other_pull.clone())),
        Err(EntityKernelError::RejectedEntityTx { .. })
    ));
    assert_eq!(state, held);
    let repeated = apply_admit(&mut state, &tx(kind, opening.clone())).expect("a repeat");
    assert_eq!(state, held);
    assert!(repeated.orderbook_deltas.is_empty());
    assert!(matches!(
        apply_register(&mut state, &Default::default(), &tx(register, other_pull)),
        Err(EntityKernelError::RejectedEntityTx { .. })
    ));
    let repeated = apply_register(&mut state, &Default::default(), &tx(register, opening))
        .expect("a repeated registration");
    assert_eq!(state, held);
    assert!(repeated.proposal_work.is_empty());
}

/// The book confirms a removal from its own order, never from the route the message brings.
#[test]
fn only_an_opening_message_brings_the_route_of_an_unknown_order() {
    let remove = EntityTxKind::RemoveCrossJurisdictionBookOrder;
    let opening = canonical_route(&route("resting", true), remove).unwrap();
    let mut state = EntityStateSlice::empty(route_book_owner(&opening), 1_000);
    let removal = projected(
        remove,
        obj(vec![
            ("orderId", string("order-1")),
            (
                "sourceEntityId",
                string(nested_text(&opening, "source", "entityId").unwrap()),
            ),
            ("route", opening.clone()),
        ]),
    )
    .unwrap();
    semantic_route(&state, &removal).expect_err("the book has no such order");

    let mut stored = opening.clone();
    set(
        &mut stored,
        "routeHash",
        string(&format!("0x{}", "ab".repeat(32))),
    )
    .unwrap();
    collection(&mut state.cross_jurisdiction_swaps)
        .insert("order-1".into(), stored)
        .unwrap();
    semantic_route(&state, &removal).expect_err("another order has this id");
    let registration = tx(EntityTxKind::RegisterCrossJurisdictionSwap, opening.clone());
    let route = semantic_route(&state, &registration).expect("its handler compares the hashes");
    assert_eq!(route, &opening);
}

/// The confirmed removal ends the order, so its late admission books nothing.
#[test]
fn an_order_removed_before_its_admission_arrives_is_never_booked() {
    let remove = EntityTxKind::RemoveCrossJurisdictionBookOrder;
    let opening = canonical_route(&route("resting", true), remove).unwrap();
    let mut state = EntityStateSlice::empty(route_book_owner(&opening), 1_000);
    collection(&mut state.cross_jurisdiction_swaps)
        .insert("order-1".into(), opening.clone())
        .unwrap();
    let source = string(nested_text(&opening, "source", "entityId").unwrap());
    let removal = projected(
        remove,
        obj(vec![
            ("orderId", string("order-1")),
            ("sourceEntityId", source),
            ("route", opening.clone()),
        ]),
    )
    .unwrap();
    apply_remove_book_order(&mut state, &removal).expect("the book knows the order");

    let admit = EntityTxKind::AdmitCrossJurisdictionBookOrder;
    let late = apply_admit(&mut state, &tx(admit, opening)).expect("a repeated admission");
    assert!(late.orderbook_deltas.is_empty());
    let admissions = state.cross_jurisdiction_book_admissions.as_ref().unwrap();
    let statuses: Vec<_> = admissions
        .keyed_values()
        .map(|(_, row)| text(row, "status"))
        .collect();
    assert_eq!(statuses, [Some("closed")]);
}

/// A notice without its step or totals never reaches the reducer.
#[test]
fn a_fill_notice_needs_its_step_and_both_totals() {
    let kind = EntityTxKind::CrossJurisdictionFillNotice;
    let fields = [
        ("orderId", string("order-1")),
        ("fillSeq", number(1, kind, "SEQ").unwrap()),
        (
            "cumulativeExecutionSourceAmount",
            CanonicalValue::BigInt(1.into()),
        ),
        (
            "cumulativeExecutionTargetAmount",
            CanonicalValue::BigInt(1.into()),
        ),
    ];
    let notice = |skipped: Option<usize>| {
        let kept = fields.iter().enumerate();
        let kept = kept.filter(|(index, _)| Some(*index) != skipped);
        projected(kind, obj(kept.map(|(_, field)| field.clone()).collect())).unwrap()
    };
    crate::require_entity_tx_schema(&notice(None)).expect("a whole notice");
    for (skipped, (name, _)) in fields.iter().enumerate() {
        crate::require_entity_tx_schema(&notice(Some(skipped))).expect_err(name);
    }
}
