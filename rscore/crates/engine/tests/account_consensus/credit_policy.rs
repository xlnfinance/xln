use super::*;
use xln_rscore_engine::credit_policy::{CreditPolicy, CreditorContext};
use xln_rscore_protocol::catalog_token_anchor;

pub(super) fn creditor(limit: u64) -> std::sync::Arc<CreditorContext> {
    std::sync::Arc::new(CreditorContext {
        policy: CreditPolicy {
            usd_limit_minor: Some(limit.into()),
            token_hard_limits: [(1, BigInt::from(500_000))].into(),
            max_rebalance_fee_bps: 50,
        },
        anchors: [1, 2]
            .into_iter()
            .filter_map(catalog_token_anchor)
            .collect(),
    })
}

fn send(party: &mut Party, txs: Vec<AccountTx>) -> IncomingFrame {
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
        ProposalOutcome::Proposed(sent) => incoming_of(&sent.frame, sent.state_hash, sent.hanko),
        other => panic!("expected a proposal, received {other:?}"),
    }
}

fn receive(party: &mut Party, from: &Party, signed: &IncomingFrame) -> IncomingOutcome {
    apply_incoming_frame(
        &mut party.account,
        &party.identity,
        from.identity.entity_id(),
        CLOCK,
        signed.clone(),
        &market(),
    )
    .unwrap()
}

fn pay(from: &Party, to: &Party, token: TokenId, amount: i64) -> AccountTx {
    let mut tx = payment(&from.entity_id, &to.entity_id, amount);
    let AccountTx::DirectPayment { token_id, .. } = &mut tx else {
        unreachable!()
    };
    *token_id = token;
    tx
}

fn sign_credit(creditor: &mut Party, debtor: &mut Party, token_id: TokenId, amount: i64) {
    let amount = amount.into();
    let credit = AccountTx::SetCreditLimit { token_id, amount };
    let now = CLOCK.entity_timestamp;
    commit_txs_bilaterally(creditor, debtor, vec![credit], now, true, false);
}

#[test]
fn refuses_over_cap_without_dispute_or_ack_and_accepts_exact_boundary() {
    for left_pays in [true, false] {
        // The collateral is the money of the right side, so only its first 1,000 are no debt.
        let (mut left, mut right) = parties_with_collateral(1_000);
        let (sender, receiver, covered) = if left_pays {
            (&mut left, &mut right, 0)
        } else {
            (&mut right, &mut left, 1_000)
        };
        let tx = payment(&sender.entity_id, &receiver.entity_id, covered + 101);
        let signed = send(sender, vec![tx]);
        receiver.account.set_creditor_context(Some(creditor(100)));
        let result = receive(receiver, sender, &signed);
        assert!(
            matches!(&result, IncomingOutcome::Rejected { reason }
            if reason == "ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=101:limit=100"),
            "{result:?}"
        );
        assert_eq!(receiver.account.current_height(), 0);
        receiver.account.set_creditor_context(Some(creditor(101)));
        let result = receive(receiver, sender, &signed);
        assert!(
            matches!(result, IncomingOutcome::Committed { height: 1, .. }),
            "{result:?}"
        );
    }
}

#[test]
fn a_weth_debt_inside_the_dollar_limit_needs_no_order_book() {
    let (mut user, mut hub) = parties_with_collateral(0);
    let (weth, one_weth) = (TokenId::new(2).unwrap(), 1_000_000_000_000_000_000);
    sign_credit(&mut hub, &mut user, weth, one_weth);
    hub.account
        .set_creditor_context(Some(creditor(50_000_000_000)));
    let debt = pay(&user, &hub, weth, one_weth);
    let signed = send(&mut user, vec![debt]);
    let result = receive(&mut hub, &user, &signed);
    assert!(
        matches!(result, IncomingOutcome::Committed { height: 2, .. }),
        "{result:?}"
    );
}

/// The policy cannot price token 4, so its signed units are the only bound,
/// also while the debt in token 1 is exactly the dollar limit.
#[test]
fn a_token_without_a_rate_is_bounded_by_its_signed_units() {
    let (mut user, mut hub) = parties_with_collateral(0);
    let unpriced = TokenId::new(4).unwrap();
    sign_credit(&mut hub, &mut user, unpriced, 1_000);
    let at_limit = payment(&user.entity_id, &hub.entity_id, 100);
    let now = CLOCK.entity_timestamp;
    commit_txs_bilaterally(&mut user, &mut hub, vec![at_limit], now, false, true);
    hub.account.set_creditor_context(Some(creditor(100)));

    let exact = pay(&user, &hub, unpriced, 1_000);
    let signed = send(&mut user, vec![exact]);
    let over = xln_rscore_engine::AccountFrame {
        txs: vec![pay(&user, &hub, unpriced, 1_001)],
        ..signed.frame.clone()
    };
    let result = receive(&mut hub, &user, &signed_by_left(&user, over));
    assert!(
        matches!(&result, IncomingOutcome::DisputeRequired { reason, .. }
            if reason.contains("Insufficient capacity")
                && reason.ends_with("need 1001, available 1000")),
        "{result:?}"
    );
    let result = receive(&mut hub, &user, &signed);
    assert!(
        matches!(result, IncomingOutcome::Committed { height: 3, .. }),
        "{result:?}"
    );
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
