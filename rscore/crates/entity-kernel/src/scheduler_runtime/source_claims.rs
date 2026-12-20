//! Source claims are derived from live Account pulls and the Entity's committed fills.
//! Neither a queued close nor an expired order retires an open pull.

use std::collections::BTreeSet;

use num_bigint::Sign;
use xln_rscore_batch::ResidentConsensusEngine;
use xln_rscore_engine::cross_j_route::source_claim_at_ms;
use xln_rscore_protocol::CanonicalValue;

use crate::consensus::compare_utf16;
use crate::resident::account_id;
use crate::{EntityKernelError, EntityStateSlice, EntityTxKind, ResidentEntityError};

/// No Account visit for a provably empty fill. Defer inconsistent evidence to
/// the live-pull check, since TS never reads fill data for a closed pull.
fn may_have_fill(route: &CanonicalValue) -> bool {
    if ["cumulativeFillRatio", "claimedRatio"]
        .iter()
        .any(|field| route.u64_field(field).is_some_and(|ratio| ratio > 0))
    {
        return true;
    }
    match (route.field("fillNumerator"), route.field("fillDenominator")) {
        (None, None) => false,
        (Some(CanonicalValue::BigInt(n)), Some(CanonicalValue::BigInt(d))) => {
            n.sign() != Sign::NoSign || d.sign() != Sign::Plus
        }
        _ => true,
    }
}

fn invalid(detail: &str) -> EntityKernelError {
    EntityKernelError::SnapshotInvalid {
        detail: detail.into(),
    }
}

/// Like TS getCrossJurisdictionCommittedProofRatio, check the exact fraction
/// and both coarse projections without requiring the settlement amounts.
fn has_fill(route: &CanonicalValue) -> Result<bool, EntityKernelError> {
    if !may_have_fill(route) {
        return Ok(false);
    }
    if route.field("fillNumerator").is_none() && route.field("fillDenominator").is_none() {
        return Err(invalid("CROSS_J_EXACT_FILL_RATIO_REQUIRED"));
    }
    let (_, _, ratio) = crate::cross_j::exact_fill(route, EntityTxKind::DisputeStart)?;
    if route
        .u64_field("claimedRatio")
        .is_some_and(|claimed| claimed.min(u64::from(u16::MAX)) != ratio)
    {
        return Err(invalid("CROSS_J_COARSE_EXACT_RATIO_MISMATCH:claimedRatio"));
    }
    Ok(ratio != 0)
}

fn local_source<'a>(route: &'a CanonicalValue, owner: &str) -> Option<&'a CanonicalValue> {
    let source = route.field("source")?;
    let hub = source.text_field("counterpartyEntityId")?;
    crate::cross_j::trim_ecmascript(hub)
        .eq_ignore_ascii_case(owner.trim())
        .then_some(source)
}

/// Return (trigger time in ms, pull id, Account id) in TS deadline order.
/// Runtime selects a parent root. Entity execution reads its open Account round.
pub fn source_claims_due(
    state: &EntityStateSlice,
    accounts: &mut ResidentConsensusEngine,
    now: u64,
    root: Option<[u8; 32]>,
) -> Result<Vec<(u64, String, String)>, ResidentEntityError> {
    let Some(routes) = &state.cross_jurisdiction_swaps else {
        return Ok(Vec::new());
    };
    // Only source users of local, possibly filled routes can have a claim.
    // Several orders may share a user. Read that Account once.
    let mut peers = BTreeSet::new();
    for (_, route) in routes.keyed_values() {
        let Some(source) = local_source(route, &state.entity_id) else {
            continue;
        };
        if !may_have_fill(route) {
            continue;
        }
        let user = source
            .text_field("entityId")
            .ok_or_else(|| invalid("CROSS_J_SOURCE_ENTITY_MISSING"))?;
        let user = crate::cross_j::trim_ecmascript(user).to_ascii_lowercase();
        if state.known_accounts.contains(&user) {
            peers.insert(account_id(&user)?);
        }
    }
    if peers.is_empty() {
        return Ok(Vec::new());
    }
    let mut due = Vec::new();
    for (peer, pulls) in accounts.source_claim_pulls(peers.into_iter().collect(), root)? {
        for pull in pulls {
            let Some(binding) = pull.field("crossJurisdiction") else {
                continue;
            };
            if binding.text_field("leg") != Some("source") {
                continue;
            }
            let Some(route) = binding.text_field("orderId").and_then(|id| routes.get(id)) else {
                continue;
            };
            if local_source(route, &state.entity_id).is_none() || !has_fill(route)? {
                continue;
            }
            let deadline = pull
                .u64_field("deadline")
                .ok_or_else(|| invalid("CROSS_J_PULL_DEADLINE_MISSING"))?;
            let at = source_claim_at_ms(deadline);
            if at <= now {
                let id = pull
                    .text_field("pullId")
                    .ok_or_else(|| invalid("CROSS_J_PULL_ID_MISSING"))?;
                due.push((
                    at,
                    id.to_owned(),
                    format!("0x{}", hex::encode(peer.as_bytes())),
                ));
            }
        }
    }
    due.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| compare_utf16(&a.1, &b.1)));
    Ok(due)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::EntityCanonicalCollection;
    use CanonicalValue::{BigInt, Number, Object, String as Text};
    use std::sync::Arc;
    use xln_rscore_batch::{
        AccountEnvelopeUpdate, AccountInputBoardAuthority, AccountSeed, EngineGeneration,
        EntityInboundRequest, EntityOutboundRequest,
    };
    use xln_rscore_engine::{
        AccountDisputeConfig, AccountDomain, AccountIdentity, AccountReplica, AccountState,
        AccountStateSeed, BoardDelays, DepositoryAddress, EntityId, ReceiverClock, SigningIdentity,
        SwapMarketPolicy, WatchSeed, derive_signer_key,
    };
    use xln_rscore_protocol::CanonicalNumber;

    fn number(n: u64) -> CanonicalValue {
        Number(CanonicalNumber::try_from_u64(n).unwrap())
    }

    #[test]
    fn source_claim_requires_exact_fill_and_matching_coarse_progress() {
        let mut route = vec![("claimedRatio".into(), number(1))];
        assert!(has_fill(&Object(route.clone())).is_err());
        route.push(("fillNumerator".into(), BigInt(1.into())));
        assert!(has_fill(&Object(route.clone())).is_err());
        route.push(("fillDenominator".into(), BigInt(2.into())));
        assert!(has_fill(&Object(route.clone())).is_err());
        route[0].1 = number(32_768);
        assert!(has_fill(&Object(route.clone())).unwrap());
        route.push(("cumulativeFillRatio".into(), number(1)));
        assert!(has_fill(&Object(route)).is_err());
    }

    #[test]
    fn source_claims_follow_the_selected_root_and_the_open_round() {
        let seed = "source-claims-resident";
        let signer = "hub";
        let identity =
            SigningIdentity::lazy_from_seed(seed, signer, 1, 1, BoardDelays::default()).unwrap();
        let hub = format!("0x{}", hex::encode(identity.entity_id()));
        let user = format!("0x{}", "22".repeat(32));
        let account_id = account_id(&user).unwrap();
        let owner = EntityId::parse(&hub).unwrap();
        let peer = EntityId::parse(&user).unwrap();
        let (left, right) = if owner < peer {
            (owner.clone(), peer)
        } else {
            (peer, owner.clone())
        };
        let account = AccountIdentity::new(
            AccountDomain::new(
                31_337,
                DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).unwrap(),
            )
            .unwrap(),
            left,
            right,
            WatchSeed::parse(&format!("0x{}", "99".repeat(32))).unwrap(),
        )
        .unwrap();
        let pull = |id: &str, leg: &str, deadline| {
            let binding = Object(vec![
                ("leg".into(), Text(leg.into())),
                ("orderId".into(), Text(id.into())),
            ]);
            (
                id.to_owned(),
                Object(vec![
                    ("pullId".into(), Text(id.into())),
                    ("deadline".into(), number(deadline)),
                    ("crossJurisdiction".into(), binding),
                ]),
            )
        };
        let restored = AccountState::restore_full(AccountStateSeed {
            identity: account,
            dispute_config: AccountDisputeConfig::new(10, 10).unwrap(),
            deltas: vec![],
            locks: vec![],
            j_nonce: 0,
            last_finalized_j_height: 0,
            carried: Default::default(),
            rebalance_fee_policies: vec![],
            swap_offers: vec![],
            lending_intents: vec![],
            settlement_workspace: None,
            pulls: vec![
                pull("z", "source", 3_609),
                pull("b", "source", 3_610),
                pull("a", "source", 3_610),
                pull("foreign", "source", 3_609),
                pull("missing", "source", 3_609),
                pull("target", "target", 3_609),
                pull("unfilled", "source", 3_609),
            ],
        })
        .unwrap();
        let mut accounts = ResidentConsensusEngine::restore(
            EngineGeneration::from_bytes([0x55; 8]),
            2,
            0,
            derive_signer_key(seed, signer).unwrap(),
            signer.into(),
            Arc::new(SwapMarketPolicy::default()),
            vec![AccountSeed {
                account_id,
                replica: AccountReplica::new(owner.clone(), restored).unwrap(),
                consensus: None,
            }],
        )
        .unwrap();

        let route = |id: &str, counterparty: &str, n: u8| {
            let source = Object(vec![
                ("entityId".into(), Text(user.clone())),
                ("counterpartyEntityId".into(), Text(counterparty.into())),
            ]);
            (
                id.to_owned(),
                Object(vec![
                    ("orderId".into(), Text(id.into())),
                    ("source".into(), source),
                    ("fillNumerator".into(), BigInt(n.into())),
                    ("fillDenominator".into(), BigInt(2.into())),
                ]),
            )
        };
        let mut state = EntityStateSlice::empty(&hub, 1_000);
        state.known_accounts.insert(user.clone());
        let mut routes = vec![route("unfilled", &hub, 0), route("foreign", &user, 1)];
        state.cross_jurisdiction_swaps =
            Some(EntityCanonicalCollection::from_entries(routes.clone()).unwrap());
        // No open round: attempting any outbound Account read here would fail.
        assert!(
            source_claims_due(&state, &mut accounts, u64::MAX, None)
                .unwrap()
                .is_empty()
        );
        routes.extend(["z", "a", "b", "target", "closed"].map(|id| route(id, &hub, 1)));
        state.cross_jurisdiction_swaps =
            Some(EntityCanonicalCollection::from_entries(routes).unwrap());
        let root = accounts.accounts_root();
        let now = 1_810_000;
        let due = |accounts: &mut ResidentConsensusEngine, now, root| {
            source_claims_due(&state, accounts, now, root).unwrap()
        };
        let expected = vec![
            (now - 1_000, "z".to_owned(), user.clone()),
            (now, "a".to_owned(), user.clone()),
            (now, "b".to_owned(), user.clone()),
        ];
        assert_eq!(due(&mut accounts, now - 1, Some(root)), expected[..1]);
        assert_eq!(due(&mut accounts, now, Some(root)), expected);

        accounts
            .entity_inbound(EntityInboundRequest {
                owner_entity_id: *owner.as_bytes(),
                expected_accounts_root: root,
                clock: ReceiverClock {
                    entity_timestamp: now,
                    finalized_j_height: 100,
                },
                owning_entity_is_hub: true,
                rows: vec![],
                post_accounts: false,
            })
            .unwrap();
        assert_eq!(due(&mut accounts, now, None), expected);
        let freeze = AccountEnvelopeUpdate::ReplaceDisputeLifecycle {
            status: "dispute_preparing".into(),
            dispute_prepare: Some(Object(Vec::new())),
            active_dispute: None,
        };
        let frozen = accounts
            .entity_outbound(EntityOutboundRequest {
                owner_entity_id: *owner.as_bytes(),
                local_certified_board_authority: AccountInputBoardAuthority::Lazy,
                timestamp: now,
                j_height: 100,
                creates: vec![],
                envelope_updates: vec![(account_id, vec![freeze])],
                proposal_work: vec![],
                checkpoint_due: false,
                post_accounts: false,
            })
            .unwrap()
            .accounts_root;
        accounts.complete_entity_round();
        assert_ne!(root, frozen);
        assert!(due(&mut accounts, now, Some(frozen)).is_empty());
        assert_eq!(due(&mut accounts, now, Some(root)), expected);
    }
}
