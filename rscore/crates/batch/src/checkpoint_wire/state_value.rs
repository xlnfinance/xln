use xln_rscore_abi::AbiValue;
use xln_rscore_engine::{
    BilateralRebalanceFeePolicy, HtlcLock, LendingIntentKind, PendingJClaim,
    RebalanceFeePolicySnapshot, RebalanceRefundReason, RebalanceRequestFeeState, Side, SwapOffer,
};

use super::{encode_bigint, encode_canonical_value, integer, tuple};

pub(super) fn encode_pending_j_claim(value: &PendingJClaim) -> AbiValue {
    tuple(vec![
        integer(u8::from(value.claimed_by_left)),
        AbiValue::Bytes(value.j_block_hash.to_vec()),
        AbiValue::Bytes(value.events_hash.to_vec()),
    ])
}

pub(super) fn encode_lock(value: &HtlcLock) -> AbiValue {
    tuple(vec![
        AbiValue::Text(value.lock_id().to_owned()),
        AbiValue::Bytes(value.hashlock().bytes().to_vec()),
        encode_bigint(value.timelock()),
        integer(value.reveal_before_height()),
        encode_bigint(value.amount()),
        integer(value.token_id().get()),
        integer(match value.sender() {
            Side::Left => 0,
            Side::Right => 1,
        }),
        integer(value.created_height()),
        integer(value.created_timestamp()),
        value
            .envelope_hash()
            .map_or(AbiValue::Nil, |hash| AbiValue::Bytes(hash.to_vec())),
    ])
}

pub(super) fn encode_swap_offer(value: &SwapOffer) -> AbiValue {
    tuple(vec![
        AbiValue::Text(value.offer_id().to_owned()),
        integer(value.give_token_id()),
        integer(value.give_token_decimals()),
        encode_bigint(value.give_amount()),
        integer(value.want_token_id()),
        integer(value.want_token_decimals()),
        encode_bigint(value.want_amount()),
        encode_bigint(value.max_fee()),
        encode_bigint(value.min_net_receive()),
        encode_bigint(value.price_ticks()),
        value.time_in_force().map_or(AbiValue::Nil, integer),
        integer(if value.maker_is_left() { 0 } else { 1 }),
        integer(value.created_height()),
        encode_bigint(value.quantized_give()),
        encode_bigint(value.quantized_want()),
        value
            .cross_jurisdiction()
            .map_or(AbiValue::Nil, encode_canonical_value),
    ])
}

pub(super) fn encode_policy(value: &BilateralRebalanceFeePolicy) -> AbiValue {
    tuple(vec![
        value
            .side(Side::Left)
            .map_or(AbiValue::Nil, encode_policy_snapshot),
        value
            .side(Side::Right)
            .map_or(AbiValue::Nil, encode_policy_snapshot),
    ])
}

fn encode_policy_snapshot(value: &RebalanceFeePolicySnapshot) -> AbiValue {
    tuple(vec![
        integer(value.policy_version()),
        encode_bigint(value.base_fee()),
        encode_bigint(value.liquidity_fee_bps()),
        encode_bigint(value.gas_fee()),
        integer(value.updated_at()),
        integer(value.notice_period_seconds()),
        integer(value.effective_at()),
        value.previous().map_or(AbiValue::Nil, |old| {
            tuple(vec![
                integer(old.policy_version()),
                encode_bigint(old.base_fee()),
                encode_bigint(old.liquidity_fee_bps()),
                encode_bigint(old.gas_fee()),
                integer(old.updated_at()),
                integer(old.notice_period_seconds()),
            ])
        }),
    ])
}

pub(super) fn encode_lending_kind(value: &LendingIntentKind) -> AbiValue {
    integer(match value {
        LendingIntentKind::Fund => 0,
        LendingIntentKind::Borrow => 1,
        LendingIntentKind::Repay => 2,
        LendingIntentKind::Disburse => 7,
        LendingIntentKind::CloseRequest => 5,
        LendingIntentKind::ClosePayout => 6,
        LendingIntentKind::CreditRequest => 8,
        LendingIntentKind::CloseEarly => 9,
        LendingIntentKind::CloseMature => 10,
        LendingIntentKind::DisputeClose => 11,
    })
}

pub(super) fn encode_requested_rebalance_fee_state(value: &RebalanceRequestFeeState) -> AbiValue {
    let refund = value.refund.as_ref().map_or(AbiValue::Nil, |refund| {
        tuple(vec![
            integer(match refund.reason {
                RebalanceRefundReason::PolicyMismatch => 0,
                RebalanceRefundReason::Timeout => 1,
                RebalanceRefundReason::FeeTooLow => 2,
                RebalanceRefundReason::Manual => 3,
            }),
            encode_bigint(&refund.refunded_amount),
        ])
    });
    tuple(vec![
        AbiValue::Text(value.request_id.clone()),
        integer(value.fee_token_id.get()),
        encode_bigint(&value.fee_paid_upfront),
        encode_bigint(&value.requested_amount),
        integer(value.policy_version),
        integer(value.requested_at),
        AbiValue::Bool(value.requested_by_left),
        refund,
    ])
}

#[cfg(test)]
mod intent_tag_tests {
    use super::*;

    #[test]
    fn current_checkpoint_intents_have_distinct_authorized_tags() {
        assert_eq!(
            encode_lending_kind(&LendingIntentKind::Disburse),
            AbiValue::Integer(7)
        );
        assert_eq!(
            encode_lending_kind(&LendingIntentKind::CreditRequest),
            AbiValue::Integer(8)
        );
    }
}
