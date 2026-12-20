#[path = "../src/local_financial/semantic_parity/test_fixtures.rs"]
mod test_fixtures;

use num_bigint::BigInt;
use std::collections::BTreeMap;
use xln_rscore_entity_kernel::{
    CanonicalEntityTx, ConsensusMode, EntityCanonicalCollection, EntityConsensusConfig,
    EntityFrameAuthority, EntityLeaderState, EntityStateSlice, EntityTxKind,
    LocalAccountFinancialView, apply_cross_jurisdiction_entity_txs,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

fn number(value: u64) -> CanonicalValue {
    CanonicalValue::Number(CanonicalNumber::try_from_u64(value).expect("safe test number"))
}

fn string(value: &str) -> CanonicalValue {
    CanonicalValue::String(value.to_string())
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        encoded.push(DIGITS[usize::from(byte >> 4)] as char);
        encoded.push(DIGITS[usize::from(byte & 0x0f)] as char);
    }
    encoded
}

fn object(entries: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
    CanonicalValue::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_string(), value))
            .collect(),
    )
}

fn route(route_hash: Option<&str>) -> CanonicalValue {
    let mut fields = vec![
        ("orderId", string("order-1")),
        (
            "makerEntityId",
            string("0x2222222222222222222222222222222222222222222222222222222222222222"),
        ),
        (
            "hubEntityId",
            string("0x1111111111111111111111111111111111111111111111111111111111111111"),
        ),
        ("sourceSignerId", string("source-user-signer")),
        ("sourceHubSignerId", string("source-hub-signer")),
        ("targetHubSignerId", string("target-hub-signer")),
        ("targetSignerId", string("target-user-signer")),
        (
            "source",
            object(vec![
                (
                    "jurisdiction",
                    string("stack:1:0x1111111111111111111111111111111111111111"),
                ),
                (
                    "entityId",
                    string("0x2222222222222222222222222222222222222222222222222222222222222222"),
                ),
                (
                    "counterpartyEntityId",
                    string("0x1111111111111111111111111111111111111111111111111111111111111111"),
                ),
                ("tokenId", number(2)),
                (
                    "amount",
                    CanonicalValue::BigInt(BigInt::from(1_000_000_000_000_000_000_u64)),
                ),
            ]),
        ),
        (
            "target",
            object(vec![
                (
                    "jurisdiction",
                    string("stack:2:0x2222222222222222222222222222222222222222"),
                ),
                (
                    "entityId",
                    string("0x3333333333333333333333333333333333333333333333333333333333333333"),
                ),
                (
                    "counterpartyEntityId",
                    string("0x4444444444444444444444444444444444444444444444444444444444444444"),
                ),
                ("tokenId", number(1)),
                (
                    "amount",
                    CanonicalValue::BigInt(BigInt::from(2_000_000_u64)),
                ),
            ]),
        ),
        (
            "sourceDisputeConfig",
            object(vec![
                ("leftResponseSeconds", number(3_600)),
                ("rightResponseSeconds", number(86_400)),
            ]),
        ),
        (
            "targetDisputeConfig",
            object(vec![
                ("leftResponseSeconds", number(3_600)),
                ("rightResponseSeconds", number(86_400)),
            ]),
        ),
        ("status", string("intent")),
        ("createdAt", number(1_000)),
        ("updatedAt", number(1_000)),
        ("expiresAt", number(61_000)),
    ];
    if let Some(route_hash) = route_hash {
        fields.push(("routeHash", string(route_hash)));
    }
    object(fields)
}

fn prepare(route: CanonicalValue) -> CanonicalEntityTx {
    CanonicalEntityTx::from_frame_projection(
        EntityTxKind::PrepareCrossJurisdictionSwap,
        object(vec![("route", route)]),
    )
    .expect("prepare projection")
}

fn authority(signer: &str) -> EntityFrameAuthority {
    EntityFrameAuthority {
        config: EntityConsensusConfig {
            mode: ConsensusMode::ProposerBased,
            threshold: 1,
            validators: vec![signer.into()],
            shares: BTreeMap::from([(signer.into(), 1)]),
            jurisdiction: Some(object(vec![
                ("chainId", number(1)),
                (
                    "depositoryAddress",
                    string("0x1111111111111111111111111111111111111111"),
                ),
                (
                    "entityRegistryAddress",
                    string("0x3333333333333333333333333333333333333333"),
                ),
            ])),
        },
        leader_state: EntityLeaderState {
            active_validator_id: signer.into(),
            view: 0,
            changed_at_height: 0,
        },
    }
}

fn source_account_view() -> BTreeMap<String, LocalAccountFinancialView> {
    BTreeMap::from([(
        "0x1111111111111111111111111111111111111111111111111111111111111111".into(),
        LocalAccountFinancialView {
            dispute_config: xln_rscore_engine::AccountDisputeConfig::new(3600, 86400).unwrap(),
            ..test_fixtures::account_view()
        },
    )])
}

#[test]
fn typescript_route_hash_vector_is_materialized_before_state_commit() {
    let mut state = EntityStateSlice::empty(
        "0x2222222222222222222222222222222222222222222222222222222222222222",
        1_000,
    );
    apply_cross_jurisdiction_entity_txs(
        &mut state,
        &source_account_view(),
        &[prepare(route(None))],
        Some("source-user-signer"),
        &authority("source-user-signer"),
    )
    .expect("prepare");
    let committed = state
        .cross_jurisdiction_authorizations
        .as_ref()
        .and_then(|values| values.get("order-1"))
        .expect("committed authorization");
    let CanonicalValue::Object(fields) = committed else {
        panic!("route object");
    };
    let hash = fields
        .iter()
        .find_map(|(key, value)| (key == "routeHash").then_some(value));
    assert_eq!(
        hash,
        Some(&string(
            "0x64af903419431eedc0dcba34221c1f60cdb004beba15f258c50f4c9a96eb7538"
        ))
    );
    assert_eq!(
        format!(
            "0x{}",
            hex(&state
                .cross_jurisdiction_authorizations
                .as_ref()
                .expect("authorization map")
                .root_hash())
        ),
        "0xbc7346f0d9b1605bdd52b1879fe576bb58bc1bdde6bf7d415db24f39a38b2207"
    );
}

#[test]
fn cross_j_domain_override_preserves_typescript_authorization_and_rejects_substitution() {
    let signed_hash = "0x791d0fcfccc414f5d5d28d129fb1a0573243e72cfb5ca69829f92b4c3c081069";
    let mut supplied = route(Some(signed_hash));
    let CanonicalValue::Object(fields) = &mut supplied else {
        panic!("route object")
    };
    fields.push((
        "domain".into(),
        object(vec![
            (
                "sourceStackId",
                string("stack:999:0x9999999999999999999999999999999999999999"),
            ),
            (
                "targetStackId",
                string("stack:888:0x8888888888888888888888888888888888888888"),
            ),
        ]),
    ));
    let mut state = EntityStateSlice::empty(
        "0x2222222222222222222222222222222222222222222222222222222222222222",
        1_000,
    );
    // The source user's existing board authorizes this exact domain and both
    // leg jurisdictions. A hub cannot substitute the default domain under
    // the same hash, nor may canonicalization rewrite the signed domain.
    apply_cross_jurisdiction_entity_txs(
        &mut state,
        &source_account_view(),
        &[prepare(supplied.clone())],
        Some("source-user-signer"),
        &authority("source-user-signer"),
    )
    .expect("TS signed domain before state commit");
    let committed = state.cross_jurisdiction_authorizations.as_ref().unwrap();
    let before = committed.root_hash();
    let canonical = xln_rscore_engine::cross_j_route::canonical_route(&supplied).unwrap();
    assert_eq!(committed.get("order-1"), Some(&canonical));
    let refused = apply_cross_jurisdiction_entity_txs(
        &mut state,
        &BTreeMap::new(),
        &[prepare(route(Some(signed_hash)))],
        Some("source-user-signer"),
        &authority("source-user-signer"),
    )
    .expect("domain substitution under existing hash is answered");
    assert!(refused.outputs.is_empty());
    assert_eq!(
        state
            .cross_jurisdiction_authorizations
            .as_ref()
            .unwrap()
            .root_hash(),
        before
    );
}

#[test]
fn supplied_route_hash_mismatch_is_rejected_before_state_mutation() {
    let mut state = EntityStateSlice::empty(
        "0x2222222222222222222222222222222222222222222222222222222222222222",
        1_000,
    );
    let refused = apply_cross_jurisdiction_entity_txs(
        &mut state,
        &std::collections::BTreeMap::new(),
        &[prepare(route(Some(&format!("0x{}", "00".repeat(32)))))],
        Some("source-user-signer"),
        &authority("source-user-signer"),
    )
    .expect("mismatch is answered");
    assert!(refused.outputs.is_empty());
    assert!(state.cross_jurisdiction_authorizations.is_none());
}

#[test]
fn growing_collection_matches_typescript_leaf_admission_limits() {
    let mut collection = EntityCanonicalCollection::empty();
    let nested = object(vec![(
        "nested",
        CanonicalValue::Map(vec![(string("key"), string("value"))]),
    )]);
    let nested_error = collection
        .insert("nested".to_string(), nested)
        .expect_err("nested map");
    assert!(
        nested_error
            .to_string()
            .contains("ENTITY_COLLECTION_LEAF_NESTED_COLLECTION_FORBIDDEN")
    );
    let large_error = collection
        .insert("large".to_string(), string(&"x".repeat(10_001)))
        .expect_err("large leaf");
    assert!(
        large_error
            .to_string()
            .contains("ENTITY_COLLECTION_LEAF_TOO_LARGE")
    );
    assert!(collection.is_empty());
}

#[test]
fn malformed_domain_addresses_cannot_hash_as_absent_authorization() {
    for name in [
        "sourceEntityRegistryAddress",
        "targetEntityRegistryAddress",
        "sourceClauseEvaluatorAddress",
        "targetClauseEvaluatorAddress",
    ] {
        for value in [
            string("invalid"),
            string(""),
            CanonicalValue::Null,
            number(1),
        ] {
            let mut supplied = route(None);
            let CanonicalValue::Object(fields) = &mut supplied else {
                panic!("route")
            };
            fields.push(("domain".into(), object(vec![(name, value)])));
            assert_eq!(
                xln_rscore_engine::cross_j_route::canonical_route(&supplied)
                    .expect_err("malformed address"),
                "CROSS_J_DOMAIN_ADDRESS_INVALID"
            );
        }
    }
}

/// TS `toEntityId` refuses an Entity id that is not exactly `0x` and 64 lowercase hex digits.
/// Repairing one here would commit a route the other engine answers as invalid.
#[test]
fn route_entity_ids_are_refused_unless_already_canonical() {
    let id = format!("0x{}", "ab".repeat(32));
    let with = |leg: Option<&str>, name: &str, value: &str| {
        let mut supplied = route(None);
        let CanonicalValue::Object(fields) = &mut supplied else {
            panic!("route")
        };
        let mut fields = fields;
        if let Some(leg) = leg {
            let (_, CanonicalValue::Object(inner)) =
                fields.iter_mut().find(|(key, _)| key == leg).expect("leg")
            else {
                panic!("leg")
            };
            fields = inner;
        }
        fields.retain(|(key, _)| key != name);
        fields.push((name.into(), string(value)));
        xln_rscore_engine::cross_j_route::canonical_route(&supplied)
    };
    for (leg, name) in [
        (None, "makerEntityId"),
        (None, "hubEntityId"),
        (None, "bookOwnerEntityId"),
        (Some("source"), "entityId"),
        (Some("source"), "counterpartyEntityId"),
        (Some("target"), "entityId"),
        (Some("target"), "counterpartyEntityId"),
    ] {
        with(leg, name, &id).expect("canonical id");
        for value in [
            format!("\u{feff}{id}"),
            format!(" {id}"),
            format!("{id} "),
            id.to_uppercase().replace("0X", "0x"),
            id[..64].to_string(),
        ] {
            assert_eq!(
                with(leg, name, &value),
                Err(format!("FINTECH-SAFETY: Invalid EntityId format: {value}")),
                "{leg:?}.{name}"
            );
        }
    }
}

fn object_mut<'a>(value: &'a mut CanonicalValue, name: &str) -> &'a mut CanonicalValue {
    let CanonicalValue::Object(fields) = value else {
        panic!("object")
    };
    &mut fields.iter_mut().find(|(key, _)| key == name).unwrap().1
}

fn put(value: &mut CanonicalValue, name: &str, entry: CanonicalValue) {
    let CanonicalValue::Object(fields) = value else {
        panic!("object")
    };
    fields.retain(|(key, _)| key != name);
    fields.push((name.into(), entry));
}

/// Identity text is visible ASCII, so both engines trim and fold it alike. Same
/// cases and codes as `cross-j-domain-parity.test.ts`.
#[test]
fn route_identities_are_visible_ascii() {
    let check = xln_rscore_engine::cross_j_route::require_route_shape;
    let canonical =
        xln_rscore_engine::cross_j_route::canonical_route(&route(None)).expect("canonical");
    assert_eq!(check(&canonical), Ok(()));
    let code = |suffix: &str| Err(format!("CROSS_J_SWAP_OFFER_ROUTE_{suffix}"));
    for text in [
        " ",
        "\t",
        "\u{feff}",
        "\u{85}",
        " value",
        "value ",
        "value\u{feff}",
        "va lue",
        "\u{c9}",
        "\u{212a}",
    ] {
        for name in [
            "orderId",
            "makerEntityId",
            "hubEntityId",
            "bookOwnerEntityId",
            "venueId",
            "sourceSignerId",
            "sourceHubSignerId",
            "targetHubSignerId",
            "targetSignerId",
            "bookHubSignerId",
            "routeHash",
        ] {
            let mut supplied = canonical.clone();
            put(&mut supplied, name, string(text));
            assert_eq!(check(&supplied), code(name));
        }
        for name in [
            "sourceStackId",
            "targetStackId",
            "sourceAssetRef",
            "targetAssetRef",
            "sourceEntityRegistryAddress",
            "targetEntityRegistryAddress",
            "sourceClauseEvaluatorAddress",
            "targetClauseEvaluatorAddress",
        ] {
            let mut supplied = canonical.clone();
            put(object_mut(&mut supplied, "domain"), name, string(text));
            assert_eq!(check(&supplied), code(&format!("DOMAIN_{name}")));
        }
        let mut supplied = canonical.clone();
        put(
            object_mut(&mut supplied, "source"),
            "jurisdiction",
            string(text),
        );
        assert_eq!(check(&supplied), code("SOURCE_JURISDICTION"));
    }
    let expiry = object_mut(&mut canonical.clone(), "expiresAt").clone();
    let mut supplied = canonical.clone();
    put(
        &mut supplied,
        "expiresAt",
        CanonicalValue::Number(
            xln_rscore_protocol::CanonicalNumber::try_from_u64(1).expect("number"),
        ),
    );
    assert_eq!(check(&supplied), code("TIME_EXPIRES"));
    put(&mut supplied, "expiresAt", expiry);
    assert_eq!(check(&supplied), Ok(()));
}

/// TypeScript trims U+FEFF from a jurisdiction and keeps U+0085, which then is no stack.
#[test]
fn route_jurisdictions_trim_the_ecmascript_set() {
    let hash = |prefix: &str| {
        let mut supplied = route(None);
        let CanonicalValue::Object(fields) = &mut supplied else {
            panic!("route")
        };
        let (_, CanonicalValue::Object(target)) =
            fields.iter_mut().find(|(key, _)| key == "target").unwrap()
        else {
            panic!("target")
        };
        let (_, CanonicalValue::String(jurisdiction)) = target
            .iter_mut()
            .find(|(key, _)| key == "jurisdiction")
            .unwrap()
        else {
            panic!("jurisdiction")
        };
        jurisdiction.insert_str(0, prefix);
        let canonical = xln_rscore_engine::cross_j_route::canonical_route(&supplied)?;
        xln_rscore_engine::cross_j_route::route_hash(&canonical)
    };
    assert_eq!(hash("\u{feff}"), hash(""));
    assert!(hash("\u{85}").is_err());
}

/// Same cases and codes as `cross-j-domain-parity.test.ts`.
#[test]
fn an_intent_states_opening_terms_only() {
    let check = xln_rscore_engine::cross_j_route::require_route_shape;
    let canonical =
        xln_rscore_engine::cross_j_route::canonical_route(&route(None)).expect("canonical");
    let code = |suffix: &str| Err(format!("CROSS_J_SWAP_OFFER_ROUTE_{suffix}"));
    let one = || {
        CanonicalValue::Number(
            xln_rscore_protocol::CanonicalNumber::try_from_u64(1).expect("number"),
        )
    };
    let amount = || CanonicalValue::BigInt(1.into());
    let object = |fields: Vec<(&str, CanonicalValue)>| {
        CanonicalValue::Object(
            fields
                .into_iter()
                .map(|(key, value)| (key.to_string(), value))
                .collect(),
        )
    };
    let close_proof = |ratio: u64| {
        object(vec![
            ("orderId", string("order-1")),
            ("routeHash", string("0x01")),
            ("sourcePullId", string("0x01")),
            ("targetPullId", string("0x01")),
            (
                "fillRatio",
                CanonicalValue::Number(
                    xln_rscore_protocol::CanonicalNumber::try_from_u64(ratio).expect("number"),
                ),
            ),
            ("cumulativeSourceAmount", amount()),
            ("cumulativeTargetAmount", amount()),
            ("binaryHash", string("0x01")),
            ("closeMode", string("pure_cancel")),
        ])
    };
    let record = || object(vec![("fillRatio", one()), ("revealedAt", one())]);
    let reveal = || {
        object(vec![
            ("fillRatio", one()),
            ("fullSecret", string("0x01")),
            ("reveals", CanonicalValue::Array(vec![string("0x01"); 4])),
        ])
    };
    for (name, value) in [
        ("fillSeq", one()),
        ("cumulativeFillRatio", one()),
        ("fillNumerator", amount()),
        ("fillDenominator", amount()),
        ("filledSourceAmount", amount()),
        ("filledTargetAmount", amount()),
        ("executionSourceAmount", amount()),
        ("executionTargetAmount", amount()),
        ("claimedRatio", one()),
        ("sourceClaimed", amount()),
        ("targetClaimed", amount()),
        ("sourceCloseProof", close_proof(1)),
        ("targetCloseProof", close_proof(1)),
        ("pendingClearRequestedAt", one()),
        ("sourceRegistryFillRatio", one()),
        ("targetRegistryFillRatio", one()),
        ("sourceRegistryRecord", record()),
        ("targetRegistryRecord", record()),
        ("pendingSourceRegistryReveal", reveal()),
        ("pendingTargetRegistryReveal", reveal()),
        ("settledAt", one()),
    ] {
        let mut supplied = canonical.clone();
        put(&mut supplied, name, value);
        assert_eq!(check(&supplied), code(&format!("INTENT_{name}")));
        put(&mut supplied, "status", string("settled"));
        assert_eq!(check(&supplied), Ok(()));
    }
    let mut settled = canonical.clone();
    put(&mut settled, "status", string("settled"));
    put(&mut settled, "sourceCloseProof", close_proof(65_535));
    assert_eq!(check(&settled), Ok(()));
    put(&mut settled, "sourceCloseProof", close_proof(65_536));
    assert_eq!(check(&settled), code("SOURCE_CLOSE_RATIO"));

    let address = format!("0x{}", "ab".repeat(20));
    let leg = |jurisdiction: String| {
        let mut supplied = canonical.clone();
        put(
            object_mut(&mut supplied, "source"),
            "jurisdiction",
            string(&jurisdiction),
        );
        check(&supplied)
    };
    assert_eq!(leg(format!("stack:1:{address}")), Ok(()));
    assert_eq!(leg(format!("stack:9007199254740991:{address}")), Ok(()));
    for jurisdiction in [
        "foo".to_string(),
        "stack:1".into(),
        format!("stack:0:{address}"),
        format!("stack:01:{address}"),
        format!("stack:+1:{address}"),
        format!("stack::{address}"),
        format!("STACK:1:{address}"),
        format!("stack:1:0x{}", "AB".repeat(20)),
        format!("stack:9007199254740992:{address}"),
        format!("stack:1:{address}0"),
    ] {
        assert_eq!(leg(jurisdiction), code("SOURCE_JURISDICTION"));
    }
}
