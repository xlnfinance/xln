//! Parity target: `applyPendingFrameTransactions`
//! (core/account/consensus/incoming/ack-commit.ts).

use super::*;

fn submitted(party: &Party) -> Vec<(u32, u64)> {
    let envelope = party.account.replica().envelope();
    envelope.rebalance_shadow_submitted_rows()
}

/// The Hub hands a deposit to its J-batch while its own frame waits for an ack.
/// Losing that marker would send the same deposit twice.
#[test]
fn the_ack_keeps_a_deposit_marker_set_while_the_frame_was_pending() {
    let (mut hub, mut user) = parties_with_collateral(1_000);
    let token = TokenId::new(1).expect("token");
    let proposed = propose_payment(&mut hub, &user, 25);
    hub.account
        .set_rebalance_submitted_at(token, Some(900))
        .expect("marker");
    hub.account
        .set_rebalance_shadow_policy(token, auto_rebalance_shadow_policy())
        .expect("policy");
    let private = hub.account.replica().envelope().clone();
    commit_proposal(&mut hub, &mut user, &proposed);
    assert_eq!(hub.account.current_height(), 1);
    assert_eq!(submitted(&hub), [(1, 900)]);
    assert_eq!(hub.account.replica().envelope(), &private);
}

/// The same marker must go once the request is gone, whoever proposed the
/// refund, or every later request for this token stays unserved.
#[test]
fn a_full_refund_releases_the_deposit_marker() {
    let (mut hub, mut user) = parties_with_collateral(1_000);
    let token = TokenId::new(1).expect("token");
    let start = CLOCK.entity_timestamp;
    let policy = vec![hub_rebalance_fee_policy()];
    commit_txs_bilaterally(&mut hub, &mut user, policy, start - 2, true, false);
    let request = AccountTx::RequestCollateral {
        token_id: token,
        amount: 500.into(),
        fee_token_id: Some(token),
        fee_amount: 2.into(),
        policy_version: 1,
    };
    commit_txs_bilaterally(&mut user, &mut hub, vec![request], start - 1, false, true);
    let requested = hub.account.replica().state();
    let request_id = requested
        .requested_rebalance_fee_state(token)
        .expect("request")
        .request_id
        .clone();
    for (amount, left) in [(1, vec![(1, 900)]), (1, Vec::new())] {
        let refund = AccountTx::RebalanceRefund {
            request_id: request_id.clone(),
            request_token_id: token,
            amount: amount.into(),
            reason: xln_rscore_engine::RebalanceRefundReason::Manual,
        };
        hub.account
            .set_rebalance_submitted_at(token, Some(900))
            .expect("marker");
        commit_txs_bilaterally(&mut hub, &mut user, vec![refund], start, true, false);
        assert_eq!(submitted(&hub), left);
    }
}
