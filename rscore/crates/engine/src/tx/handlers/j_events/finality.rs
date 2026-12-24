use num_bigint::BigInt;

use crate::tx::apply_types::AccountConsensusEffect;
use crate::{
    AccountOutput, AccountReplica, AccountSettledEvent, JurisdictionEvent, StateError, TokenId,
};

pub(crate) struct FinalizedAccountEvents {
    pub output: AccountOutput,
    pub consensus_effects: Vec<AccountConsensusEffect>,
    pub unadmitted: usize,
}

/// The token of a signed settlement that this claim would leave behind, if any.
///
/// Parity target: `findSkippedSettlementToken`
/// (core/account/tx/handlers/j-events/finality.ts). Finality of block H prunes
/// every older claim, and any wallet can add 1 wei of another token to the pair
/// right after the settlement: that event carries the same nonce N. The contract
/// reports every token of the settlement in the event that sets N, so the signed
/// workspace is cleared only by a claim that holds all of them.
pub(crate) fn skipped_settlement_token(
    replica: &AccountReplica,
    events: &[JurisdictionEvent],
) -> Result<Option<TokenId>, StateError> {
    let Some((nonce, tokens)) = crate::tx::handlers::settlement::signed_settlement_tokens(replica)
        .map_err(StateError::JClaim)?
    else {
        return Ok(None);
    };
    let settled = events
        .iter()
        .filter_map(|event| match event {
            JurisdictionEvent::AccountSettled(settled) => Some(settled),
            _ => None,
        })
        .collect::<Vec<_>>();
    if !settled.iter().any(|event| event.nonce == nonce) {
        return Ok(None);
    }
    Ok(tokens
        .into_iter()
        .find(|token| !settled.iter().any(|event| event.token_id == *token)))
}

pub(crate) fn apply_finalized_events(
    replica: &mut AccountReplica,
    events: &[JurisdictionEvent],
    j_height: u64,
) -> Result<FinalizedAccountEvents, StateError> {
    let mut previous_nonce = replica.state().j_nonce();
    let mut first_token = None;
    let mut unadmitted = 0;
    let mut consensus_effects = Vec::new();
    for event in events {
        let JurisdictionEvent::AccountSettled(settled) = event else {
            continue;
        };
        validate_settled(replica, settled, previous_nonce)?;
        // A receipt proves custody, not consent to enlarge the signed asset
        // list. Unsolicited donations must not consume the peer's exit budget.
        if replica.state().delta(settled.token_id).is_some() {
            consensus_effects.extend(apply_settled(replica, settled)?);
        } else {
            unadmitted += 1;
        }
        previous_nonce = previous_nonce.max(settled.nonce);
        first_token.get_or_insert(settled.token_id);
    }
    let token_id = first_token
        .ok_or_else(|| StateError::JClaim("ACCOUNT_J_CLAIM_ACCOUNT_SETTLED_REQUIRED".into()))?;
    replica.state_mut().set_j_nonce(previous_nonce);
    replica.state_mut().set_last_finalized_j_height(j_height);
    consensus_effects.extend(
        crate::tx::handlers::settlement::apply_finalized_account_settlement(
            replica,
            previous_nonce,
        )
        .map_err(StateError::JClaim)?,
    );
    let observed = events
        .iter()
        .rev()
        .find_map(|event| match event {
            JurisdictionEvent::AccountSettled(settled) if settled.token_id == token_id => {
                Some(settled)
            }
            _ => None,
        })
        .ok_or_else(|| StateError::JClaim("ACCOUNT_J_CLAIM_ACCOUNT_SETTLED_REQUIRED".into()))?;
    Ok(FinalizedAccountEvents {
        output: AccountOutput::AccountSettledFinalized {
            token_id,
            j_height,
            collateral: observed.collateral.clone(),
            ondelta: observed.ondelta.clone(),
        },
        consensus_effects,
        unadmitted,
    })
}

fn validate_settled(
    replica: &AccountReplica,
    event: &AccountSettledEvent,
    previous_nonce: u64,
) -> Result<(), StateError> {
    let identity = replica.state().identity();
    if &event.left_entity != identity.left() || &event.right_entity != identity.right() {
        return Err(StateError::JClaim(format!(
            "ACCOUNT_SETTLED_PAIR_MISMATCH:{}:{}:{}:{}",
            event.left_entity,
            event.right_entity,
            identity.left(),
            identity.right()
        )));
    }
    if event.nonce < previous_nonce {
        return Err(StateError::JClaim(format!(
            "ACCOUNT_SETTLED_NONCE_REGRESSION:{previous_nonce}:{}",
            event.nonce
        )));
    }
    Ok(())
}

fn apply_settled(
    replica: &mut AccountReplica,
    event: &AccountSettledEvent,
) -> Result<Option<AccountConsensusEffect>, StateError> {
    let mut delta = replica.state().delta_or_zero(event.token_id)?;
    let previous_collateral = delta.collateral().clone();
    let previous_ondelta = delta.ondelta().clone();
    delta.apply_j_settlement(&event.collateral, &event.ondelta)?;
    replica.state_mut().put_delta(delta)?;
    let requested = replica
        .state()
        .requested_rebalance(event.token_id)
        .cloned()
        .unwrap_or_default();
    let increase = if requested > BigInt::from(0) {
        let fee_state = replica
            .state()
            .requested_rebalance_fee_state(event.token_id)
            .ok_or_else(|| {
                StateError::JClaim(format!(
                    "REBALANCE_REQUEST_FEE_STATE_MISSING:token={}",
                    event.token_id
                ))
            })?;
        let share_growth = if fee_state.requested_by_left {
            &event.collateral - &previous_collateral - (&event.ondelta - &previous_ondelta)
        } else {
            &event.ondelta - &previous_ondelta
        };
        share_growth.max(BigInt::from(0))
    } else {
        BigInt::from(0)
    };
    if requested > BigInt::from(0) && increase > BigInt::from(0) {
        let remaining = (requested - increase).max(BigInt::from(0));
        if remaining > BigInt::from(0) {
            replica
                .state_mut()
                .put_requested_rebalance(event.token_id, remaining)?;
        } else {
            replica
                .state_mut()
                .remove_requested_rebalance(event.token_id)?;
        }
        return Ok(Some(AccountConsensusEffect::ReleaseRebalanceSubmission(
            event.token_id,
        )));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::RebalanceRequestFeeState;
    use crate::{
        AccountDisputeConfig, AccountDomain, AccountEnvelope, AccountIdentity, AccountState, Delta,
        DepositoryAddress, EntityId, JEventMetadata, Side, TokenId, WatchSeed,
    };
    use xln_rscore_protocol::CanonicalValue;

    fn entity(byte: u8) -> EntityId {
        EntityId::parse(&format!("0x{}", format!("{byte:02x}").repeat(32))).expect("entity")
    }

    fn replica() -> AccountReplica {
        let identity = AccountIdentity::new(
            AccountDomain::new(
                31_337,
                DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("depository"),
            )
            .expect("domain"),
            entity(0x11),
            entity(0x22),
            WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("seed"),
        )
        .expect("identity");
        let delta = Delta::new(
            TokenId::new(1).expect("token"),
            10.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
        )
        .expect("delta");
        AccountReplica::new(
            entity(0x11),
            AccountState::new(
                identity,
                AccountDisputeConfig::new(10, 10).expect("config"),
                vec![delta],
            )
            .expect("state"),
        )
        .expect("replica")
    }

    fn settled(collateral: i64, nonce: u64) -> JurisdictionEvent {
        settled_token(1, collateral, nonce)
    }

    fn settled_token(token: u32, collateral: i64, nonce: u64) -> JurisdictionEvent {
        JurisdictionEvent::AccountSettled(AccountSettledEvent {
            metadata: JEventMetadata::default(),
            left_entity: entity(0x11),
            right_entity: entity(0x22),
            token_id: TokenId::new(token).expect("token"),
            left_reserve: 0.into(),
            right_reserve: 0.into(),
            collateral: collateral.into(),
            ondelta: 0.into(),
            nonce,
        })
    }

    #[test]
    fn unsolicited_custody_preserves_the_agreed_asset_set_and_first_funding() {
        for include_admitted in [true, false] {
            let mut account = replica();
            let token = TokenId::new(1).unwrap();
            let mut empty = account.state().delta(token).unwrap().clone();
            empty.apply_j_settlement(&0.into(), &0.into()).unwrap();
            account.state_mut().put_delta(empty).unwrap();
            let mut events = Vec::new();
            for id in if include_admitted { 1 } else { 2 }..=128 {
                let JurisdictionEvent::AccountSettled(mut event) = settled(125, 0) else {
                    unreachable!()
                };
                event.token_id = TokenId::new(id).unwrap();
                events.push(JurisdictionEvent::AccountSettled(event));
            }
            let applied = apply_finalized_events(&mut account, &events, 44).unwrap();
            assert_eq!(applied.unadmitted, 127);
            assert_eq!(account.state().delta_count(), 1);
            assert_eq!(
                account.state().delta(token).unwrap().collateral(),
                &BigInt::from(if include_admitted { 125 } else { 0 })
            );
            assert_eq!(account.state().j_nonce(), 0);
            assert_eq!(account.state().last_finalized_j_height(), 44);
            assert!(applied.consensus_effects.is_empty());
        }
    }

    /// INVARIANT: a `ProofBody` holds neither collateral, ondelta nor the chain nonce, so no deposit
    /// or withdrawal changes a body that we have already signed. Token 7 has no row in this Account.
    #[test]
    fn finality_never_changes_the_proof_body() {
        for (token, collateral, nonce) in [(1, 125, 0), (1, 5, 1), (7, 125, 0)] {
            let mut account = replica();
            let body = |account: &AccountReplica| {
                crate::build_dispute_proof_body(account, &[0x77; 20]).expect("proof body")
            };
            let signed = body(&account);
            let event = settled_token(token, collateral, nonce);
            apply_finalized_events(&mut account, &[event], 44).expect("finality");
            assert_eq!(account.state().j_nonce(), nonce);
            assert_eq!(body(&account), signed);
        }
    }

    #[test]
    fn account_settled_reduces_native_rebalance_and_allows_dispute_shell() {
        let mut account = replica();
        let token = TokenId::new(1).expect("token");
        account
            .state_mut()
            .put_requested_rebalance(token, 7.into())
            .expect("request");
        account
            .state_mut()
            .put_requested_rebalance_fee_state(
                token,
                RebalanceRequestFeeState {
                    request_id: "request-1".into(),
                    fee_token_id: token,
                    fee_paid_upfront: 1.into(),
                    requested_amount: 7.into(),
                    policy_version: 1,
                    requested_at: 1,
                    requested_by_left: true,
                    refund: None,
                },
            )
            .expect("fee state");
        account.set_envelope(
            AccountEnvelope::new(
                vec![(
                    "activeDispute".into(),
                    CanonicalValue::Object(vec![(
                        "observedOnChain".into(),
                        CanonicalValue::Bool(true),
                    )]),
                )],
                Vec::new(),
            )
            .expect("envelope"),
        );
        let applied =
            apply_finalized_events(&mut account, &[settled(14, 2)], 44).expect("finality");
        assert_eq!(
            applied.consensus_effects,
            [AccountConsensusEffect::ReleaseRebalanceSubmission(token)]
        );
        assert_eq!(
            account.state().requested_rebalance(token),
            Some(&BigInt::from(3))
        );
        assert_eq!(account.state().j_nonce(), 2);
        assert_eq!(account.state().last_finalized_j_height(), 44);
        assert!(account.envelope().has_field("activeDispute"));
        assert_eq!(account.owner_side(), Side::Left);
    }

    #[test]
    fn account_settled_clears_completed_rebalance_and_fee_state() {
        let mut account = replica();
        let token = TokenId::new(1).expect("token");
        account
            .state_mut()
            .put_requested_rebalance(token, 4.into())
            .expect("request");
        account
            .state_mut()
            .put_requested_rebalance_fee_state(
                token,
                RebalanceRequestFeeState {
                    request_id: "request-1".into(),
                    fee_token_id: token,
                    fee_paid_upfront: 1.into(),
                    requested_amount: 4.into(),
                    policy_version: 1,
                    requested_at: 1,
                    requested_by_left: true,
                    refund: None,
                },
            )
            .expect("fee state");
        apply_finalized_events(&mut account, &[settled(20, 2)], 44).expect("finality");
        assert!(account.state().requested_rebalance(token).is_none());
        assert!(
            account
                .state()
                .requested_rebalance_fee_state(token)
                .is_none()
        );
    }

    #[test]
    fn account_settled_credits_only_growth_of_the_hubs_share() {
        for (left_requester, collateral_growth, left_growth, remaining) in [
            (true, 100, 100, 183),
            (true, 80, 30, 133),
            (true, 100, 0, 83),
            (false, 100, 0, 183),
            (false, 80, 30, 153),
        ] {
            let mut account = replica();
            let token = TokenId::new(1).expect("token");
            let prior = account.state().delta(token).expect("delta").clone();
            account
                .state_mut()
                .put_requested_rebalance(token, 183.into())
                .expect("request");
            account
                .state_mut()
                .put_requested_rebalance_fee_state(
                    token,
                    RebalanceRequestFeeState {
                        request_id: "hub-share".into(),
                        fee_token_id: token,
                        fee_paid_upfront: 1.into(),
                        requested_amount: 183.into(),
                        policy_version: 1,
                        requested_at: 1,
                        requested_by_left: left_requester,
                        refund: None,
                    },
                )
                .expect("fee state");
            let JurisdictionEvent::AccountSettled(mut event) = settled(0, 1) else {
                unreachable!()
            };
            event.collateral = prior.collateral() + collateral_growth;
            event.ondelta = prior.ondelta() + left_growth;
            apply_finalized_events(
                &mut account,
                &[JurisdictionEvent::AccountSettled(event)],
                44,
            )
            .expect("finality");
            assert_eq!(
                account.state().requested_rebalance(token),
                Some(&BigInt::from(remaining))
            );
        }
    }
}
