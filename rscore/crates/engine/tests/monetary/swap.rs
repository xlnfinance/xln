use crate::common::{entity, replica, token};
use num_bigint::BigInt;
use std::sync::Arc;
use xln_rscore_engine::{
    AccountExecutionContext, AccountReplica, AccountTx, AccountVerdict, Delta,
    SequentialAccountEngine, Side, SwapMarketPolicy, SwapToken,
};

fn market() -> AccountExecutionContext {
    AccountExecutionContext::with_market(
        1_000,
        1_000,
        10,
        1,
        10,
        Arc::new(SwapMarketPolicy::new(
            vec![
                SwapToken {
                    token_id: 1,
                    decimals: 6,
                    liquid: false,
                },
                SwapToken {
                    token_id: 2,
                    decimals: 6,
                    liquid: true,
                },
            ],
            vec![],
        )),
    )
}

fn resting_swap() -> AccountReplica {
    resting_swap_with_time_in_force(None)
}

fn resting_swap_with_time_in_force(time_in_force: Option<u8>) -> AccountReplica {
    let max_signed = (BigInt::from(1) << 511_usize) - 1_u8;
    let credit = (BigInt::from(1) << 256_usize) - 1_u8;
    let rows = vec![
        Delta::new(
            token(1),
            2.into(),
            2.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
        )
        .expect("give row"),
        Delta::new(
            token(2),
            0.into(),
            -&max_signed + 1_u8,
            max_signed - 1_u8,
            credit.clone(),
            credit,
            0.into(),
            0.into(),
            0.into(),
            0.into(),
        )
        .expect("want row"),
    ];
    let base = replica(entity(0x11), entity(0x11), entity(0x22), rows);
    SequentialAccountEngine::apply_with_context(
        &base,
        Side::Left,
        &AccountTx::SwapOffer {
            offer_id: "net-fee".into(),
            give_token_id: 1,
            give_token_decimals: 6,
            give_amount: 2.into(),
            want_token_id: 2,
            want_token_decimals: 6,
            want_amount: 2.into(),
            max_fee: 1.into(),
            min_net_receive: 1.into(),
            time_in_force,
            price_ticks: None,
            cross_jurisdiction: None,
        },
        &market(),
    )
    .expect("resting offer")
    .committed()
    .expect("offer candidate")
}

/// A fill of `offer` for exactly the remainder that rests in `base`.
fn resolve(base: &AccountReplica, give: u64, want: u64, fee: u64, cancel: bool) -> AccountTx {
    let offer = base.state().swap_offer("net-fee").expect("resting offer");
    AccountTx::SwapResolve {
        offer_id: "net-fee".into(),
        give_token_id: offer.give_token_id(),
        want_token_id: offer.want_token_id(),
        expected_resting_give_amount: offer.give_amount().clone(),
        give_amount: give.into(),
        want_amount: want.into(),
        fee_amount: fee.into(),
        cancel_remainder: cancel,
        comment: None,
    }
}

fn applied(base: &AccountReplica, tx: &AccountTx) -> AccountReplica {
    let result = SequentialAccountEngine::apply_with_context(base, Side::Right, tx, &market())
        .expect("resolve disposition");
    assert_eq!(result.verdict(), &AccountVerdict::Applied);
    result.candidate().expect("resolved candidate").clone()
}

fn refusal(base: &AccountReplica, tx: &AccountTx) -> String {
    let before = base.state().deltas_root();
    let result = SequentialAccountEngine::apply_with_context(base, Side::Right, tx, &market())
        .expect("resolve disposition");
    let AccountVerdict::Rejected(reason) = result.verdict() else {
        panic!("accepted {tx:?}");
    };
    assert!(result.candidate().is_none());
    assert!(result.outputs().is_empty());
    assert_eq!(base.state().deltas_root(), before);
    reason.message()
}

#[test]
fn swap_resolve_is_a_two_sided_fill_or_a_cancellation_that_moves_nothing() {
    let base = resting_swap();
    let cancelled = applied(&base, &resolve(&base, 0, 0, 0, true));
    assert_eq!(cancelled.state().swap_offer_count(), 0);
    for id in [token(1), token(2)] {
        let row = cancelled.state().delta(id).expect("cancelled row");
        let initial = base.state().delta(id).expect("resting row");
        assert_eq!(row.offdelta(), initial.offdelta());
        assert_eq!(row.hold(Side::Left), &BigInt::from(0));
    }
    for (give, want, fee, cancel, expected) in [
        (0, 0, 0, false, "SWAP_RESOLVE_EMPTY_FILL_KEEPS_OFFER"),
        (0, 0, 1, true, "SWAP_RESOLVE_FEE_WITHOUT_FILL"),
        (1, 0, 0, true, "SWAP_RESOLVE_FILL_AMOUNTS_NOT_POSITIVE"),
        (0, 1, 0, true, "SWAP_RESOLVE_FILL_AMOUNTS_NOT_POSITIVE"),
        (3, 3, 0, false, "SWAP_RESOLVE_FILL_EXCEEDS_OFFER"),
        (2, 1, 0, false, "SWAP_RESOLVE_MAKER_LIMIT_PRICE"),
    ] {
        assert_eq!(
            refusal(&base, &resolve(&base, give, want, fee, cancel)),
            expected
        );
    }
}

/// Two fills computed for one 100-unit remainder: once the first commits, the
/// second must not land on what is left.
#[test]
fn a_delayed_fill_never_lands_on_a_later_remainder() {
    let base = exact_offer(1, 2, 100, 100, 0);
    let delayed = resolve(&base, 40, 40, 0, true);
    let next = applied(&base, &resolve(&base, 20, 20, 0, false));
    assert_eq!(
        next.state().swap_offer("net-fee").unwrap().give_amount(),
        &BigInt::from(80)
    );
    assert_eq!(
        refusal(&next, &delayed),
        "SWAP_RESOLVE_RESTING_TERMS_MISMATCH"
    );
}

#[test]
fn swap_resolve_checks_final_net_want_amount_after_the_authorized_fee() {
    let base = resting_swap();
    let result = SequentialAccountEngine::apply_with_context(
        &base,
        Side::Right,
        &resolve(&base, 2, 2, 1, false),
        &market(),
    )
    .expect("net signed representation");
    assert_eq!(result.verdict(), &AccountVerdict::Applied);
    let candidate = result.candidate().expect("resolved candidate");
    assert_eq!(
        candidate
            .state()
            .delta(token(2))
            .expect("want row")
            .offdelta(),
        &((BigInt::from(1) << 511_usize) - 1_u8)
    );
    assert_eq!(
        candidate
            .state()
            .delta(token(1))
            .expect("give row")
            .offdelta(),
        &BigInt::from(-2)
    );
    assert_eq!(candidate.state().swap_offer_count(), 0);
    assert_eq!(result.events()[0], "💱 Swap filled: 2 token1 for 2 token2");
    assert_eq!(result.events()[1], "💸 Swap taker fee: 1 token2");
}

#[test]
fn swap_resolve_rejects_unrepresentable_net_want_without_partial_give_or_hold_mutation() {
    let base = resting_swap();
    let before = base.state().deltas_root();
    let result = SequentialAccountEngine::apply_with_context(
        &base,
        Side::Right,
        &resolve(&base, 2, 2, 0, false),
        &market(),
    )
    .expect("typed overflow rejection");
    let AccountVerdict::Rejected(reason) = result.verdict() else {
        panic!("unsafe net amount accepted");
    };
    assert_eq!(
        reason.message(),
        format!("Offdelta outside int512: {}", BigInt::from(1) << 511_usize)
    );
    assert!(result.candidate().is_none());
    assert!(result.outputs().is_empty());
    assert_eq!(base.state().deltas_root(), before);
    assert_eq!(
        base.state()
            .delta(token(1))
            .expect("give row")
            .hold(Side::Left),
        &BigInt::from(2)
    );
    assert_eq!(base.state().swap_offer_count(), 1);
}

#[test]
fn swap_resolve_preserves_the_makers_immediate_execution_terms() {
    for (tif, cancel, accepted) in [
        (0, false, true),
        (1, false, false),
        (1, true, true),
        (2, true, false),
    ] {
        let base = resting_swap_with_time_in_force(Some(tif));
        let tx = resolve(&base, 1, 1, 0, cancel);
        let before = base.state().deltas_root();
        let result =
            SequentialAccountEngine::apply_with_context(&base, Side::Right, &tx, &market())
                .expect("typed time-in-force disposition");
        assert_eq!(
            result.verdict() == &AccountVerdict::Applied,
            accepted,
            "tif={tif} cancel={cancel} verdict={:?}",
            result.verdict()
        );
        if !accepted {
            assert!(result.candidate().is_none());
            assert!(result.outputs().is_empty());
            assert_eq!(base.state().deltas_root(), before);
        }
    }
}

#[test]
fn swap_resolve_rejects_mismatched_resting_token_ids_before_mutation() {
    let base = resting_swap();
    for mismatch_give in [true, false] {
        let mut tx = resolve(&base, 2, 2, 1, false);
        if let AccountTx::SwapResolve {
            give_token_id,
            want_token_id,
            ..
        } = &mut tx
        {
            if mismatch_give {
                *give_token_id = 2;
            } else {
                *want_token_id = 1;
            }
        }
        let result =
            SequentialAccountEngine::apply_with_context(&base, Side::Right, &tx, &market())
                .expect("typed resting terms disposition");
        let AccountVerdict::Rejected(reason) = result.verdict() else {
            panic!("token mismatch accepted");
        };
        assert_eq!(reason.message(), "SWAP_RESOLVE_RESTING_TERMS_MISMATCH");
        assert!(result.candidate().is_none());
        assert!(result.outputs().is_empty());
    }
}

fn exact_offer(give: u32, want: u32, amount: u64, receive: u64, tif: u8) -> AccountReplica {
    let rows = [1, 2].map(|id| {
        Delta::new(
            token(id),
            0.into(),
            0.into(),
            0.into(),
            1_000_000.into(),
            1_000_000.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
        )
        .unwrap()
    });
    let base = replica(entity(0x11), entity(0x11), entity(0x22), rows.to_vec());
    SequentialAccountEngine::apply_with_context(
        &base,
        Side::Left,
        &AccountTx::SwapOffer {
            offer_id: "net-fee".into(),
            give_token_id: give,
            give_token_decimals: 6,
            give_amount: amount.into(),
            want_token_id: want,
            want_token_decimals: 6,
            want_amount: receive.into(),
            max_fee: 0.into(),
            min_net_receive: receive.into(),
            time_in_force: Some(tif),
            price_ticks: None,
            cross_jurisdiction: None,
        },
        &market(),
    )
    .unwrap()
    .committed()
    .unwrap()
}

/// 99,999 of 100,000 lots is 65,535 of 65,535 as a rounded ratio, but one lot
/// is still for sale.
#[test]
fn a_fill_one_lot_short_leaves_that_lot_resting() {
    let base = exact_offer(1, 2, 100_000, 100_000, 0);
    let next = applied(&base, &resolve(&base, 99_999, 99_999, 0, false));
    assert_eq!(next.state().swap_offer_count(), 1);
    assert_eq!(
        next.state().delta(token(1)).unwrap().hold(Side::Left),
        &BigInt::from(1)
    );
    let fok = exact_offer(1, 2, 100_000, 100_000, 2);
    assert_eq!(
        refusal(&fok, &resolve(&fok, 99_999, 99_999, 0, true)),
        "SWAP_RESOLVE_FOK_PARTIAL_FILL"
    );
}

#[test]
fn fok_bid_at_2500_accepts_full_base_at_2400() {
    let base = exact_offer(2, 1, 2500, 1, 2);
    let next = applied(&base, &resolve(&base, 2400, 1, 0, true));
    assert_eq!(next.state().swap_offer_count(), 0);
}
