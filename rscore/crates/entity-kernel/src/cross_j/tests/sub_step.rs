use super::*;
use crate::swapbook::{
    apply_cross_jurisdiction_fill_deltas, install_orderbook_outputs, prepare_orderbook_outputs,
    validate_orderbook_outputs,
};

fn match_routes(
    owner: &mut EntityStateSlice,
    routes: Vec<CanonicalValue>,
) -> Vec<CrossJurisdictionBookFill> {
    let mut deltas = Vec::new();
    for route in routes {
        deltas.extend(
            apply_admit(
                owner,
                &tx(EntityTxKind::AdmitCrossJurisdictionBookOrder, route),
            )
            .expect("admit authenticated route")
            .orderbook_deltas,
        );
    }
    match_deltas(owner, &deltas).1
}

fn match_deltas(
    owner: &mut EntityStateSlice,
    deltas: &[crate::swapbook::SameJOutputDelta],
) -> (Vec<(String, AccountTx)>, Vec<CrossJurisdictionBookFill>) {
    let context = crate::DeterministicContext::hlt_default();
    let entity_id = owner.entity_id.clone();
    let book = owner.orderbook.as_mut().unwrap();
    let mut prepared = prepare_orderbook_outputs(
        book,
        deltas,
        &context,
        &entity_id,
        None,
        None,
        &Default::default(),
        &Default::default(),
        0,
    )
    .expect("prepare production matcher");
    let results = prepared
        .take_jobs()
        .into_iter()
        .map(|job| job.apply(&context))
        .collect();
    let validated = validate_orderbook_outputs(prepared, results).expect("validate matches");
    let effects = install_orderbook_outputs(book, validated);
    (effects.account_txs, effects.cross_jurisdiction_fills)
}

fn reciprocal(ask: &CanonicalValue, id: &str, divisor: u64) -> CanonicalValue {
    let mut bid = ask.clone();
    let mut source = field(ask, "target").unwrap().clone();
    let mut target = field(ask, "source").unwrap().clone();
    for (leg, entity, counterparty) in [
        (
            &mut source,
            "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
            "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
        ),
        (
            &mut target,
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
        ),
    ] {
        let amount = bigint(leg, "amount").unwrap() / BigInt::from(divisor);
        set(leg, "entityId", string(entity)).unwrap();
        set(leg, "counterpartyEntityId", string(counterparty)).unwrap();
        set(leg, "amount", CanonicalValue::BigInt(amount)).unwrap();
    }
    for (name, value) in [
        ("orderId", string(id)),
        (
            "makerEntityId",
            string("0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4"),
        ),
        ("source", source),
        ("target", target),
        ("sourceSignerId", string("target-user-signer")),
        ("sourceHubSignerId", string("target-hub-signer")),
        ("targetHubSignerId", string("source-hub-signer")),
        ("targetSignerId", string("source-user-signer")),
    ] {
        set(&mut bid, name, value).unwrap();
    }
    bid
}

fn commit_fills(owner: &mut EntityStateSlice, effects: Vec<CrossJurisdictionBookFill>) {
    for fill in effects {
        let committed =
            commit_cross_jurisdiction_book_fill(owner, fill, None).expect("commit progress");
        apply_cross_jurisdiction_fill_deltas(
            owner.orderbook.as_mut().unwrap(),
            &committed.orderbook_deltas,
        )
        .expect("project committed progress");
    }
}

fn partial_route() -> (CanonicalValue, CanonicalValue) {
    let mut ask = route("partially_filled", true);
    let mut source = field(&ask, "source").unwrap().clone();
    let mut target = field(&ask, "target").unwrap().clone();
    set(
        &mut source,
        "tokenId",
        number(1, EntityTxKind::AdmitCrossJurisdictionBookOrder, "TOKEN").unwrap(),
    )
    .unwrap();
    set(
        &mut source,
        "amount",
        CanonicalValue::BigInt(300_000_u64.into()),
    )
    .unwrap();
    set(
        &mut target,
        "tokenId",
        number(1, EntityTxKind::AdmitCrossJurisdictionBookOrder, "TOKEN").unwrap(),
    )
    .unwrap();
    set(
        &mut target,
        "amount",
        CanonicalValue::BigInt(600_000_u64.into()),
    )
    .unwrap();
    set(&mut ask, "source", source.clone()).unwrap();
    set(&mut ask, "target", target.clone()).unwrap();
    let mut remaining = ask.clone();
    set(
        &mut source,
        "amount",
        CanonicalValue::BigInt(200_000_u64.into()),
    )
    .unwrap();
    set(
        &mut target,
        "amount",
        CanonicalValue::BigInt(400_000_u64.into()),
    )
    .unwrap();
    set(&mut remaining, "source", source).unwrap();
    set(&mut remaining, "target", target).unwrap();
    set(&mut remaining, "status", string("resting")).unwrap();
    for (name, value) in [
        ("fillNumerator", CanonicalValue::BigInt(21_845_u64.into())),
        ("fillDenominator", CanonicalValue::BigInt(65_535_u64.into())),
        (
            "cumulativeFillRatio",
            number(
                21_845,
                EntityTxKind::AdmitCrossJurisdictionBookOrder,
                "RATIO",
            )
            .unwrap(),
        ),
        (
            "fillSeq",
            number(1, EntityTxKind::AdmitCrossJurisdictionBookOrder, "SEQ").unwrap(),
        ),
    ] {
        set(&mut ask, name, value).unwrap();
    }
    (ask, remaining)
}

// TS cross-j-sub-step-parity.test.ts: 100 executed, but ratio 1 already
// claims floor(100_000_000 / 65_535) = 1_525 on each leg.
fn equal_leg_partial_route() -> CanonicalValue {
    let (mut ask, _) = partial_route();
    for leg in ["source", "target"] {
        let mut value = field(&ask, leg).unwrap().clone();
        let total = CanonicalValue::BigInt(100_000_000.into());
        set(&mut value, "amount", total).unwrap();
        set(&mut ask, leg, value).unwrap();
    }
    for (key, amount) in [
        ("fillNumerator", 1),
        ("executionSourceAmount", 100),
        ("executionTargetAmount", 100),
    ] {
        set(&mut ask, key, CanonicalValue::BigInt(amount.into())).unwrap();
    }
    let kind = EntityTxKind::CrossJurisdictionFillNotice;
    let ratio = number(1, kind, "RATIO").unwrap();
    set(&mut ask, "cumulativeFillRatio", ratio).unwrap();
    ask
}

fn equal_leg_fill(
    ask: CanonicalValue,
    amount: i64,
) -> Result<CrossJurisdictionBookFill, EntityKernelError> {
    let market = cross_jurisdiction_market(&ask)?;
    let execution = BigInt::from(amount);
    build_cross_jurisdiction_book_fill("order-1", ask, &market, &execution, &execution, false)
}

#[test]
fn cross_j_sub_step_uses_exact_execution_instead_of_rounded_claims() {
    let fill = equal_leg_fill(equal_leg_partial_route(), 500)
        .expect("a sub-step execution still advances the sequence");
    assert_eq!(unsigned(&fill.data, "cumulativeFillRatio"), Some(1));
    assert_eq!(unsigned(&fill.data, "fillSeq"), Some(2));
    for key in [
        "cumulativeExecutionSourceAmount",
        "cumulativeExecutionTargetAmount",
    ] {
        assert_eq!(bigint(&fill.data, key), Some(600.into()));
    }
}

#[test]
fn cross_j_sub_step_commits_to_book_and_source_before_the_next_match() {
    let ask = equal_leg_partial_route();
    let mut full = ask.clone();
    for key in [
        "fillSeq",
        "fillNumerator",
        "fillDenominator",
        "cumulativeFillRatio",
        "executionSourceAmount",
        "executionTargetAmount",
    ] {
        remove(&mut full, key).unwrap();
    }
    set(&mut full, "status", string("resting")).unwrap();
    let mut owner = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        2_000,
    );
    owner.orderbook = Some(crate::OrderbookState::empty(10_000));
    assert!(match_routes(&mut owner, vec![ask]).is_empty());
    let kind = EntityTxKind::CrossJurisdictionFillNotice;
    for (id, divisor, seq, ratio, total) in
        [("tiny", 200_000, 2, 1, 600), ("next", 40_000, 3, 3, 3_100)]
    {
        let fills = match_routes(&mut owner, vec![reciprocal(&full, id, divisor)]);
        assert_eq!(fills.len(), 2);
        let notice = fills[0].data.clone();
        assert_eq!(text(&notice, "orderId"), Some("order-1"));
        commit_fills(&mut owner, fills);
        let source = owner.cross_jurisdiction_swaps.as_ref().unwrap();
        let admission = owner.cross_jurisdiction_book_admissions.as_ref().unwrap();
        let row = admission
            .get("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2:order-1")
            .unwrap();
        for route in [source.get("order-1").unwrap(), field(row, "route").unwrap()] {
            assert_eq!(unsigned(route, "fillSeq"), Some(seq));
            assert_eq!(unsigned(route, "cumulativeFillRatio"), Some(ratio));
            assert_eq!(bigint(route, "executionSourceAmount"), Some(total.into()));
            assert_eq!(bigint(route, "executionTargetAmount"), Some(total.into()));
        }
        assert!(
            owner
                .orderbook
                .as_ref()
                .unwrap()
                .resolving_offers
                .is_empty()
        );
        let before = owner.clone();
        let retry = committed::apply_source_hub_fill_progress(&mut owner, None, &notice, kind);
        assert!(retry.unwrap().is_none());
        assert_eq!(owner, before);
    }
}

#[test]
fn cross_j_sub_step_preserves_fraction_and_requires_both_executions() {
    let mut ask = equal_leg_partial_route();
    let denominator = CanonicalValue::BigInt(100_000.into());
    set(&mut ask, "fillDenominator", denominator.clone()).unwrap();
    let fill = equal_leg_fill(ask.clone(), 500).unwrap();
    let kind = EntityTxKind::CrossJurisdictionFillNotice;
    for key in [
        "cumulativeExecutionSourceAmount",
        "cumulativeExecutionTargetAmount",
    ] {
        let mut invalid = fill.data.clone();
        set(&mut invalid, key, CanonicalValue::BigInt(100.into())).unwrap();
        let mut prior = ask.clone();
        let result = committed::with_fill_progress(&mut prior, &invalid, 2, 1, 2_000, kind, "FILL");
        assert!(result.is_err());
        assert_eq!(prior, ask);
    }
    committed::with_fill_progress(&mut ask, &fill.data, 2, 1, 2_000, kind, "FILL").unwrap();
    assert_eq!(field(&ask, "fillDenominator"), Some(&denominator));
    assert_eq!(bigint(&ask, "sourceClaimed"), Some(1_000.into()));
    assert!(equal_leg_fill(ask, 100_000_000).is_err());
}

#[test]
fn cross_j_sub_step_maker_remains_matchable_after_second_fill() {
    let (ask, remaining) = partial_route();
    let tiny = reciprocal(&remaining, "tiny", 100_000);
    let next = reciprocal(&remaining, "next", 1);
    let mut owner = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        2_000,
    );
    owner.orderbook = Some(crate::OrderbookState::empty(10_000));
    assert!(match_routes(&mut owner, vec![ask]).is_empty());
    let tiny_effects = match_routes(&mut owner, vec![tiny]);
    assert_eq!(
        tiny_effects.len(),
        2,
        "the exact maker price advances both ladder routes"
    );
    commit_fills(&mut owner, tiny_effects);
    let key = (
        "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".to_string(),
        "order-1".to_string(),
    );
    assert!(
        !owner
            .orderbook
            .as_ref()
            .unwrap()
            .resolving_offers
            .contains(&key),
        "committed progress must release the maker for the next match"
    );
    let next_effects = match_routes(&mut owner, vec![next]);
    assert_eq!(
        next_effects.len(),
        2,
        "both matched routes record exact progress"
    );
    let maker_fill = next_effects
        .iter()
        .find(|fill| text(&fill.data, "orderId") == Some("order-1"))
        .expect("maker progress");
    // TS computeCrossJurisdictionFillPlan: 200_004 + 399_990 projects
    // to the full ladder step. Only an explicit taker cancel may mark it.
    assert_eq!(
        bigint(&maker_fill.data, "cumulativeExecutionTargetAmount"),
        Some(599_994.into())
    );
    assert_eq!(
        unsigned(&maker_fill.data, "cumulativeFillRatio"),
        Some(65_535)
    );
    assert_eq!(
        field(&maker_fill.data, "cancelRemainder"),
        Some(&CanonicalValue::Bool(false))
    );
    commit_fills(&mut owner, next_effects);
    let book = owner.orderbook.as_ref().unwrap();
    assert!(!book.offers.contains_key(&key));
    assert!(book.resolving_offers.is_empty());
    assert!(book.books.values().any(|book| !book.orders.is_empty()));
}

#[test]
fn cross_j_sub_step_unmatchable_dust_preserves_ratio_and_cancels() {
    // Same 3/5 route and 1/2 execution as the first TS sub-step fixture.
    let (mut ask, _) = partial_route();
    for (name, total) in [("source", 3), ("target", 5)] {
        let mut leg = field(&ask, name).unwrap().clone();
        set(&mut leg, "amount", CanonicalValue::BigInt(total.into())).unwrap();
        set(&mut ask, name, leg).unwrap();
    }
    let market = cross_jurisdiction_market(&ask).unwrap();
    let fill =
        build_cross_jurisdiction_book_fill("order-1", ask, &market, &1.into(), &2.into(), false)
            .unwrap();
    assert_eq!(unsigned(&fill.data, "cumulativeFillRatio"), Some(21_845));
    assert_eq!(unsigned(&fill.data, "fillSeq"), Some(2));
    assert_eq!(
        bigint(&fill.data, "cumulativeExecutionSourceAmount"),
        Some(2.into())
    );
    assert_eq!(
        bigint(&fill.data, "cumulativeExecutionTargetAmount"),
        Some(3.into())
    );
    assert!(canonical_bool(&fill.data, "cancelRemainder"));
}

#[test]
fn a_remainder_below_one_lot_leaves_through_its_pull_and_never_by_a_resolve() {
    let (mut ask, _) = partial_route();
    for (name, total) in [("source", 3), ("target", 5)] {
        let mut leg = field(&ask, name).unwrap().clone();
        set(&mut leg, "amount", CanonicalValue::BigInt(total.into())).unwrap();
        set(&mut ask, name, leg).unwrap();
    }
    let mut owner = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        2_000,
    );
    owner.orderbook = Some(crate::OrderbookState::empty(10_000));
    let (account_id, offer) = cross_jurisdiction_working_offer(&ask).unwrap();
    let upsert = crate::swapbook::SameJOutputDelta::Upsert {
        account_id,
        offer: Box::new(offer),
    };
    let (account_txs, fills) = match_deltas(&mut owner, &[upsert]);
    assert!(account_txs.is_empty());
    let [cancel] = fills.as_slice() else {
        panic!("the remainder must be cancelled exactly once");
    };
    assert_eq!(text(&cancel.data, "orderId"), Some("order-1"));
    assert!(canonical_bool(&cancel.data, "cancelRemainder"));
}

#[test]
fn cross_j_fills_leave_maker_first_whatever_the_order_ids() {
    let (_, ask) = partial_route();
    let bid = reciprocal(&ask, "maker", 1);
    let mut owner = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        2_000,
    );
    owner.orderbook = Some(crate::OrderbookState::empty(10_000));
    assert!(match_routes(&mut owner, vec![bid]).is_empty());
    let fills = match_routes(&mut owner, vec![ask]);
    let order_ids = fills.iter().map(|fill| text(&fill.data, "orderId"));
    assert_eq!(
        order_ids.collect::<Vec<_>>(),
        [Some("maker"), Some("order-1")]
    );
}

#[test]
fn a_self_trade_after_a_fill_closes_the_cross_taker_remainder() {
    // TS passes `expectedLifecycleReject` as cancelTakerRemainder; the remainder must not rest again.
    let (_, maker) = partial_route();
    let mut double = maker.clone();
    for name in ["source", "target"] {
        let mut leg = field(&double, name).unwrap().clone();
        let amount = bigint(&leg, "amount").unwrap() * BigInt::from(2);
        set(&mut leg, "amount", CanonicalValue::BigInt(amount)).unwrap();
        set(&mut double, name, leg).unwrap();
    }
    // The taker's own ask on the same venue: only its id and owner differ from the maker's.
    let taker_entity = "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4";
    let mut own_ask = maker.clone();
    let mut source = field(&own_ask, "source").unwrap().clone();
    set(&mut source, "entityId", string(taker_entity)).unwrap();
    for (name, value) in [
        ("orderId", string("own-ask")),
        ("makerEntityId", string(taker_entity)),
        ("source", source),
    ] {
        set(&mut own_ask, name, value).unwrap();
    }
    let routes = [maker, own_ask, reciprocal(&double, "taker", 1)];
    let mut owner = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        2_000,
    );
    owner.orderbook = Some(crate::OrderbookState::empty(10_000));
    let deltas = (1..)
        .zip(routes)
        .map(|(created_height, route)| {
            let (account_id, mut offer) = cross_jurisdiction_working_offer(&route).unwrap();
            offer.created_height = created_height;
            crate::swapbook::SameJOutputDelta::Upsert {
                account_id,
                offer: Box::new(offer),
            }
        })
        .collect::<Vec<_>>();
    let (_, fills) = match_deltas(&mut owner, &deltas);
    let outcome = fills.iter().map(|fill| {
        (
            text(&fill.data, "orderId"),
            canonical_bool(&fill.data, "cancelRemainder"),
        )
    });
    assert_eq!(
        outcome.collect::<Vec<_>>(),
        [(Some("order-1"), false), (Some("taker"), true)]
    );
}

#[test]
fn a_cancel_keeps_the_position_of_its_offer_behind_an_earlier_trade() {
    let (_, ask) = partial_route();
    let (mut dust, _) = partial_route();
    for (name, total) in [("source", 3), ("target", 5)] {
        let mut leg = field(&dust, name).unwrap().clone();
        set(&mut leg, "amount", CanonicalValue::BigInt(total.into())).unwrap();
        set(&mut dust, name, leg).unwrap();
    }
    set(&mut dust, "orderId", string("dust")).unwrap();
    let mut owner = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        2_000,
    );
    owner.orderbook = Some(crate::OrderbookState::empty(10_000));
    let routes = [reciprocal(&ask, "maker", 1), ask, dust];
    let deltas = (1..)
        .zip(routes)
        .map(|(created_height, route)| {
            let (account_id, mut offer) = cross_jurisdiction_working_offer(&route).unwrap();
            offer.created_height = created_height;
            crate::swapbook::SameJOutputDelta::Upsert {
                account_id,
                offer: Box::new(offer),
            }
        })
        .collect::<Vec<_>>();
    let (account_txs, fills) = match_deltas(&mut owner, &deltas);
    assert!(account_txs.is_empty());
    let order_ids = fills.iter().map(|fill| text(&fill.data, "orderId"));
    assert_eq!(
        order_ids.collect::<Vec<_>>(),
        [Some("maker"), Some("order-1"), Some("dust")]
    );
}

#[test]
fn cross_j_sub_step_does_not_reuse_stale_remainder_inside_pair_job() {
    let (ask, remaining) = partial_route();
    let mut owner = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        2_000,
    );
    owner.orderbook = Some(crate::OrderbookState::empty(10_000));
    assert!(match_routes(&mut owner, vec![ask]).is_empty());
    let fills = match_routes(
        &mut owner,
        vec![
            reciprocal(&remaining, "tiny-1", 100_000),
            reciprocal(&remaining, "tiny-2", 100_000),
        ],
    );
    assert_eq!(
        fills.len(),
        2,
        "second taker must not reuse the first match's stale remainder"
    );
    assert_eq!(text(&fills[0].data, "orderId"), Some("order-1"));
    assert_eq!(text(&fills[1].data, "orderId"), Some("tiny-1"));
    assert_eq!(
        unsigned(&fills[1].data, "cumulativeFillRatio"),
        Some(65_535)
    );
    commit_fills(&mut owner, fills);
    assert!(
        owner
            .orderbook
            .as_ref()
            .unwrap()
            .resolving_offers
            .is_empty()
    );
}

#[test]
fn cross_j_cancel_defaults_only_absent_execution_totals_to_claims() {
    let (mut ask, _) = partial_route();
    let cancel = |route: &CanonicalValue| {
        let fill = build_cross_jurisdiction_cancel_fill("order-1", route.clone()).unwrap();
        assert_eq!(unsigned(&fill.data, "fillSeq"), Some(1));
        assert_eq!(unsigned(&fill.data, "cumulativeFillRatio"), Some(21_845));
        assert!(canonical_bool(&fill.data, "cancelRemainder"));
        (
            bigint(&fill.data, "cumulativeExecutionSourceAmount").unwrap(),
            bigint(&fill.data, "cumulativeExecutionTargetAmount").unwrap(),
        )
    };
    assert_eq!(cancel(&ask), (100_000.into(), 200_000.into()));
    let source = CanonicalValue::BigInt(0.into());
    set(&mut ask, "executionSourceAmount", source).unwrap();
    assert_eq!(cancel(&ask), (0.into(), 200_000.into()));
    let target = CanonicalValue::BigInt(199_999.into());
    set(&mut ask, "executionTargetAmount", target).unwrap();
    assert_eq!(cancel(&ask), (0.into(), 199_999.into()));
    remove(&mut ask, "executionSourceAmount").unwrap();
    assert_eq!(cancel(&ask), (100_000.into(), 199_999.into()));
}

#[test]
fn cross_j_sub_step_cancel_preserves_prior_claims_and_retires_the_book() {
    let (ask, remaining) = partial_route();
    let mut owner = EntityStateSlice::empty(
        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        2_000,
    );
    owner.orderbook = Some(crate::OrderbookState::empty(10_000));
    assert!(match_routes(&mut owner, vec![ask]).is_empty());
    let fills = match_routes(&mut owner, vec![reciprocal(&remaining, "tiny", 100_000)]);
    commit_fills(&mut owner, fills);
    let current = owner
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap()
        .clone();
    let cancel = build_cross_jurisdiction_cancel_fill("order-1", current).unwrap();
    assert_eq!(unsigned(&cancel.data, "cumulativeFillRatio"), Some(21_846));
    assert_eq!(unsigned(&cancel.data, "fillSeq"), Some(2));
    commit_fills(&mut owner, vec![cancel]);
    let book = owner.orderbook.as_ref().unwrap();
    assert!(book.resolving_offers.is_empty());
    assert!(book.books.values().all(|book| book.orders.is_empty()));
    let terminal = owner
        .cross_jurisdiction_swaps
        .as_ref()
        .unwrap()
        .get("order-1")
        .unwrap();
    assert_eq!(
        committed_fill(terminal, EntityTxKind::CrossJurisdictionFillNotice).unwrap(),
        (21_846, BigInt::from(100_004), BigInt::from(200_009))
    );
}

#[test]
fn cross_j_live_usdt_usdc_partial_fill_keeps_the_committed_remainder() {
    // Live wallet counterexample: take 50 USDC from a 10,200-USDC maker at 9999 ticks.
    let mut maker = route("resting", true);
    let mut source = field(&maker, "source").unwrap().clone();
    let mut target = field(&maker, "target").unwrap().clone();
    let source_j = field(&source, "jurisdiction").unwrap().clone();
    let target_j = field(&target, "jurisdiction").unwrap().clone();
    set(&mut source, "jurisdiction", target_j).unwrap();
    set(&mut target, "jurisdiction", source_j).unwrap();
    set(
        &mut source,
        "tokenId",
        number(3, EntityTxKind::AdmitCrossJurisdictionBookOrder, "TOKEN").unwrap(),
    )
    .unwrap();
    set(
        &mut source,
        "amount",
        CanonicalValue::BigInt(10_198_980_000_u64.into()),
    )
    .unwrap();
    set(
        &mut target,
        "amount",
        CanonicalValue::BigInt(10_200_000_000_u64.into()),
    )
    .unwrap();
    set(&mut maker, "source", source).unwrap();
    set(&mut maker, "target", target).unwrap();
    let taker = reciprocal(&maker, "take-50", 204);
    let second_taker = reciprocal(&maker, "take-another-50", 204);
    let mut owner = EntityStateSlice::empty(
        "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
        2_000,
    );
    owner.orderbook = Some(crate::OrderbookState::empty(10_000));
    assert!(match_routes(&mut owner, vec![maker]).is_empty());
    let fills = match_routes(&mut owner, vec![taker]);
    assert_eq!(fills.len(), 2);
    commit_fills(&mut owner, fills);
    let book = owner.orderbook.as_ref().unwrap();
    assert!(book.resolving_offers.is_empty());
    assert_eq!(
        book.books
            .values()
            .map(|book| book.orders.len())
            .sum::<usize>(),
        1
    );
    // A restored price is authenticated by the committed page root, not the
    // rounded remaining quote/base ratio. The review counterexample must fail.
    let mut tampered = owner.orderbook.as_ref().unwrap().snapshot().unwrap();
    let cached = tampered.books.values_mut().next().unwrap();
    let page = cached
        .bid_pages
        .iter_mut()
        .chain(cached.ask_pages.iter_mut())
        .next()
        .unwrap();
    page.price_ticks = BigInt::from(8_888);
    let error = crate::OrderbookState::restore(tampered).unwrap_err();
    assert!(error.to_string().contains("PAGES_ROOT_MISMATCH"), "{error}");
    let snapshot = owner.orderbook.as_ref().unwrap().snapshot().unwrap();
    owner.orderbook =
        Some(crate::OrderbookState::restore(snapshot).expect("restore partial maker"));
    let second_fills = match_routes(&mut owner, vec![second_taker]);
    assert_eq!(second_fills.len(), 2);
    commit_fills(&mut owner, second_fills);
}

#[test]
fn cross_j_advancing_ratio_cannot_exceed_recorded_execution() {
    let mut route = equal_leg_partial_route();
    let kind = EntityTxKind::CrossJurisdictionFillNotice;
    set(
        &mut route,
        "cumulativeFillRatio",
        number(1, kind, "R").unwrap(),
    )
    .unwrap();
    set(&mut route, "claimedRatio", number(1, kind, "R").unwrap()).unwrap();
    set(
        &mut route,
        "fillNumerator",
        CanonicalValue::BigInt(1.into()),
    )
    .unwrap();
    set(
        &mut route,
        "fillDenominator",
        CanonicalValue::BigInt(65_535.into()),
    )
    .unwrap();
    set(
        &mut route,
        "sourceClaimed",
        CanonicalValue::BigInt(1.into()),
    )
    .unwrap();
    set(
        &mut route,
        "targetClaimed",
        CanonicalValue::BigInt(1.into()),
    )
    .unwrap();
    set(
        &mut route,
        "filledSourceAmount",
        CanonicalValue::BigInt(1.into()),
    )
    .unwrap();
    set(
        &mut route,
        "filledTargetAmount",
        CanonicalValue::BigInt(1.into()),
    )
    .unwrap();
    set(
        &mut route,
        "executionSourceAmount",
        CanonicalValue::BigInt(1.into()),
    )
    .unwrap();
    set(
        &mut route,
        "executionTargetAmount",
        CanonicalValue::BigInt(1.into()),
    )
    .unwrap();
    let mut source = field(&route, "source").unwrap().clone();
    set(&mut source, "amount", CanonicalValue::BigInt(65_535.into())).unwrap();
    set(&mut route, "source", source).unwrap();
    let mut target = field(&route, "target").unwrap().clone();
    set(&mut target, "amount", CanonicalValue::BigInt(65_535.into())).unwrap();
    set(&mut route, "target", target).unwrap();
    let mut forged = CanonicalValue::Object(Vec::new());
    set(
        &mut forged,
        "cumulativeExecutionSourceAmount",
        CanonicalValue::BigInt(2.into()),
    )
    .unwrap();
    set(
        &mut forged,
        "cumulativeExecutionTargetAmount",
        CanonicalValue::BigInt(2.into()),
    )
    .unwrap();
    let before = route.clone();
    let err = committed::with_fill_progress(&mut route, &forged, 2, 65_535, 2_000, kind, "FILL")
        .expect_err("forged full ratio must be rejected");
    assert!(err.to_string().contains("PROGRESS_INVALID"), "{err}");
    assert_eq!(route, before);
}
