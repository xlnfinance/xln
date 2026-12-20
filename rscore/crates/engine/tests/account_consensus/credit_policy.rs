use super::*;
use xln_rscore_engine::credit_policy::{CreditMarket, CreditPolicy, CreditorContext};
use xln_rscore_protocol::TokenUsdAnchor;

fn creditor(limit: u32) -> std::sync::Arc<CreditorContext> {
    std::sync::Arc::new(CreditorContext {
        policy: CreditPolicy {
            usd_limit_minor: Some(limit.into()),
            token_hard_limits: [(1, BigInt::from(500_000))].into(),
            max_quote_age_ms: 300_000,
            max_rebalance_fee_bps: 50,
        },
        timestamp: CLOCK.entity_timestamp,
        market: std::sync::Arc::new(CreditMarket {
            anchors: vec![TokenUsdAnchor {
                token_id: 1,
                decimals: 6,
                usd_micros: 1_000_000,
            }],
            ..Default::default()
        }),
    })
}

fn send(party: &mut Party, txs: Vec<AccountTx>) -> Box<ProposedFrame> {
    party.account.admit_txs(txs, "credit-policy").unwrap();
    match propose_account_frame(
        &mut party.account,
        &party.identity,
        CLOCK.entity_timestamp,
        7,
        &market(),
    )
    .unwrap()
    {
        ProposalOutcome::Proposed(frame) => frame,
        other => panic!("expected a proposal, received {other:?}"),
    }
}

#[test]
fn refuses_over_cap_without_dispute_or_ack_and_accepts_exact_boundary() {
    for left_pays in [true, false] {
        let (mut left, mut right) = parties_with_collateral(0);
        let (sender, receiver) = if left_pays {
            (&mut left, &mut right)
        } else {
            (&mut right, &mut left)
        };
        let tx = payment(&sender.entity_id, &receiver.entity_id, 101);
        let signed = send(sender, vec![tx]);
        let receive = |party: &mut Party| {
            apply_incoming_frame(
                &mut party.account,
                &party.identity,
                sender.identity.entity_id(),
                CLOCK,
                incoming_of(&signed.frame, signed.state_hash, signed.hanko.clone()),
                &market(),
            )
            .unwrap()
        };
        receiver.account.set_creditor_context(Some(creditor(100)));
        let result = receive(receiver);
        assert!(
            matches!(&result, IncomingOutcome::Rejected { reason }
            if reason == "ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=101:limit=100"),
            "{result:?}"
        );
        assert_eq!(receiver.account.current_height(), 0);
        receiver.account.set_creditor_context(Some(creditor(101)));
        let result = receive(receiver);
        assert!(
            matches!(result, IncomingOutcome::Committed { height: 1, .. }),
            "{result:?}"
        );
    }
}

#[test]
fn defers_only_the_hard_cap_increase_and_keeps_the_following_spend() {
    let (mut left, right) = parties_with_collateral(0);
    left.account.set_creditor_context(Some(creditor(0)));
    let spend = payment(&left.entity_id, &right.entity_id, 17);
    let over = credit_limit(500_001);
    let signed = send(&mut left, vec![over.clone(), spend.clone()]);
    assert_eq!(signed.frame.txs, vec![spend]);
    assert_eq!(left.account.mempool(), &[over]);
}

#[test]
fn opt_in_rechecks_existing_exposure_without_another_payment() {
    let (mut user, mut hub) = parties_with_collateral(0);
    user.account
        .set_rebalance_shadow_policy(TokenId::new(1).unwrap(), auto_rebalance_shadow_policy())
        .unwrap();
    let mut disabled = creditor(500_000);
    std::sync::Arc::make_mut(&mut disabled)
        .policy
        .max_rebalance_fee_bps = 0;
    user.account.set_creditor_context(Some(disabled));
    let now = 1_700_000_000_000;
    commit_txs_bilaterally(
        &mut hub,
        &mut user,
        vec![hub_rebalance_fee_policy()],
        now,
        true,
        false,
    );
    let transfer = payment(&hub.entity_id, &user.entity_id, 500);
    commit_txs_bilaterally(&mut hub, &mut user, vec![transfer], now + 1, true, false);
    assert!(user.account.mempool().is_empty());
    let candidates = user
        .account
        .auto_rebalance_candidates(now + 2, &[1, 1])
        .unwrap();
    assert_eq!(candidates.len(), 1);
    assert!(candidates[0].request(20, None).unwrap().is_none());
    let request = candidates[0].request(21, None).unwrap().unwrap();
    user.account.admit_txs(vec![request], "opt-in").unwrap();
    assert_auto_rebalance_request(&user.account);
    assert!(
        user.account
            .auto_rebalance_candidates(now + 2, &[])
            .unwrap()
            .is_empty()
    );
}

#[test]
fn first_rebalance_policy_prices_prior_exposure_without_another_payment() {
    let (mut user, mut hub) = parties_with_collateral(0);
    let now = CLOCK.entity_timestamp;
    commit_txs_bilaterally(
        &mut hub,
        &mut user,
        vec![hub_rebalance_fee_policy()],
        now - 2,
        true,
        false,
    );
    let transfer = payment(&hub.entity_id, &user.entity_id, 500);
    commit_txs_bilaterally(&mut hub, &mut user, vec![transfer], now - 1, true, false);
    assert!(
        user.account
            .auto_rebalance_candidates(now, &[])
            .unwrap()
            .is_empty()
    );
    let choices = user
        .account
        .auto_rebalance_candidates(now, &[1, 1])
        .unwrap();
    assert_eq!(choices.len(), 1);
    assert!(choices[0].request(50, None).unwrap().is_none());
    assert!(
        choices[0]
            .request(50, Some(&auto_rebalance_shadow_policy()))
            .unwrap()
            .is_some()
    );
}
