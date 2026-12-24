use std::collections::BTreeMap;

use num_bigint::BigInt;
use xln_rscore_batch::{
    AccountId, AccountSeed, EntityAccountGenesisPolicy, LocalGenesisSeedParams,
    build_local_genesis_seed,
};
use xln_rscore_engine::{AccountTx, EntityId, TokenId};
use xln_rscore_protocol::CanonicalValue;

use crate::{EntityFrameEvent, EntityKernelError, EntityStateSlice, EntityTokenUsdAnchors};

use super::types::{LocalAccountFinancialView, OpenAccountEntityTx};

const DEFAULT_TOKENS: [u32; 3] = [1, 3, 2];
const MAX_PROFILE_ADVERTISED_ACCOUNTS: usize = 100;

fn invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::local("openAccount", detail.into())
}

/// Reaching the ceiling must not fail the open, so the surplus is opened unadvertised. An Account
/// that nobody advertises takes no place (TS `resolveOpenAccountPublicPin`).
pub(super) fn may_advertise(account_views: &BTreeMap<String, LocalAccountFinancialView>) -> bool {
    let pinned = account_views.values().filter(|view| view.public_pinned);
    pinned.count() < MAX_PROFILE_ADVERTISED_ACCOUNTS
}

pub(super) fn apply(
    state: &mut EntityStateSlice,
    tx: OpenAccountEntityTx,
    genesis_policy: Option<&EntityAccountGenesisPolicy>,
    usd_anchors: &EntityTokenUsdAnchors,
    account_creates: &mut Vec<AccountSeed>,
    account_txs: &mut Vec<(String, AccountTx)>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    if state.known_accounts.contains(&tx.target_entity_id) {
        return Err(invalid(format!(
            "OPEN_ACCOUNT_ALREADY_EXISTS:{}:{}",
            state.entity_id, tx.target_entity_id
        )));
    }
    let policy = genesis_policy.ok_or_else(|| invalid("GENESIS_POLICY_REQUIRED"))?;
    if tx.account_domain != policy.expected_domain {
        return Err(invalid("OPEN_ACCOUNT_DOMAIN_MISMATCH"));
    }
    let owner = EntityId::parse(&state.entity_id).map_err(|_| invalid("OWNER_ENTITY_ID"))?;
    let target = EntityId::parse(&tx.target_entity_id).map_err(|_| invalid("TARGET_ENTITY_ID"))?;
    if owner == target {
        return Err(invalid("ACCOUNT_PARTIES_INVALID"));
    }

    let requested_token_id = u32::from(tx.token_id.get());
    let mut policy_rows = policy.shadow_policy_rows.clone();
    // Token 0 is no token: only the defaults open (TS `seedOpenAccountPolicies`).
    let rebalance_policy = tx.rebalance_policy.filter(|_| requested_token_id > 0);
    let has_policy_override = rebalance_policy.is_some();
    let mut extends_default_policy_rows = false;
    if let Some(override_policy) = rebalance_policy {
        let value = CanonicalValue::Object(vec![
            (
                "r2cRequestSoftLimit".into(),
                CanonicalValue::BigInt(override_policy.r2c_request_soft_limit),
            ),
            (
                "hardLimit".into(),
                CanonicalValue::BigInt(override_policy.hard_limit),
            ),
            (
                "maxAcceptableFee".into(),
                CanonicalValue::BigInt(override_policy.max_acceptable_fee),
            ),
        ]);
        if let Some((_, existing)) = policy_rows
            .iter_mut()
            .find(|(token_id, _)| *token_id == requested_token_id)
        {
            *existing = value;
        } else {
            policy_rows.push((requested_token_id, value));
        }
    } else if !policy_rows
        .iter()
        .any(|(token_id, _)| *token_id == requested_token_id)
        && let Some(anchor) = usd_anchors.get(requested_token_id)
    {
        // Match TS `seedOpenAccountPolicies`: opening an anchored non-default
        // token (for example tokenId 4 TRX) installs its default shadow policy.
        let value = crate::consensus::default_rebalance_policy_row(usd_anchors, anchor)
            .map_err(|error| invalid(error.to_string()))?;
        policy_rows.push((requested_token_id, value));
        extends_default_policy_rows = true;
    }

    let seed = build_local_genesis_seed(LocalGenesisSeedParams {
        owner_entity_id: *owner.as_bytes(),
        account_id: AccountId::from_bytes(*target.as_bytes()),
        domain: tx.account_domain.clone(),
        watch_seed: tx.watch_seed.clone(),
        dispute_config: tx.dispute_config,
        clause_evaluator: policy.clause_evaluator,
        public_pinned: tx.pin_public,
        policy_rows: policy.shadow_policy_rows.clone(),
    })
    .map_err(|error| invalid(format!("CREATE:{error}")))?;
    if seed.replica.envelope().rebalance_shadow_policy_root() != policy.shadow_policy_root {
        // Verify the unextended base rows bind to the committed root before
        // applying either an explicit override or a non-default anchored row.
        return Err(invalid("GENESIS_POLICY_ROWS_ROOT_MISMATCH"));
    }
    let seed = if has_policy_override || extends_default_policy_rows {
        build_local_genesis_seed(LocalGenesisSeedParams {
            owner_entity_id: *owner.as_bytes(),
            account_id: AccountId::from_bytes(*target.as_bytes()),
            domain: tx.account_domain,
            watch_seed: tx.watch_seed,
            dispute_config: tx.dispute_config,
            clause_evaluator: policy.clause_evaluator,
            public_pinned: tx.pin_public,
            policy_rows,
        })
        .map_err(|error| invalid(format!("CREATE:{error}")))?
    } else {
        seed
    };
    account_creates.push(seed);
    state.known_accounts.insert(tx.target_entity_id.clone());

    // Account outputs are positional protocol data: the requested token, then the
    // defaults in their TypeScript order.
    let token_ids = std::iter::once(requested_token_id)
        .filter(|token_id| *token_id > 0)
        .chain(
            DEFAULT_TOKENS
                .into_iter()
                .filter(|token_id| *token_id != requested_token_id),
        );
    for token_id in token_ids.clone() {
        let token = TokenId::new(token_id).map_err(|_| invalid("TOKEN_ID"))?;
        account_txs.push((
            tx.target_entity_id.clone(),
            AccountTx::AddDelta { token_id: token },
        ));
    }
    if let Some(amount) = tx
        .credit_amount
        .filter(|amount| amount > &BigInt::from(0_u8))
    {
        account_txs.push((
            tx.target_entity_id.clone(),
            AccountTx::SetCreditLimit {
                token_id: tx.token_id,
                amount,
            },
        ));
    }
    // Last, because a receiver clock can refuse a policy: the opening frame ends
    // before it, so a peer that was offline can still open the Account.
    if let Some(config) = state.hub_rebalance_config.as_ref() {
        for token_id in token_ids {
            let Some(anchor) = usd_anchors.get(token_id) else {
                continue;
            };
            account_txs.push((
                tx.target_entity_id.clone(),
                crate::kernel::build_hub_rebalance_policy_tx(config, anchor)?,
            ));
        }
    }
    events.extend([
        EntityFrameEvent::Status {
            message: format!("💳 Opening account with Entity {}...", tx.target_entity_id),
        },
        EntityFrameEvent::Status {
            message: format!(
                "✅ Account opening request sent to Entity {}",
                tx.target_entity_id
            ),
        },
    ]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_financial::test_fixtures::account_view;
    use crate::local_financial::types::CanonicalRebalancePolicy;
    use xln_rscore_engine::{AccountDisputeConfig, AccountDomain, DepositoryAddress, WatchSeed};

    fn entity(byte: &str) -> String {
        format!("0x{}", byte.repeat(32))
    }

    fn policy_value() -> CanonicalValue {
        CanonicalValue::Object(vec![
            (
                "r2cRequestSoftLimit".into(),
                CanonicalValue::BigInt(500.into()),
            ),
            ("hardLimit".into(), CanonicalValue::BigInt(10_000.into())),
            ("maxAcceptableFee".into(), CanonicalValue::BigInt(15.into())),
        ])
    }

    #[test]
    fn only_advertised_accounts_fill_the_ceiling() {
        let ceiling = MAX_PROFILE_ADVERTISED_ACCOUNTS;
        let accounts = |pinned: usize| {
            (0..ceiling + 5)
                .map(|index| {
                    let view = LocalAccountFinancialView {
                        public_pinned: index < pinned,
                        ..account_view()
                    };
                    (index.to_string(), view)
                })
                .collect()
        };
        assert!(may_advertise(&accounts(ceiling - 1)));
        assert!(!may_advertise(&accounts(ceiling)));
    }

    #[test]
    fn hub_open_account_prices_the_base_fee_at_ten_cents_for_every_catalog_token() {
        let config = CanonicalValue::Object(vec![
            (
                "policyVersion".into(),
                CanonicalValue::Number(xln_rscore_protocol::CanonicalNumber::from_u32(1)),
            ),
            (
                "rebalanceLiquidityFeeBps".into(),
                CanonicalValue::BigInt(0.into()),
            ),
        ]);
        for (token, expected_fee) in [
            (1, 100_000_u64),               // 0.1 USDC
            (2, 40_000_000_000_000),        // 0.00004 WETH at $2,500
            (3, 100_000),                   // 0.1 USDT
            (4, 833_333),                   // floor(0.1 / 0.12) TRX
            (5, 5_000_000_000_000_000_000), // 5 SUN at $0.02
        ] {
            let anchor = xln_rscore_protocol::catalog_token_anchor(token).expect("catalog anchor");
            let AccountTx::RebalancePolicy { base_fee, .. } =
                crate::kernel::build_hub_rebalance_policy_tx(&config, anchor).unwrap()
            else {
                panic!("rebalance policy");
            };
            assert_eq!(base_fee, BigInt::from(expected_fee));
        }
        assert!(xln_rscore_protocol::catalog_token_anchor(6).is_none());
    }

    #[test]
    fn open_account_uses_the_resident_create_path_and_initial_account_txs() {
        let owner = EntityId::parse(&entity("11")).expect("owner");
        let peer = EntityId::parse(&entity("22")).expect("peer");
        let domain = AccountDomain::new(
            31_337,
            DepositoryAddress::parse(&format!("0x{}", "33".repeat(20))).expect("depository"),
        )
        .expect("domain");
        let watch_seed = WatchSeed::parse(&format!("0x{}", "44".repeat(32))).expect("watch");
        let dispute = AccountDisputeConfig::new(10, 20).expect("dispute");
        let rows = vec![
            (1, policy_value()),
            (3, policy_value()),
            (2, policy_value()),
        ];
        let reference = build_local_genesis_seed(LocalGenesisSeedParams {
            owner_entity_id: *owner.as_bytes(),
            account_id: AccountId::from_bytes(*peer.as_bytes()),
            domain: domain.clone(),
            watch_seed: watch_seed.clone(),
            dispute_config: dispute,
            clause_evaluator: [0x55; 20],
            public_pinned: false,
            policy_rows: rows.clone(),
        })
        .expect("reference seed");
        let policy = EntityAccountGenesisPolicy {
            expected_domain: domain.clone(),
            shadow_policy_root: reference.replica.envelope().rebalance_shadow_policy_root(),
            shadow_policy_rows: rows,
            clause_evaluator: [0x55; 20],
            public_pinned: false,
            min_own_response_seconds: 10,
        };
        let open = OpenAccountEntityTx {
            target_entity_id: peer.to_string(),
            dispute_config: dispute,
            account_domain: domain,
            watch_seed,
            credit_amount: Some(BigInt::from(7)),
            token_id: TokenId::new(1).expect("token"),
            pin_public: true,
            rebalance_policy: None,
        };
        let open_token_0 = OpenAccountEntityTx {
            token_id: TokenId::new(0).expect("token"),
            rebalance_policy: Some(CanonicalRebalancePolicy {
                r2c_request_soft_limit: 1.into(),
                hard_limit: 1.into(),
                max_acceptable_fee: 0.into(),
            }),
            ..open.clone()
        };
        for tx in [open, open_token_0] {
            let mut state = EntityStateSlice::empty(owner.to_string(), 100);
            let mut creates = Vec::new();
            let mut txs = Vec::new();
            let mut events = Vec::new();
            apply(
                &mut state,
                tx,
                Some(&policy),
                &EntityTokenUsdAnchors::empty(),
                &mut creates,
                &mut txs,
                &mut events,
            )
            .expect("open");
            assert_eq!(creates.len(), 1);
            assert_eq!(
                creates[0].replica.envelope().rebalance_shadow_policy_root(),
                policy.shadow_policy_root
            );
            assert!(state.known_accounts.contains(&peer.to_string()));
            let opened = txs.iter().filter_map(|(_, tx)| match tx {
                AccountTx::AddDelta { token_id } => Some(token_id.get()),
                _ => None,
            });
            assert_eq!(opened.collect::<Vec<_>>(), [1, 3, 2]);
            assert_eq!(txs.len(), 4);
            assert_eq!(events.len(), 2);
            assert!(matches!(
                txs.last(),
                Some((account, AccountTx::SetCreditLimit { amount, .. }))
                    if account == &peer.to_string() && amount == &BigInt::from(7)
            ));
        }
    }

    #[test]
    fn anchored_non_default_token_gets_default_shadow_policy_row() {
        let owner = EntityId::parse(&entity("11")).expect("owner");
        let peer = EntityId::parse(&entity("22")).expect("peer");
        let domain = AccountDomain::new(
            1,
            DepositoryAddress::parse(&format!("0x{}", "33".repeat(20))).expect("depository"),
        )
        .expect("domain");
        let watch_seed = WatchSeed::parse(&format!("0x{}", "44".repeat(32))).expect("watch");
        let dispute = AccountDisputeConfig::new(10, 20).expect("dispute");
        let rows = vec![(1, policy_value())];
        let reference = build_local_genesis_seed(LocalGenesisSeedParams {
            owner_entity_id: *owner.as_bytes(),
            account_id: AccountId::from_bytes(*peer.as_bytes()),
            domain: domain.clone(),
            watch_seed: watch_seed.clone(),
            dispute_config: dispute,
            clause_evaluator: [0x55; 20],
            public_pinned: false,
            policy_rows: rows.clone(),
        })
        .expect("reference seed");
        let policy = EntityAccountGenesisPolicy {
            expected_domain: domain.clone(),
            shadow_policy_root: reference.replica.envelope().rebalance_shadow_policy_root(),
            shadow_policy_rows: rows,
            clause_evaluator: [0x55; 20],
            public_pinned: false,
            min_own_response_seconds: 10,
        };
        let trx_anchor = xln_rscore_protocol::TokenUsdAnchor {
            token_id: 4,
            decimals: 6,
            usd_micros: 120_000,
        };
        let anchors = EntityTokenUsdAnchors::from_anchors([trx_anchor]);
        let mut state = EntityStateSlice::empty(owner.to_string(), 100);
        let mut creates = Vec::new();
        let mut txs = Vec::new();
        let mut events = Vec::new();
        apply(
            &mut state,
            OpenAccountEntityTx {
                target_entity_id: peer.to_string(),
                dispute_config: dispute,
                account_domain: domain,
                watch_seed,
                credit_amount: None,
                token_id: TokenId::new(4).expect("token"),
                pin_public: false,
                rebalance_policy: None,
            },
            Some(&policy),
            &anchors,
            &mut creates,
            &mut txs,
            &mut events,
        )
        .expect("open token 4");
        assert_eq!(creates.len(), 1);
        let expected_trx_row =
            crate::consensus::default_rebalance_policy_row(&anchors, trx_anchor).expect("trx row");
        let expected_seed = build_local_genesis_seed(LocalGenesisSeedParams {
            owner_entity_id: *owner.as_bytes(),
            account_id: AccountId::from_bytes(*peer.as_bytes()),
            domain: AccountDomain::new(
                1,
                DepositoryAddress::parse(&format!("0x{}", "33".repeat(20))).expect("depository"),
            )
            .expect("domain"),
            watch_seed: WatchSeed::parse(&format!("0x{}", "44".repeat(32))).expect("watch"),
            dispute_config: dispute,
            clause_evaluator: [0x55; 20],
            public_pinned: false,
            policy_rows: vec![(1, policy_value()), (4, expected_trx_row)],
        })
        .expect("expected seed");
        assert_eq!(
            creates[0].replica.envelope().rebalance_shadow_policy_root(),
            expected_seed
                .replica
                .envelope()
                .rebalance_shadow_policy_root()
        );
        assert_ne!(
            creates[0].replica.envelope().rebalance_shadow_policy_root(),
            policy.shadow_policy_root
        );
    }

    #[test]
    fn default_rebalance_policy_row_matches_js_ieee754_and_rejects_invalid_values() {
        let trx_anchor = xln_rscore_protocol::TokenUsdAnchor {
            token_id: 4,
            decimals: 6,
            usd_micros: 120_000,
        };
        let make_policy = |soft: &str, hard: &str, max_fee: &str| {
            CanonicalValue::Object(vec![
                (
                    "r2cRequestSoftLimit".into(),
                    CanonicalValue::Number(
                        xln_rscore_protocol::CanonicalNumber::parse_js_canonical(soft).unwrap(),
                    ),
                ),
                (
                    "hardLimit".into(),
                    CanonicalValue::Number(
                        xln_rscore_protocol::CanonicalNumber::parse_js_canonical(hard).unwrap(),
                    ),
                ),
                (
                    "maxFee".into(),
                    CanonicalValue::Number(
                        xln_rscore_protocol::CanonicalNumber::parse_js_canonical(max_fee).unwrap(),
                    ),
                ),
            ])
        };
        let make_jurisdiction = |policy: CanonicalValue| {
            CanonicalValue::Object(vec![
                (
                    "usdReferenceTokens".into(),
                    CanonicalValue::Array(vec![CanonicalValue::Object(vec![
                        ("asset".into(), CanonicalValue::String("TRX".into())),
                        (
                            "tokenId".into(),
                            CanonicalValue::Number(xln_rscore_protocol::CanonicalNumber::from_u32(
                                4,
                            )),
                        ),
                        (
                            "address".into(),
                            CanonicalValue::String(format!("0x{}", "44".repeat(20))),
                        ),
                    ])]),
                ),
                ("rebalancePolicyUsd".into(), policy),
            ])
        };
        // Exact JS canonical string for 10^20 (above u64::MAX, exact in binary64).
        let j_huge = make_jurisdiction(make_policy("500", "100000000000000000000", "15"));
        let huge = crate::consensus::usd_token_anchors_from_jurisdiction(Some(&j_huge))
            .expect("jurisdiction load");
        let row = crate::consensus::default_rebalance_policy_row(&huge, trx_anchor)
            .expect("10^20 must not saturate to u64::MAX");
        let expected_hard = xln_rscore_protocol::whole_usd_to_anchored_amount(
            trx_anchor,
            &"100000000000000000000".parse::<BigInt>().unwrap(),
        )
        .unwrap();
        let CanonicalValue::Object(fields) = row else {
            panic!("policy row object");
        };
        let hard = fields
            .iter()
            .find_map(|(k, v)| (k == "hardLimit").then_some(v))
            .unwrap();
        assert_eq!(hard, &CanonicalValue::BigInt(expected_hard));

        // Exact JS BigInt(Math.floor(1e23)) = 99999999999999991611392n (not 10^23).
        let j_23 = make_jurisdiction(make_policy("500", "1e+23", "15"));
        let a_23 = crate::consensus::usd_token_anchors_from_jurisdiction(Some(&j_23))
            .expect("jurisdiction load 1e+23");
        let row_23 = crate::consensus::default_rebalance_policy_row(&a_23, trx_anchor)
            .expect("1e+23 policy row");
        let expected_23 = xln_rscore_protocol::whole_usd_to_anchored_amount(
            trx_anchor,
            &"99999999999999991611392".parse::<BigInt>().unwrap(),
        )
        .unwrap();
        let CanonicalValue::Object(fields_23) = row_23 else {
            panic!("policy row object");
        };
        let hard_23 = fields_23
            .iter()
            .find_map(|(k, v)| (k == "hardLimit").then_some(v))
            .unwrap();
        assert_eq!(hard_23, &CanonicalValue::BigInt(expected_23));

        // Negative or inverted values survive jurisdiction load and fail lazily when pricing.
        let j_neg = make_jurisdiction(make_policy("-1", "500", "15"));
        let negative = crate::consensus::usd_token_anchors_from_jurisdiction(Some(&j_neg))
            .expect("negative policy must not fail non-pricing load");
        assert!(crate::consensus::default_rebalance_policy_row(&negative, trx_anchor).is_err());

        let j_inv = make_jurisdiction(make_policy("10000", "500", "15"));
        let inverted = crate::consensus::usd_token_anchors_from_jurisdiction(Some(&j_inv))
            .expect("inverted policy must not fail non-pricing load");
        assert!(crate::consensus::default_rebalance_policy_row(&inverted, trx_anchor).is_err());
    }
}
