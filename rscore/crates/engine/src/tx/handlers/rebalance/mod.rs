pub(crate) mod policy;

use num_bigint::BigInt;

use crate::state::{RebalanceRefundState, RebalanceRequestFeeState};
use crate::tx::apply_types::{AccountConsensusEffect, MutationDecision};
use crate::tx::offdelta::validate_transfer;
use crate::{
    AccountOutput, AccountRejection, AccountReplica, RebalanceRefundReason, Side, TokenId,
    TransitionError, ValidationRejection,
};

pub use policy::*;

fn reject(message: impl Into<String>) -> MutationDecision {
    MutationDecision::rejected(AccountRejection::Validation(
        ValidationRejection::AccountTx {
            message: message.into(),
        },
    ))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_request_collateral(
    replica: &mut AccountReplica,
    proposer: Side,
    token_id: TokenId,
    amount: &BigInt,
    fee_token_id: Option<TokenId>,
    fee_amount: &BigInt,
    policy_version: u64,
    timestamp: u64,
    current_height: u64,
) -> Result<MutationDecision, TransitionError> {
    if amount <= &BigInt::from(0) {
        return Ok(reject("request_collateral: amount must be > 0"));
    }
    if fee_amount < &BigInt::from(0) {
        return Ok(reject("request_collateral: feeAmount must be >= 0"));
    }
    if policy_version < 1 {
        return Ok(reject(format!(
            "request_collateral: invalid policyVersion {policy_version}"
        )));
    }
    if replica.state().delta(token_id).is_none() {
        return Ok(reject(format!(
            "request_collateral: no delta for token {token_id}"
        )));
    }
    // The hub's tariff is priced in the requested token. Another fee token would
    // pay that number in raw units of a cheaper or differently scaled asset.
    if let Some(fee_token) = fee_token_id
        && fee_token != token_id
    {
        return Ok(reject(format!(
            "request_collateral: feeTokenId {fee_token} must match tariff token {token_id}"
        )));
    }
    let hub_side = if proposer == Side::Left {
        Side::Right
    } else {
        Side::Left
    };
    let Some(policy) = replica
        .state()
        .rebalance_policy(token_id)
        .and_then(|policy| policy.side(hub_side))
    else {
        return Ok(reject(format!(
            "request_collateral: hub has no committed fee policy for token {token_id}"
        )));
    };
    let policy = policy.effective(timestamp);
    if policy_version != policy.policy_version() {
        return Ok(reject(format!(
            "request_collateral: policyVersion {policy_version} does not match hub policy v{}",
            policy.policy_version()
        )));
    }
    let required_fee = policy.base_fee()
        + policy.gas_fee()
        + amount * policy.liquidity_fee_bps() / BigInt::from(10_000);
    if fee_amount < &required_fee {
        return Ok(reject(format!(
            "request_collateral: feeAmount {fee_amount} below hub policy fee {required_fee}"
        )));
    }
    if let Some(existing) = replica.state().requested_rebalance(token_id)
        && existing > &BigInt::from(0)
    {
        return Ok(MutationDecision::applied(vec![format!(
            "ℹ️ request_collateral skipped: pending request is immutable token={token_id} amount={existing}"
        )]));
    }
    let effective_request = (amount - fee_amount).max(BigInt::from(0));
    if effective_request <= BigInt::from(0) {
        return Ok(MutationDecision::applied(vec![format!(
            "ℹ️ Collateral request skipped: prepaid fee consumes the full request (fee={fee_amount}, token={token_id})"
        )]));
    }
    if fee_amount > &BigInt::from(0) {
        let Some(fee_delta) = replica.state().delta(token_id) else {
            return Ok(reject(format!(
                "request_collateral: no delta for fee token {token_id}"
            )));
        };
        let available = fee_delta.perspective(proposer).out_capacity;
        if fee_amount > &available {
            return Ok(reject(format!(
                "request_collateral: insufficient fee capacity in token {token_id} ({available} < {fee_amount})"
            )));
        }
        let mut next_delta = fee_delta.clone();
        if let Err(rejection) = validate_transfer(replica, &next_delta, proposer, fee_amount, None)
        {
            return Ok(MutationDecision::rejected(AccountRejection::Validation(
                rejection,
            )));
        }
        next_delta.apply_transfer(proposer, fee_amount)?;
        replica.state_mut().put_delta(next_delta)?;
    }
    replica
        .state_mut()
        .put_requested_rebalance(token_id, effective_request.clone())?;
    replica.state_mut().put_requested_rebalance_fee_state(
        token_id,
        RebalanceRequestFeeState {
            request_id: format!(
                "rebalance:{}:{token_id}:{}",
                if proposer == Side::Left {
                    "left"
                } else {
                    "right"
                },
                current_height + 1
            ),
            fee_token_id: token_id,
            fee_paid_upfront: fee_amount.clone(),
            requested_amount: effective_request.clone(),
            policy_version,
            requested_at: timestamp,
            requested_by_left: proposer == Side::Left,
            refund: None,
        },
    )?;
    let prepaid = if fee_amount > &BigInt::from(0) {
        format!(", prepaidFee={fee_amount}")
    } else {
        String::new()
    };
    Ok(MutationDecision::with_outputs(
        vec![format!(
            "🔄 Collateral requested: {effective_request} token {token_id}{prepaid} (hub will deposit R→C)"
        )],
        vec![AccountOutput::RequestCollateralCommitted {
            entity_id: replica.owner().to_string(),
            account_id: replica.counterparty().to_string(),
            token_id,
            requested_amount: effective_request,
            prepaid_fee: fee_amount.clone(),
            requested_at: timestamp,
        }],
    ))
}

pub(crate) fn apply_rebalance_refund(
    replica: &mut AccountReplica,
    proposer: Side,
    request_id: &str,
    request_token_id: TokenId,
    amount: &BigInt,
    reason: RebalanceRefundReason,
) -> Result<MutationDecision, TransitionError> {
    if request_id.is_empty() || amount <= &BigInt::from(0) {
        return Ok(reject(
            "rebalance_refund: requestId and positive amount required",
        ));
    }
    let Some(fee_state) = replica
        .state()
        .requested_rebalance_fee_state(request_token_id)
        .cloned()
    else {
        return Ok(reject(format!(
            "rebalance_refund: pending request not found ({request_id})"
        )));
    };
    let requested = replica
        .state()
        .requested_rebalance(request_token_id)
        .cloned()
        .unwrap_or_default();
    if requested <= BigInt::from(0) || fee_state.request_id != request_id {
        return Ok(reject(format!(
            "rebalance_refund: pending request not found ({request_id})"
        )));
    }
    if (proposer == Side::Left) == fee_state.requested_by_left {
        return Ok(reject("rebalance_refund: requester cannot refund itself"));
    }
    if fee_state
        .refund
        .as_ref()
        .is_some_and(|refund| refund.reason != reason)
    {
        return Ok(reject(
            "rebalance_refund: reason conflicts with partial refund",
        ));
    }
    if fee_state.fee_paid_upfront <= BigInt::from(0) {
        return Ok(reject(format!(
            "rebalance_refund: no prepaid fee to refund ({request_id})"
        )));
    }
    let refunded = fee_state
        .refund
        .as_ref()
        .map_or_else(BigInt::default, |value| value.refunded_amount.clone());
    let outstanding = &fee_state.fee_paid_upfront - &refunded;
    if outstanding <= BigInt::from(0) {
        return Err(crate::StateError::TransitionFailed(format!(
            "REBALANCE_REFUND_STATE_CORRUPT:{request_id}"
        ))
        .into());
    }
    if amount > &outstanding {
        return Ok(reject(format!(
            "rebalance_refund: amount {amount} exceeds outstanding {outstanding}"
        )));
    }
    let Some(delta) = replica.state().delta(fee_state.fee_token_id) else {
        return Ok(reject(format!(
            "rebalance_refund: fee token {} missing",
            fee_state.fee_token_id
        )));
    };
    let available = delta.perspective(proposer).out_capacity;
    if amount > &available {
        return Ok(reject(format!(
            "rebalance_refund: insufficient capacity ({available} < {amount})"
        )));
    }
    let mut next_delta = delta.clone();
    if let Err(rejection) = validate_transfer(replica, &next_delta, proposer, amount, None) {
        return Ok(MutationDecision::rejected(AccountRejection::Validation(
            rejection,
        )));
    }
    next_delta.apply_transfer(proposer, amount)?;
    replica.state_mut().put_delta(next_delta)?;
    let next_refunded = refunded + amount;
    let total = fee_state.fee_paid_upfront.clone();
    let event = format!("Rebalance refund {request_id}: {next_refunded}/{total}");
    if next_refunded == total {
        replica
            .state_mut()
            .remove_requested_rebalance(request_token_id)?;
        // A marker left behind would suppress every later request for this token.
        return Ok(MutationDecision::with_outputs_and_effects(
            vec![event],
            Vec::new(),
            vec![AccountConsensusEffect::ReleaseRebalanceSubmission(
                request_token_id,
            )],
        ));
    }
    replica.state_mut().put_requested_rebalance_fee_state(
        request_token_id,
        RebalanceRequestFeeState {
            refund: Some(RebalanceRefundState {
                reason,
                refunded_amount: next_refunded,
            }),
            ..fee_state
        },
    )?;
    Ok(MutationDecision::applied(vec![event]))
}
