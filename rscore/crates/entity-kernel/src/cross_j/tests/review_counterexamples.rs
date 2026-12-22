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

pub(super) fn register(
    state: &mut EntityStateSlice,
    route: CanonicalValue,
    available: i64,
    staged: &[AccountTx],
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let command = tx(EntityTxKind::RegisterCrossJurisdictionSwap, route.clone());
    let views = cross_jurisdiction_account_view_requests(state, std::slice::from_ref(&command))?
        .into_iter()
        .map(|request| {
            let data = request.pull_locks[0].clone();
            let mut view = lock_verdict(&AccountTx::CrossPullLock { data }, &route, available);
            view.staged = staged.to_vec();
            (request.account_id, view)
        })
        .collect();
    apply_register(state, &views, &command)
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
fn a_cancel_beside_a_late_opening_waits_and_one_for_a_same_chain_offer_does_not() {
    let hub = format!("0x{}", "f1".repeat(32));
    let user = format!("0x{}", "f2".repeat(32));
    let mut resting = route("resting", true);
    set(&mut resting, "bookOwnerEntityId", string(&hub)).unwrap();
    let committed = |cross_jurisdiction: Option<CanonicalValue>,
                     tx: AccountTx,
                     output: xln_rscore_engine::AccountOutput| {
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
            quantized_give: 100.into(),
            quantized_want: 200.into(),
            cross_jurisdiction,
        };
        state.orderbook = Some(crate::OrderbookState::empty(10_000));
        let mut view = account_view();
        view.swap_offers.insert("order-1".into(), offer);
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
    let cancel = |cross_jurisdiction| {
        committed(
            cross_jurisdiction,
            AccountTx::SwapCancelRequest {
                offer_id: "order-1".into(),
            },
            xln_rscore_engine::AccountOutput::SwapCancelRequest {
                offer_id: "order-1".into(),
            },
        )
    };
    use crate::swapbook::SameJOutputDelta;
    assert!(cancel(Some(resting.clone())).is_empty());
    assert!(matches!(
        cancel(None).as_slice(),
        [SameJOutputDelta::CancelRequest { offer_id, .. }] if offer_id == "order-1"
    ));
    // The committed resolve then frees the same-chain row beside the waiting order.
    let resolve = AccountTx::SwapResolve {
        offer_id: "order-1".into(),
        fill_ratio: 0,
        fill_numerator: None,
        fill_denominator: None,
        cancel_remainder: true,
        comment: None,
        fee_token_id: None,
        fee_amount: None,
        execution_give_amount: None,
        execution_want_amount: None,
        resting_give_token_id: None,
        resting_want_token_id: None,
        resting_price_ticks: None,
        resting_give_amount: None,
        resting_want_amount: None,
        resting_quantized_give: None,
        resting_quantized_want: None,
    };
    let removed = xln_rscore_engine::AccountOutput::SwapOfferRemove {
        offer_id: "order-1".into(),
        maker_is_left: false,
    };
    assert!(matches!(
        committed(None, resolve, removed).as_slice(),
        [SameJOutputDelta::Remove { offer_id, .. }] if offer_id == "order-1"
    ));
}

#[test]
fn finalized_reveal_after_bilateral_target_close_records_evidence_without_followups() {
    let kind = EntityTxKind::CrossPullClose;
    let mut route = resting_route();
    let proof = hash_ladder_proof("runtime-seed", text(&route, "routeHash").unwrap());
    let binary = reveal_binary(&proof, 65535);
    let party =
        |route: &CanonicalValue, name| nested_text(route, "target", name).unwrap().to_string();
    let hub = party(&route, "entityId");
    let mut state = EntityStateSlice::empty(party(&route, "counterpartyEntityId"), 1_000);
    let amount = |leg| {
        field(field(&route, leg).unwrap(), "amount")
            .unwrap()
            .clone()
    };
    for (key, value) in [
        ("cumulativeFillRatio", number(65535, kind, "RATIO").unwrap()),
        ("fillNumerator", CanonicalValue::BigInt(65535.into())),
        ("fillDenominator", CanonicalValue::BigInt(65535.into())),
        ("filledSourceAmount", amount("source")),
        ("filledTargetAmount", amount("target")),
    ] {
        set(&mut route, key, value).unwrap();
    }
    let target_pull = field(&route, "targetPull").unwrap().clone();
    let close = obj(vec![
        ("pullId", field(&target_pull, "pullId").unwrap().clone()),
        ("binary", string(&binary)),
        ("proof", build_close_proof(&route, &binary, kind).unwrap()),
    ]);
    stored(&mut state, route);
    // The target Account cannot see a misstated source amount, so the user's Entity refuses the frame.
    for field_name in ["cumulativeSourceAmount", "cumulativeTargetAmount"] {
        let mut misstated = close.clone();
        let mut wrong = field(&close, "proof").unwrap().clone();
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
    let closed = apply_committed_account_tx_followup(
        &mut state,
        &hub,
        1000,
        &AccountTx::CrossPullClose { data: close },
    )
    .unwrap()
    .unwrap();
    assert!(closed.outputs.is_empty());
    let settled = |state: &EntityStateSlice| {
        let routes = state.cross_jurisdiction_swaps.as_ref().unwrap();
        routes.get("order-1").unwrap().clone()
    };
    let mut expected = settled(&state);
    assert_eq!(text(&expected, "status"), Some("settled"));
    let witness = reveal_witness(&binary, 65535, kind).unwrap();
    let registration = pull_registration(&target_pull, witness, kind).unwrap();
    let (ladder_hash, deadline) = registration.slot();
    let event = HashLadderRevealRegisteredEvent {
        metadata: Default::default(),
        ladder_hash,
        deadline,
        fill_ratio: 65535,
        full_secret: registration.witness.full_secret,
        reveals: registration.witness.reveals,
    };
    let stack = nested_text(&expected, "target", "jurisdiction")
        .unwrap()
        .to_string();
    apply_hash_ladder_reveal_registered(&mut state, &event, &stack).unwrap();
    let ratio = number(65535, kind, "RATIO").unwrap();
    set(&mut expected, "targetRegistryFillRatio", ratio).unwrap();
    assert_eq!(settled(&state), expected);
    let again = apply_hash_ladder_reveal_registered(&mut state, &event, &stack).unwrap();
    assert!(again.is_empty());
    assert_eq!(settled(&state), expected);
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
        ("fillNumerator", CanonicalValue::BigInt(100.into())),
        ("fillDenominator", CanonicalValue::BigInt(65535.into())),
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
            "cumulativeFillRatio",
            field(&next, "cumulativeFillRatio").unwrap().clone(),
        ),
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
        None,
        &data,
        EntityTxKind::CrossJurisdictionFillNotice,
    )
    .unwrap_err();
    assert!(matches!(error, EntityKernelError::RejectedEntityTx { .. }));
}

#[test]
fn review_13_runtime_seed_whitespace_is_canonical() {
    let plain = hash_ladder_proof("runtime-seed", "0x1234");
    let spaced = hash_ladder_proof(" runtime-seed\n", "0x1234");
    assert_eq!(plain.full_hash, spaced.full_hash);
    assert_eq!(plain.partial_root, spaced.partial_root);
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
