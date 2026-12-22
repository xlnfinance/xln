use num_bigint::BigInt;
use xln_rscore_engine::{
    AccountConsensus, AccountDisputeConfig, AccountDomain, AccountExecutionContext,
    AccountIdentity, AccountOutput, AccountRejection, AccountReplica, AccountSettledEvent,
    AccountState, AccountTx, AccountVerdict, DepositoryAddress, EntityId, JEventClaimTx,
    JEventMetadata, JurisdictionEvent, PendingJClaim, SequentialAccountEngine, Side, TokenId,
    ValidationRejection, WatchSeed, canonical_claim_tx, canonical_events_hash, canonical_tx_digest,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

fn entity(byte: u8) -> EntityId {
    EntityId::parse(&format!("0x{}", format!("{byte:02x}").repeat(32))).expect("entity")
}

fn bytes(byte: u8) -> [u8; 32] {
    [byte; 32]
}

fn replica() -> AccountReplica {
    let domain = AccountDomain::new(
        31_337,
        DepositoryAddress::parse(&format!("0x{}", "44".repeat(20))).expect("depository"),
    )
    .expect("domain");
    let identity = AccountIdentity::new(
        domain,
        entity(0x11),
        entity(0x22),
        WatchSeed::parse(&format!("0x{}", "55".repeat(32))).expect("watch seed"),
    )
    .expect("identity");
    let state = AccountState::new(
        identity,
        AccountDisputeConfig::new(10, 10).expect("config"),
        Vec::new(),
    )
    .expect("state");
    AccountReplica::new(entity(0x11), state).expect("replica")
}

fn settled_event() -> JurisdictionEvent {
    JurisdictionEvent::AccountSettled(AccountSettledEvent {
        metadata: JEventMetadata::default(),
        left_entity: entity(0x11),
        right_entity: entity(0x22),
        token_id: TokenId::new(1).expect("token"),
        left_reserve: 0.into(),
        right_reserve: 0.into(),
        collateral: 125.into(),
        ondelta: 7.into(),
        nonce: 3,
    })
}

fn raw_claim(height: u64, event: JurisdictionEvent) -> JEventClaimTx {
    JEventClaimTx {
        j_height: height,
        j_block_hash: bytes(0x33),
        events: vec![event],
    }
}

fn claim(height: u64) -> JEventClaimTx {
    canonical_claim_tx(raw_claim(height, settled_event())).expect("canonical claim")
}

fn apply(replica: &AccountReplica, side: Side, tx: JEventClaimTx) -> AccountReplica {
    SequentialAccountEngine::apply(replica, side, &AccountTx::JEventClaim(tx))
        .expect("claim transition")
        .committed()
        .expect("claim accepted")
}

/// Custody observation updates a previously agreed asset; it cannot admit an
/// asset into the Account proof on behalf of the two signers.
fn with_asset() -> AccountReplica {
    SequentialAccountEngine::apply(
        &replica(),
        Side::Left,
        &AccountTx::AddDelta {
            token_id: TokenId::new(1).expect("token"),
        },
    )
    .expect("agreed asset")
    .committed()
    .expect("asset candidate")
}

fn heights(replica: &AccountReplica) -> Vec<u64> {
    let claims = replica.state().pending_j_claims().expect("claims");
    claims.into_iter().map(|(height, _)| height).collect()
}

fn roots(replica: &AccountReplica) -> (String, String) {
    let state = replica.state();
    (
        hex::encode(state.pending_j_claims_root()),
        hex::encode(state.payment_profile_account_state_root().expect("root")),
    )
}

#[test]
fn event_hash_and_frame_value_match_typescript_goldens() {
    let event = settled_event();
    assert_eq!(
        hex::encode(canonical_events_hash(std::slice::from_ref(&event)).expect("event hash")),
        "630c3e4cc86a379138b0b4ecfb47e612b205f8931faf405bd09f2d2fcedc9d03"
    );
    assert_eq!(
        hex::encode(canonical_tx_digest(&AccountTx::JEventClaim(claim(7))).expect("tx digest")),
        "9fe8e776080807aca5d80cfc3836b1b7ab229b09fea7c3d8d0abdec2b2ee1369"
    );
}

/// The same golden values are asserted by account-j-event-parity.test.ts.
#[test]
fn claims_retention_and_finality_commit_the_same_bytes_as_typescript() {
    let mut account = with_asset();
    for (height, side) in [(300, Side::Left), (2, Side::Right), (5, Side::Left)] {
        account = apply(&account, side, claim(height));
    }
    assert_eq!(heights(&account), [2, 5, 300]);
    assert_eq!(
        roots(&account),
        (
            "4a3eddaa05caf1c212130887fc86e762981d31d9bbc6fdd33494cecb4db4b5e8".into(),
            "93fb22fa94c7ac44d2520dcb74a1a90a6ce3eff92745de068e1999b93a245a1d".into()
        )
    );
    account = apply(&account, Side::Right, claim(5));
    assert_eq!(heights(&account), [300]);
    assert_eq!(
        roots(&account),
        (
            "d526ceb6ca073c5289a2da4902b207ef8fdb36b0cc5573a37a6e5ec5107d5092".into(),
            "724421d56768eff06b9b9b691fa86381a85596eed8119aa70c22d1212cc6b338".into()
        )
    );
}

#[test]
fn account_settled_is_pending_then_finalized_once() {
    let base = with_asset();
    let left = apply(&base, Side::Left, claim(7));
    assert_eq!(heights(&left), [7]);
    let transition =
        SequentialAccountEngine::apply(&left, Side::Right, &AccountTx::JEventClaim(claim(7)))
            .expect("right finality");
    assert!(matches!(
        transition.outputs(),
        [AccountOutput::AccountSettledFinalized {
            token_id,
            j_height: 7,
            collateral,
            ondelta,
        }] if token_id.get() == 1 && collateral == &BigInt::from(125) && ondelta == &BigInt::from(7)
    ));
    let final_state = transition.committed().expect("final candidate");
    assert!(heights(&final_state).is_empty());
    assert_eq!(final_state.state().last_finalized_j_height(), 7);
    assert_eq!(final_state.state().j_nonce(), 3);
    let delta = final_state
        .state()
        .delta(TokenId::new(1).expect("token"))
        .expect("settled delta");
    assert_eq!(delta.collateral(), &BigInt::from(125));
    assert_eq!(delta.ondelta(), &BigInt::from(7));
    assert!(heights(&base).is_empty());
}

#[test]
fn exact_retry_is_idempotent_and_conflict_is_atomic() {
    let pending = apply(&replica(), Side::Left, claim(7));
    let root = roots(&pending);
    let retry = apply(&pending, Side::Left, claim(7));
    assert_eq!(roots(&retry), root);

    let mut changed = settled_event();
    let JurisdictionEvent::AccountSettled(value) = &mut changed else {
        panic!("settled_event must return AccountSettled");
    };
    value.collateral = 126.into();
    let conflict = raw_claim(7, changed);
    let rejected = SequentialAccountEngine::apply(
        &pending,
        Side::Left,
        &AccountTx::JEventClaim(conflict.clone()),
    )
    .expect("same key with another event body is a typed rejection");
    assert_eq!(
        rejected.verdict(),
        &AccountVerdict::Rejected(AccountRejection::Validation(
            ValidationRejection::JEventClaimConflict {
                side: Side::Left,
                j_height: 7,
            },
        ))
    );
    assert!(rejected.committed().is_none());
    assert_eq!(roots(&pending), root);
    assert!(
        SequentialAccountEngine::apply(
            &pending,
            Side::Left,
            &AccountTx::AddDelta {
                token_id: TokenId::new(1).expect("token"),
            },
        )
        .expect("the Account remains usable after rejecting only the conflict")
        .committed()
        .is_some()
    );

    let mut account = AccountConsensus::new(pending);
    // FX-3 (proofs/fixes.md D4): a claim conflicting with committed evidence
    // is now rejected at admission itself — typed, per row, account unharmed —
    // instead of entering the queue and being dropped by a later proposal.
    let summary = account
        .admit_txs(vec![AccountTx::JEventClaim(conflict)], "jClaimConflict")
        .expect("conflicting observation is classified, never an abort");
    assert_eq!(summary.admitted, 0);
    assert_eq!(summary.rejections.len(), 1);
    assert_eq!(summary.rejections[0].index, 0);
    assert!(matches!(
        summary.rejections[0].rejection,
        AccountRejection::Validation(ValidationRejection::JEventClaimConflict {
            side: Side::Left,
            j_height: 7,
        })
    ));
    assert!(account.mempool().is_empty());
}

#[test]
fn unsigned_workspace_is_cleared_by_financial_finality() {
    let mut pending = apply(&replica(), Side::Left, claim(7));
    let workspace_tx = AccountTx::SettleTransition {
        data: CanonicalValue::Object(vec![
            ("kind".into(), CanonicalValue::String("upsert".into())),
            (
                "revision".into(),
                CanonicalValue::Number(CanonicalNumber::from_u16(1)),
            ),
            (
                "ops".into(),
                CanonicalValue::Array(vec![CanonicalValue::Object(vec![
                    ("type".into(), CanonicalValue::String("rawDiff".into())),
                    (
                        "tokenId".into(),
                        CanonicalValue::Number(CanonicalNumber::from_u16(1)),
                    ),
                    ("leftDiff".into(), CanonicalValue::BigInt(0.into())),
                    ("rightDiff".into(), CanonicalValue::BigInt(0.into())),
                    ("collateralDiff".into(), CanonicalValue::BigInt(0.into())),
                    ("ondeltaDiff".into(), CanonicalValue::BigInt(0.into())),
                ])]),
            ),
            ("executorIsLeft".into(), CanonicalValue::Bool(true)),
        ]),
    };
    pending = SequentialAccountEngine::apply_with_context(
        &pending,
        Side::Left,
        &workspace_tx,
        &AccountExecutionContext::new(1, 1, 7, 0, 7),
    )
    .expect("workspace transition")
    .committed()
    .expect("workspace candidate");
    let finalized = apply(&pending, Side::Right, claim(7));
    assert!(finalized.state().settlement_workspace().is_none());
    assert_eq!(finalized.state().j_nonce(), 3);
    assert_eq!(finalized.state().last_finalized_j_height(), 7);
}

#[test]
fn process_wire_event_vectors_have_exact_events_hashes() {
    let minimal = JurisdictionEvent::AccountSettled(AccountSettledEvent {
        metadata: JEventMetadata {
            block_number: Some(43),
            block_hash: Some(bytes(0xcc)),
            transaction_hash: Some(bytes(0xdd)),
            log_index: Some(1),
            event_index: None,
        },
        left_entity: entity(0xaa),
        right_entity: entity(0xbb),
        token_id: TokenId::new(1).expect("token"),
        left_reserve: 0.into(),
        right_reserve: BigInt::from(1_999_999_000_000_i64),
        collateral: 1_000_000.into(),
        ondelta: 0.into(),
        nonce: 0,
    });
    assert_eq!(
        hex::encode(canonical_events_hash(&[minimal]).expect("minimal hash")),
        "9d3d69db1a897eb444ebffc7f811dc5f582e8c8126be33803455ec0bf2eb9f9d"
    );
    let full = JurisdictionEvent::AccountSettled(AccountSettledEvent {
        metadata: JEventMetadata {
            block_number: Some(44),
            block_hash: Some(bytes(0xdd)),
            transaction_hash: Some(bytes(0xcc)),
            log_index: Some(2),
            event_index: Some(3),
        },
        left_entity: entity(0xaa),
        right_entity: entity(0xbb),
        token_id: TokenId::new(2).expect("token"),
        left_reserve: 7.into(),
        right_reserve: 9.into(),
        collateral: 11.into(),
        ondelta: (-13).into(),
        nonce: 5,
    });
    assert_eq!(
        hex::encode(canonical_events_hash(&[full]).expect("full hash")),
        "816e10ad7e0ae81d40f6559866680f4e9a24b016c8a9f69d0f6b7ecfd6a03204"
    );
}

#[test]
fn claim_order_does_not_change_the_root_and_finality_prunes_only_below_it() {
    let build = |heights: &[u64]| {
        heights.iter().fold(replica(), |account, height| {
            apply(&account, Side::Left, claim(*height))
        })
    };
    let ordered = build(&[2, 5, 9, 256, 257]);
    assert_eq!(roots(&ordered), roots(&build(&[257, 9, 2, 256, 5])));
    let finalized = apply(&ordered, Side::Right, claim(9));
    assert_eq!(heights(&finalized), [256, 257]);
    // A height at or below finality is stale, whatever it reports.
    let mut late = claim(9);
    late.j_block_hash = bytes(0x77);
    assert_eq!(
        roots(&apply(&finalized, Side::Left, late)),
        roots(&finalized)
    );
}

#[test]
fn claims_in_another_event_order_are_refused_alone() {
    let mut second = settled_event();
    let JurisdictionEvent::AccountSettled(value) = &mut second else {
        panic!("settled_event must return AccountSettled");
    };
    value.token_id = TokenId::new(2).expect("token");
    let mut events = canonical_claim_tx(JEventClaimTx {
        events: vec![settled_event(), second],
        ..raw_claim(7, settled_event())
    })
    .expect("canonical claim");
    events.events.reverse();
    let refused = SequentialAccountEngine::apply(
        &replica(),
        Side::Left,
        &AccountTx::JEventClaim(events.clone()),
    )
    .expect("typed rejection");
    assert_eq!(
        refused.verdict(),
        &AccountVerdict::Rejected(AccountRejection::Validation(
            ValidationRejection::JEventClaimNotCanonical { j_height: 7 },
        ))
    );
    // The local queue takes the one spelling, so our own frame never carries another.
    let mut account = AccountConsensus::new(replica());
    account
        .admit_txs(vec![AccountTx::JEventClaim(events.clone())], "jClaimOrder")
        .expect("admitted");
    events.events.reverse();
    assert_eq!(account.mempool(), [AccountTx::JEventClaim(events)]);
}

#[test]
fn a_corrupt_stored_claim_is_refused() {
    let account = apply(&replica(), Side::Left, claim(7));
    let stored = account.state().pending_j_claims().expect("claims");
    let (_, row) = stored[0].clone();
    let restore = |entries: Vec<(u64, PendingJClaim)>| {
        let mut state = replica().state().clone();
        state
            .restore_pending_j_claims(entries)
            .map(|()| state.pending_j_claims_root())
    };
    assert_eq!(
        restore(stored).expect("exact store"),
        account.state().pending_j_claims_root()
    );
    for (entries, reason) in [
        (vec![(0, row.clone())], "STORED_HEIGHT_INVALID:0"),
        (
            vec![(1 << 53, row.clone())],
            "STORED_HEIGHT_INVALID:9007199254740992",
        ),
        (vec![(7, row.clone()), (7, row)], "STORED_DUPLICATE:7"),
    ] {
        let error = restore(entries).expect_err("corrupt store").to_string();
        assert!(error.contains(reason), "{error}");
    }
}
