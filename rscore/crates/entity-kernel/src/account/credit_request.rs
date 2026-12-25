//! Hub answer to a committed counterparty `credit_request`. Mirrors
//! `applyCommittedCreditRequestFollowup` in
//! `core/entity/tx/handlers/account/credit-request.ts`.
//!
//! Authority: only a hub answers, and only a request the counterparty
//! proposed (`committed_via_new_frame`); a hub's own request to a peer hub is
//! answered by that peer. The answer raises the hub's line to
//! `max(projected line, min(requested, cap))`, so it never lowers a larger
//! existing grant. Without an automatic cap the request waits in the bank's
//! state for a person. Replays never reach here: the Account intent ledger
//! rejects a second `credit:<requestId>` before commit.

use num_bigint::BigInt;
use xln_rscore_engine::{AccountTx, TokenId};

use crate::local_financial::LocalAccountFinancialView;
use crate::types::TargetedAccountTx;
use crate::{
    CommittedAccountTransition, EntityKernelError, EntityStateSlice, EntityTokenUsdAnchors,
    OrderedAccountCommit,
};

/// TS `getCreditRequestCap`: fail-closed `$0` default disables automatic grants.
/// `None` for a token without a committed reference row: no automatic grant.
pub(crate) fn credit_request_cap(
    usd_anchors: &EntityTokenUsdAnchors,
    token_id: TokenId,
) -> Result<Option<BigInt>, EntityKernelError> {
    let Some(anchor) = usd_anchors.get(u32::from(token_id.get())) else {
        return Ok(None);
    };
    xln_rscore_protocol::whole_usd_to_anchored_amount(
        anchor,
        &BigInt::from(xln_rscore_protocol::CREDIT_REQUEST_CAP_USD),
    )
    .map(Some)
    .map_err(|error| EntityKernelError::output(format!("CREDIT_REQUEST_CAP:{error}")))
}

pub(crate) fn apply_committed_credit_request_followup(
    state: &mut EntityStateSlice,
    commit: &OrderedAccountCommit,
    transition: &CommittedAccountTransition,
    account_view: Option<&LocalAccountFinancialView>,
    usd_anchors: &EntityTokenUsdAnchors,
    account_txs: &mut Vec<TargetedAccountTx>,
) -> Result<bool, EntityKernelError> {
    let AccountTx::CreditRequest {
        request_id,
        token_id,
        amount,
        ..
    } = &transition.tx
    else {
        return Ok(false);
    };
    if !transition.outputs.is_empty() {
        return Err(EntityKernelError::output("CREDIT_REQUEST_TX_OUTPUTS"));
    }
    if !state.profile.is_hub || !commit.committed_via_new_frame {
        return Ok(true);
    }
    let cap = credit_request_cap(usd_anchors, *token_id)?.unwrap_or_default();
    if cap <= BigInt::from(0) {
        let created_at = state.timestamp;
        crate::lendbook::requests::put_credit_request(
            state.lending.get_or_insert_with(Default::default),
            &crate::lendbook::requests::Asked {
                request_id,
                borrower: &commit.account_id,
                token_id: token_id.get().into(),
                term_id: "credit",
                amount,
                created_at,
            },
        );
        return Ok(true);
    }
    let target = std::cmp::min(amount.clone(), cap);
    let view = account_view
        .ok_or_else(|| EntityKernelError::output("CREDIT_REQUEST_ACCOUNT_VIEW_MISSING"))?;
    let current = projected_credit(view, &commit.account_id, *token_id, account_txs);
    if current >= target {
        return Ok(true);
    }
    account_txs.push((
        commit.account_id.clone(),
        AccountTx::SetCreditLimit {
            token_id: *token_id,
            amount: target,
        },
    ));
    Ok(true)
}

pub(crate) fn projected_credit(
    view: &LocalAccountFinancialView,
    account_id: &str,
    token_id: TokenId,
    queued: &[TargetedAccountTx],
) -> BigInt {
    projected_credit_from(
        view.owner_peer_credit_limit
            .get(&token_id)
            .cloned()
            .unwrap_or_else(|| BigInt::from(0)),
        account_id,
        token_id,
        queued,
    )
}

/// The single credit-grant projection: the committed grant plus every write
/// this frame already decided. Repay, close and the overdue settlement share
/// it so no second grant formula can drift.
fn projected_credit_from(
    committed: BigInt,
    account_id: &str,
    token_id: TokenId,
    queued: &[TargetedAccountTx],
) -> BigInt {
    let mut value = committed;
    for (_, tx) in queued.iter().filter(|(target, _)| target == account_id) {
        match tx {
            AccountTx::SetCreditLimit {
                token_id: tx_token,
                amount,
            } if tx_token == &token_id => value = amount.clone(),
            _ => {}
        }
    }
    value
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use xln_rscore_engine::{AccountDomain, DepositoryAddress};

    use super::*;

    const HUB: &str = "0x1010101010101010101010101010101010101010101010101010101010101010";
    const USER: &str = "0x3030303030303030303030303030303030303030303030303030303030303030";
    const WHOLE: u64 = 1_000_000;

    fn usdc() -> TokenId {
        TokenId::new(1).expect("token")
    }

    fn request(amount: u64) -> AccountTx {
        AccountTx::CreditRequest {
            request_id: "credit-1111111111111111".into(),
            requester_entity_id: USER.into(),
            token_id: usdc(),
            amount: BigInt::from(amount),
        }
    }

    fn commit(via_new_frame: bool, tx: AccountTx) -> OrderedAccountCommit {
        OrderedAccountCommit {
            account_id: USER.to_string(),
            domain: AccountDomain::new(
                31_337,
                DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("depository"),
            )
            .expect("domain"),
            committed_via_new_frame: via_new_frame,
            frame_state_hash: format!("0x{}", "55".repeat(32)),
            frame_height: 2,
            frame_timestamp: 2_000,
            inbound_position: 0,
            transitions: vec![CommittedAccountTransition {
                tx,
                outputs: Vec::new(),
            }],
        }
    }

    fn view(hub_grant: u64) -> LocalAccountFinancialView {
        LocalAccountFinancialView {
            stage1_settled_outbound_lock_ids: Default::default(),
            dispute_config: xln_rscore_engine::AccountDisputeConfig::new(10, 10).unwrap(),
            lending: Default::default(),
            active: true,
            owner_side: xln_rscore_engine::Side::Left,
            owner_out_capacity: BTreeMap::new(),
            owner_peer_credit_limit: BTreeMap::from([(usdc(), BigInt::from(hub_grant))]),
            signed_peer_credit_limit: BTreeMap::new(),
            public_pinned: false,
            settlement_workspace: None,
            settlement_transition_pending: false,
            settlement_sent: false,
            settlement_auto_approvable: None,
            queued_debits: Default::default(),
            settlement_execution: Err("SETTLEMENT_WORKSPACE_MISSING".into()),
            auto_rebalance: Vec::new(),
            rebalance_active_quote: None,
            submitted_rebalance_tokens: Vec::new(),
            htlc_locks: BTreeMap::new(),
            pending_htlc_lock_ids: Default::default(),
            pulls: BTreeMap::new(),
            pending_cross_pull_close_ids: Default::default(),
            queued_order_ids: Default::default(),
            outstanding_txs: 0,
            staged: Vec::new(),
            pull_preflights: Vec::new(),
            delta_token_ids: Vec::new(),
            dispute: None,
        }
    }

    fn catalog_anchors() -> EntityTokenUsdAnchors {
        EntityTokenUsdAnchors::from_anchors(
            (1..=5).filter_map(xln_rscore_protocol::catalog_token_anchor),
        )
    }

    fn answer(
        is_hub: bool,
        via_new_frame: bool,
        amount: u64,
        hub_grant: u64,
    ) -> Vec<TargetedAccountTx> {
        let mut state = EntityStateSlice::empty(HUB, 1_000);
        state.profile.is_hub = is_hub;
        state.known_accounts.insert(USER.to_string());
        let commit = commit(via_new_frame, request(amount));
        let waits = is_hub && via_new_frame;
        let mut queued = Vec::new();
        assert!(
            apply_committed_credit_request_followup(
                &mut state,
                &commit,
                &commit.transitions[0],
                Some(&view(hub_grant)),
                &catalog_anchors(),
                &mut queued,
            )
            .expect("credit request followup")
        );
        // The request waits for a person exactly when nothing answers it here.
        let requests = state.lending.and_then(|book| book.requests);
        assert_eq!(requests.map_or(0, |rows| rows.len()), usize::from(waits));
        queued
    }

    fn grant(amount: u64) -> Vec<TargetedAccountTx> {
        vec![(
            USER.to_string(),
            AccountTx::SetCreditLimit {
                token_id: usdc(),
                amount: BigInt::from(amount),
            },
        )]
    }

    /// Matches core/__tests__/payments/invariants/credit-request.test.ts fail-closed $0 cap.
    #[test]
    fn hub_fails_closed_when_cap_is_zero() {
        assert_eq!(
            credit_request_cap(&catalog_anchors(), usdc()).expect("cap"),
            Some(BigInt::from(0))
        );
        assert!(answer(true, true, 25 * WHOLE, 0).is_empty());
        assert!(answer(true, true, 5_000 * WHOLE, 0).is_empty());
    }

    #[test]
    fn projected_credit_tracks_queued_grant() {
        assert_eq!(
            projected_credit_from(BigInt::from(0), USER, usdc(), &grant(25 * WHOLE)),
            BigInt::from(25 * WHOLE)
        );
    }

    #[test]
    fn hub_never_lowers_an_existing_larger_line() {
        assert!(answer(true, true, 25 * WHOLE, 2_000 * WHOLE).is_empty());
        assert!(answer(true, true, 25 * WHOLE, 25 * WHOLE).is_empty());
    }

    #[test]
    fn non_hub_and_own_request_are_ignored() {
        assert!(answer(false, true, 25 * WHOLE, 0).is_empty());
        assert!(answer(true, false, 25 * WHOLE, 0).is_empty());
    }

    #[test]
    fn weth_cap_is_zero_when_auto_credit_disabled() {
        assert_eq!(
            credit_request_cap(&catalog_anchors(), TokenId::new(2).expect("token")).expect("cap"),
            Some(BigInt::from(0))
        );
    }

    #[test]
    fn unknown_token_has_no_cap() {
        assert_eq!(
            credit_request_cap(&catalog_anchors(), TokenId::new(999).expect("token")).expect("cap"),
            None
        );
    }

    #[test]
    fn unanchored_catalog_slot_has_no_cap() {
        assert_eq!(
            credit_request_cap(&EntityTokenUsdAnchors::empty(), usdc()).expect("cap"),
            None
        );
    }
}
