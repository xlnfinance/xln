//! Two replicas of one account, driven only by the Rust engine: each side
//! holds its own mempool, builds and signs its own frames, and verifies the
//! other's before committing.

#[path = "account_consensus/board_refresh.rs"]
mod board_refresh;
#[path = "account_consensus/credit_policy.rs"]
mod credit_policy;
#[path = "account_consensus/private_fields.rs"]
mod private_fields;
#[path = "account_consensus/refused_frame.rs"]
mod refused_frame;
#[path = "account_consensus/settlement_tie.rs"]
mod settlement_tie;

#[cfg(test)]
mod notice_backdate {
    use super::*;
    use xln_rscore_engine::{
        AccountExecutionContext, AccountVerdict, SequentialAccountEngine, Side,
    };

    fn policy(version: u64, fee: i64, notice: u64) -> AccountTx {
        AccountTx::RebalancePolicy {
            token_id: 1,
            policy_version: version,
            base_fee: fee.into(),
            liquidity_fee_bps: 10.into(),
            gas_fee: 1.into(),
            notice_period_seconds: Some(notice),
        }
    }

    fn proposed(party: &mut Party, txs: Vec<AccountTx>, timestamp: u64) -> Box<ProposedFrame> {
        party.account.admit_txs(txs, "notice-regression").unwrap();
        let ProposalOutcome::Proposed(frame) =
            propose_account_frame(&mut party.account, &party.identity, timestamp, 7, &market())
                .unwrap()
        else {
            panic!("expected notice proposal")
        };
        frame
    }

    #[test]
    fn delayed_adverse_announcement_preserves_full_receiver_notice() {
        for announced_at in [10_000, 70_000] {
            let (mut left, mut right) = parties();
            commit_txs_bilaterally(
                &mut left,
                &mut right,
                vec![policy(1, 10, 2)],
                1000,
                true,
                false,
            );
            let frame = proposed(&mut left, vec![policy(2, 30, 2)], announced_at);
            let received_at = announced_at + xln_rscore_engine::ACCOUNT_NETWORK_ALLOWANCE_MS;
            let before = right.account.clone();
            let receive = |account: &mut AccountConsensus, timestamp| {
                apply_incoming_frame(
                    account,
                    &right.identity,
                    left.identity.entity_id(),
                    ReceiverClock {
                        entity_timestamp: timestamp,
                        ..CLOCK
                    },
                    incoming_of(&frame.frame, frame.state_hash, frame.hanko.clone()),
                    &market(),
                )
                .unwrap()
            };
            let result = receive(&mut right.account, received_at);
            assert!(
                matches!(result, IncomingOutcome::Committed { .. }),
                "{result:?}"
            );
            let mut late = before;
            let result = receive(&mut late, received_at + 1);
            assert!(
                matches!(result, IncomingOutcome::Rejected { ref reason }
                if reason.contains("REBALANCE_POLICY_NOTICE_TOO_SHORT")),
                "{result:?}"
            );
            let token = TokenId::new(1).unwrap();
            assert_eq!(
                right
                    .account
                    .replica()
                    .state()
                    .rebalance_policy(token)
                    .unwrap()
                    .side(Side::Left)
                    .unwrap()
                    .effective_at(),
                received_at + 2000
            );
            for (timestamp, version, fee) in [
                (received_at + 1, 1, 21),
                (received_at + 1999, 1, 21),
                (received_at + 2000, 2, 41),
            ] {
                let tx = AccountTx::RequestCollateral {
                    token_id: token,
                    amount: 10_000.into(),
                    fee_token_id: Some(token),
                    fee_amount: fee.into(),
                    policy_version: version,
                };
                let result = SequentialAccountEngine::apply_with_context(
                    right.account.replica(),
                    Side::Right,
                    &tx,
                    &AccountExecutionContext::new(timestamp, timestamp, 0, 0, 0),
                )
                .unwrap();
                assert!(
                    matches!(result.verdict(), AccountVerdict::Applied),
                    "{:?}",
                    result.verdict()
                );
            }
        }
    }

    #[test]
    fn auto_rebalance_crossing_effective_at_uses_application_frame_terms() {
        let (mut user, mut hub) = parties_with_collateral(0);
        let start = CLOCK.entity_timestamp;
        for (version, fee, timestamp) in [(1, 1, start - 1000), (2, 2, start)] {
            commit_txs_bilaterally(
                &mut hub,
                &mut user,
                vec![AccountTx::RebalancePolicy {
                    token_id: 1,
                    policy_version: version,
                    base_fee: fee.into(),
                    gas_fee: 0.into(),
                    liquidity_fee_bps: 0.into(),
                    notice_period_seconds: Some(2),
                }],
                timestamp,
                true,
                false,
            );
        }
        let token = TokenId::new(1).unwrap();
        let effective_at = user
            .account
            .replica()
            .state()
            .rebalance_policy(token)
            .unwrap()
            .side(Side::Right)
            .unwrap()
            .effective_at();
        user.account
            .set_rebalance_shadow_policy(
                token,
                CanonicalValue::Object(vec![
                    (
                        "r2cRequestSoftLimit".into(),
                        CanonicalValue::BigInt(500.into()),
                    ),
                    ("hardLimit".into(), CanonicalValue::BigInt(10_000.into())),
                    (
                        "maxAcceptableFee".into(),
                        CanonicalValue::BigInt(100.into()),
                    ),
                ]),
            )
            .unwrap();
        let tx = payment(&hub.entity_id, &user.entity_id, 500);
        let frame = proposed(&mut hub, vec![tx], effective_at - 1);
        let result = apply_incoming_frame_for_role(
            &mut user.account,
            &user.identity,
            hub.identity.entity_id(),
            ReceiverClock {
                entity_timestamp: effective_at,
                ..CLOCK
            },
            incoming_of(&frame.frame, frame.state_hash, frame.hanko.clone()),
            &market(),
            false,
        )
        .unwrap();
        assert!(
            matches!(result, IncomingOutcome::Committed { .. }),
            "{result:?}"
        );
        assert!(
            matches!(user.account.mempool(), [AccountTx::RequestCollateral {
            policy_version: 2, fee_amount, ..
        }] if fee_amount == &BigInt::from(2)),
            "{:?}",
            user.account.mempool()
        );
        let ProposalOutcome::Proposed(request) = propose_account_frame(
            &mut user.account,
            &user.identity,
            effective_at,
            7,
            &market(),
        )
        .unwrap() else {
            panic!("auto rebalance stuck across activation");
        };
        assert!(request.dropped.is_empty());
    }

    #[test]
    fn honest_notice_accepts_receiver_ahead_through_network_allowance() {
        for ahead in [
            1,
            xln_rscore_engine::ACCOUNT_NETWORK_ALLOWANCE_MS,
            xln_rscore_engine::ACCOUNT_NETWORK_ALLOWANCE_MS + 1,
        ] {
            let (mut left, mut right) = parties();
            let start = CLOCK.entity_timestamp;
            commit_txs_bilaterally(
                &mut left,
                &mut right,
                vec![policy(1, 10, 2)],
                start,
                true,
                false,
            );
            let frame = proposed(&mut left, vec![policy(2, 30, 2)], start);
            let result = apply_incoming_frame(
                &mut right.account,
                &right.identity,
                left.identity.entity_id(),
                ReceiverClock {
                    entity_timestamp: start + ahead,
                    ..CLOCK
                },
                incoming_of(&frame.frame, frame.state_hash, frame.hanko.clone()),
                &market(),
            )
            .unwrap();
            if ahead <= xln_rscore_engine::ACCOUNT_NETWORK_ALLOWANCE_MS {
                assert!(
                    matches!(result, IncomingOutcome::Committed { .. }),
                    "ahead={ahead}: {result:?}"
                );
            } else {
                assert!(
                    matches!(result, IncomingOutcome::Rejected { ref reason }
                    if reason.contains("REBALANCE_POLICY_NOTICE_TOO_SHORT")),
                    "{result:?}"
                );
            }
        }
    }

    #[test]
    fn future_frame_cannot_activate_either_policy_early_even_without_policy_tx() {
        for policy_is_left in [true, false] {
            for replacement in [true, false] {
                for same_side in [true, false] {
                    if replacement && !same_side {
                        continue;
                    }
                    let (mut left, mut right) = parties();
                    let start = CLOCK.entity_timestamp;
                    let (hub, customer) = if policy_is_left {
                        (&mut left, &mut right)
                    } else {
                        (&mut right, &mut left)
                    };
                    commit_txs_bilaterally(
                        hub,
                        customer,
                        vec![policy(1, 10, 2)],
                        start - 9000,
                        true,
                        false,
                    );
                    commit_txs_bilaterally(
                        hub,
                        customer,
                        vec![policy(2, 30, 2)],
                        start,
                        true,
                        false,
                    );
                    let (proposer, receiver) = if same_side {
                        (hub, customer)
                    } else {
                        (customer, hub)
                    };
                    let tx = if replacement {
                        policy(3, 20, 2)
                    } else {
                        payment(&proposer.entity_id, &receiver.entity_id, 1)
                    };
                    let frame = proposed(proposer, vec![tx], start + 32_000);
                    let before = receiver.account.entity_account_leaf().unwrap();
                    for restart in [false, true] {
                        if restart {
                            receiver.account = AccountConsensus::restore_from_checkpoint(
                                receiver.account.replica().clone(),
                                receiver.account.consensus_snapshot(),
                                &market(),
                            )
                            .unwrap();
                        }
                        let result = apply_incoming_frame(
                            &mut receiver.account,
                            &receiver.identity,
                            proposer.identity.entity_id(),
                            ReceiverClock {
                                entity_timestamp: start + 30_001,
                                ..CLOCK
                            },
                            incoming_of(&frame.frame, frame.state_hash, frame.hanko.clone()),
                            &market(),
                        )
                        .unwrap();
                        assert!(
                            matches!(result, IncomingOutcome::Rejected { ref reason }
                            if reason.contains("REBALANCE_POLICY_ACTIVATION_BEFORE_RECEIVER")),
                            "{result:?}"
                        );
                        assert_eq!(receiver.account.entity_account_leaf().unwrap(), before);
                    }
                    let incoming =
                        || incoming_of(&frame.frame, frame.state_hash, frame.hanko.clone());
                    let result = apply_incoming_frame(
                        &mut receiver.account,
                        &receiver.identity,
                        proposer.identity.entity_id(),
                        ReceiverClock {
                            entity_timestamp: start + 32_000,
                            ..CLOCK
                        },
                        incoming(),
                        &market(),
                    )
                    .unwrap();
                    assert!(
                        matches!(result, IncomingOutcome::Committed { .. }),
                        "{result:?}"
                    );
                    let root = receiver.account.entity_account_leaf().unwrap();
                    // A certified duplicate must bypass the new-frame activation guard.
                    let retry = apply_incoming_frame(
                        &mut receiver.account,
                        &receiver.identity,
                        proposer.identity.entity_id(),
                        ReceiverClock {
                            entity_timestamp: start + 30_001,
                            ..CLOCK
                        },
                        incoming(),
                        &market(),
                    )
                    .unwrap();
                    assert!(
                        matches!(retry, IncomingOutcome::Duplicate { .. }),
                        "{retry:?}"
                    );
                    assert_eq!(receiver.account.entity_account_leaf().unwrap(), root);
                }
            }
        }
    }

    #[test]
    fn newer_policy_rejects_backdated_timestamp_but_exact_retry_is_idempotent() {
        let (left, _) = parties();
        let context = |timestamp| AccountExecutionContext::new(timestamp, timestamp, 0, 0, 0);
        let initial = SequentialAccountEngine::apply_with_context(
            left.account.replica(),
            Side::Left,
            &policy(1, 10, 2),
            &context(10_000),
        )
        .unwrap()
        .committed()
        .unwrap();
        let root = initial
            .state()
            .payment_profile_account_state_root()
            .unwrap();
        for fee in [10, 30, 5] {
            let result = SequentialAccountEngine::apply_with_context(
                &initial,
                Side::Left,
                &policy(2, fee, 2),
                &context(1000),
            )
            .unwrap();
            assert!(
                matches!(result.verdict(), AccountVerdict::Rejected(_)),
                "backdated fee={fee} accepted"
            );
            assert!(
                format!("{:?}", result.verdict()).contains("REBALANCE_POLICY_TIMESTAMP_REGRESSION")
            );
            assert!(result.candidate().is_none());
            assert_eq!(
                initial
                    .state()
                    .payment_profile_account_state_root()
                    .unwrap(),
                root
            );
        }
        let retry = SequentialAccountEngine::apply_with_context(
            &initial,
            Side::Left,
            &policy(1, 10, 2),
            &context(1000),
        )
        .unwrap()
        .committed()
        .unwrap();
        assert_eq!(
            retry.state().payment_profile_account_state_root().unwrap(),
            root
        );
    }

    #[test]
    fn idle_receiver_rejects_stale_adverse_notice_replays_rejection_and_reuses_certified_ack() {
        let (mut left, mut right) = parties();
        let start = CLOCK.entity_timestamp;
        commit_txs_bilaterally(
            &mut left,
            &mut right,
            vec![policy(1, 10, 2)],
            start,
            true,
            false,
        );
        let proposer_checkpoint = (
            left.account.replica().clone(),
            left.account.consensus_snapshot(),
        );
        let frame = proposed(&mut left, vec![policy(2, 30, 2)], start + 1000);
        let clock = ReceiverClock {
            entity_timestamp: start + 40_001,
            ..CLOCK
        };
        let before = right.account.entity_account_leaf().unwrap();
        for restart in [false, true] {
            if restart {
                right.account = AccountConsensus::restore_from_checkpoint(
                    right.account.replica().clone(),
                    right.account.consensus_snapshot(),
                    &market(),
                )
                .expect("restore after rejection");
            }
            let result = apply_incoming_frame(
                &mut right.account,
                &right.identity,
                left.identity.entity_id(),
                clock,
                incoming_of(&frame.frame, frame.state_hash, frame.hanko.clone()),
                &market(),
            )
            .unwrap();
            assert!(
                matches!(result, IncomingOutcome::Rejected { ref reason }
                if reason.contains("REBALANCE_POLICY_NOTICE_TOO_SHORT")),
                "{result:?}"
            );
            assert_eq!(right.account.entity_account_leaf().unwrap(), before);
        }
        left.account = AccountConsensus::restore_from_checkpoint(
            proposer_checkpoint.0,
            proposer_checkpoint.1,
            &market(),
        )
        .unwrap();
        let fresh = proposed(&mut left, vec![policy(2, 30, 2)], clock.entity_timestamp);
        let incoming = || incoming_of(&fresh.frame, fresh.state_hash, fresh.hanko.clone());
        let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame(
            &mut right.account,
            &right.identity,
            left.identity.entity_id(),
            clock,
            incoming(),
            &market(),
        )
        .unwrap() else {
            panic!("fresh proposal must commit")
        };
        let root = right
            .account
            .replica()
            .state()
            .payment_profile_account_state_root()
            .unwrap();
        right.account = AccountConsensus::restore_from_checkpoint(
            right.account.replica().clone(),
            right.account.consensus_snapshot(),
            &market(),
        )
        .unwrap();
        let retry = apply_incoming_frame(
            &mut right.account,
            &right.identity,
            left.identity.entity_id(),
            ReceiverClock {
                entity_timestamp: start + 99_000,
                ..CLOCK
            },
            incoming(),
            &market(),
        )
        .unwrap();
        assert!(
            matches!(retry, IncomingOutcome::Duplicate { ack_hanko: ref cached, .. } if cached == &ack_hanko)
        );
        assert_eq!(
            right
                .account
                .replica()
                .state()
                .payment_profile_account_state_root()
                .unwrap(),
            root
        );
    }

    #[test]
    fn receiver_scans_ordered_policy_changes_and_notice_reductions() {
        let (mut left, mut right) = parties();
        let start = CLOCK.entity_timestamp;
        commit_txs_bilaterally(
            &mut left,
            &mut right,
            vec![policy(1, 10, 30)],
            start,
            true,
            false,
        );
        let frame = proposed(
            &mut left,
            vec![policy(2, 5, 30), policy(3, 5, 1)],
            start + 1000,
        );
        let result = apply_incoming_frame(
            &mut right.account,
            &right.identity,
            left.identity.entity_id(),
            ReceiverClock {
                entity_timestamp: start + 40_001,
                ..CLOCK
            },
            incoming_of(&frame.frame, frame.state_hash, frame.hanko.clone()),
            &market(),
        )
        .unwrap();
        assert!(
            matches!(result, IncomingOutcome::Rejected { ref reason }
            if reason.contains("REBALANCE_POLICY_NOTICE_TOO_SHORT") && reason.contains("version=3")),
            "{result:?}"
        );
    }
}

use num_bigint::BigInt;
use xln_rscore_engine::{
    ACCOUNT_MEMPOOL_SIZE, AccountConsensus, AccountDisputeConfig, AccountDisputeFinality,
    AccountDomain, AccountEnvelope, AccountIdentity, AccountInputEnvelope, AccountOutput,
    AccountProposalSelection, AccountReplica, AccountSettledEvent, AccountState, AccountStateSeed,
    AccountTx, AckFrameOutcome, AckOutcome, BoardDelays, BoardHankoRefreshInput, CanonicalValue,
    CertifiedBoardAuthority, CounterpartyDispute, DeliveryMode, Delta, DepositoryAddress,
    DisputeDraft, EntityId, IncomingAck, IncomingFrame, IncomingOutcome, JEventClaimTx,
    JEventMetadata, JurisdictionEvent, ProposalOutcome, ProposedFrame, ReceiverClock,
    RolledBackProposal, SettlementHankoDraft, SigningIdentity, StandaloneInputOutcome, StateError,
    TokenId, WatchSeed, apply_board_hanko_refresh, apply_incoming_ack as apply_exact_incoming_ack,
    apply_incoming_frame as apply_exact_incoming_frame, apply_standalone_dispute,
    canonical_tx_value, dispute_proof_hash, propose_account_frame,
    propose_account_frame_with_selection,
};
use xln_rscore_hanko::{
    BoardMember, SemanticClaim, build_single_signer_hanko, hash_hanko_board_claim,
};

/// The receiver's own clock, at the same moment the frames below are proposed.
const CLOCK: ReceiverClock = ReceiverClock {
    entity_timestamp: 1_700_000_000_010,
    finalized_j_height: 7,
};

const SEED: &str = "0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";

struct Party {
    account: AccountConsensus,
    identity: SigningIdentity,
    entity_id: EntityId,
}

fn entity_hex(bytes: &[u8; 32]) -> String {
    use std::fmt::Write as _;
    let mut output = String::with_capacity(66);
    output.push_str("0x");
    for byte in bytes {
        let _ = write!(output, "{byte:02x}");
    }
    output
}

fn account_state(left: &EntityId, right: &EntityId, collateral: i64) -> AccountState {
    account_state_with_workspace(left, right, collateral, None)
}

fn account_state_with_workspace(
    left: &EntityId,
    right: &EntityId,
    collateral: i64,
    settlement_workspace: Option<CanonicalValue>,
) -> AccountState {
    let domain = AccountDomain::new(
        31_337,
        DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("depository"),
    )
    .expect("domain");
    let identity = AccountIdentity::new(
        domain,
        left.clone(),
        right.clone(),
        WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
    )
    .expect("identity");
    let delta = Delta::new(
        TokenId::new(1).expect("token"),
        BigInt::from(collateral),
        BigInt::from(0),
        BigInt::from(0),
        BigInt::from(500_000),
        BigInt::from(500_000),
        BigInt::from(0),
        BigInt::from(0),
        BigInt::from(0),
        BigInt::from(0),
    )
    .expect("delta");
    AccountState::restore_full(AccountStateSeed {
        identity,
        dispute_config: AccountDisputeConfig::new(10, 10).expect("dispute config"),
        deltas: vec![delta],
        locks: Vec::new(),
        j_nonce: 0,
        last_finalized_j_height: 0,
        carried: Default::default(),
        rebalance_fee_policies: Vec::new(),
        swap_offers: Vec::new(),
        lending_intents: Vec::new(),
        pulls: Vec::new(),
        settlement_workspace,
    })
    .expect("state")
}

/// Both parties are lazy single-signer entities, so each verifies the other's
/// Hanko from the frame alone.
fn parties() -> (Party, Party) {
    parties_with_transformer(None)
}

fn parties_with_transformer(clause_evaluator: Option<[u8; 20]>) -> (Party, Party) {
    parties_with_collateral_and_transformer(1_000_000, clause_evaluator, false, None)
}

fn parties_with_collateral(collateral: i64) -> (Party, Party) {
    parties_with_collateral_and_transformer(collateral, None, true, None)
}

/// Both parties already hold a settlement workspace that Left has signed.
fn parties_with_signed_workspace() -> (Party, Party) {
    let workspace = CanonicalValue::Object(vec![
        (
            "workspaceHash".into(),
            CanonicalValue::String(format!("0x{}", "ab".repeat(32))),
        ),
        ("ops".into(), CanonicalValue::Array(Vec::new())),
        ("lastModifiedByLeft".into(), CanonicalValue::Bool(true)),
        (
            "status".into(),
            CanonicalValue::String("awaiting_counterparty".into()),
        ),
        (
            "revision".into(),
            CanonicalValue::Number(xln_rscore_protocol::CanonicalNumber::from_u16(1)),
        ),
        (
            "createdAt".into(),
            CanonicalValue::Number(xln_rscore_protocol::CanonicalNumber::from_u16(1)),
        ),
        (
            "lastUpdatedAt".into(),
            CanonicalValue::Number(xln_rscore_protocol::CanonicalNumber::from_u16(1)),
        ),
        ("executorIsLeft".into(), CanonicalValue::Bool(true)),
        ("leftHanko".into(), CanonicalValue::String("0x01".into())),
    ]);
    parties_with_collateral_and_transformer(1_000_000, None, false, Some(workspace))
}

fn parties_with_collateral_and_transformer(
    collateral: i64,
    clause_evaluator: Option<[u8; 20]>,
    with_rebalance_shadow: bool,
    settlement_workspace: Option<CanonicalValue>,
) -> (Party, Party) {
    let first = SigningIdentity::lazy_from_seed(SEED, "1", 1, 1, BoardDelays::default())
        .expect("identity 1");
    let second = SigningIdentity::lazy_from_seed(SEED, "2", 1, 1, BoardDelays::default())
        .expect("identity 2");
    let first_entity = EntityId::parse(&entity_hex(first.entity_id())).expect("entity 1");
    let second_entity = EntityId::parse(&entity_hex(second.entity_id())).expect("entity 2");
    let (left_entity, right_entity, left_identity, right_identity) =
        if first_entity.to_string() < second_entity.to_string() {
            (first_entity, second_entity, first, second)
        } else {
            (second_entity, first_entity, second, first)
        };
    let state = account_state_with_workspace(
        &left_entity,
        &right_entity,
        collateral,
        settlement_workspace,
    );
    let mut left_replica =
        AccountReplica::new(left_entity.clone(), state.clone()).expect("left replica");
    let mut right_replica =
        AccountReplica::new(right_entity.clone(), state).expect("right replica");
    if with_rebalance_shadow {
        let empty = format!("0x{}", hex::encode(xln_rscore_protocol::EMPTY_RADIX_ROOT));
        let envelope = || {
            AccountEnvelope::new(
                vec![(
                    "shadow".into(),
                    CanonicalValue::Object(vec![(
                        "rebalance".into(),
                        CanonicalValue::Object(vec![
                            ("policyRoot".into(), CanonicalValue::String(empty.clone())),
                            (
                                "submittedAtByTokenRoot".into(),
                                CanonicalValue::String(empty.clone()),
                            ),
                        ]),
                    )]),
                )],
                Vec::new(),
            )
            .expect("rebalance envelope")
        };
        left_replica.set_envelope(envelope());
        right_replica.set_envelope(envelope());
    }
    if let Some(clause_evaluator) = clause_evaluator {
        left_replica.set_clause_evaluator(clause_evaluator);
        right_replica.set_clause_evaluator(clause_evaluator);
    }
    let left = Party {
        account: AccountConsensus::new(left_replica),
        identity: left_identity,
        entity_id: left_entity,
    };
    let right = Party {
        account: AccountConsensus::new(right_replica),
        identity: right_identity,
        entity_id: right_entity,
    };
    (left, right)
}

fn payment(from: &EntityId, to: &EntityId, amount: i64) -> AccountTx {
    AccountTx::DirectPayment {
        token_id: TokenId::new(1).expect("token"),
        amount: BigInt::from(amount),
        forward_amount: None,
        route: vec![to.to_string()],
        description: None,
        from_entity_id: from.to_string(),
        to_entity_id: to.to_string(),
        delivery_mode: DeliveryMode::Direct,
        trusted_gateway_entity_id: None,
    }
}

fn swap_resolve_evidence() -> AccountTx {
    AccountTx::SwapResolve {
        offer_id: "evidence-offer".into(),
        give_token_id: 1,
        want_token_id: 2,
        expected_resting_give_amount: BigInt::from(1),
        give_amount: BigInt::from(0),
        want_amount: BigInt::from(0),
        fee_amount: BigInt::from(0),
        cancel_remainder: true,
        comment: None,
    }
}

fn cross_pull_close_evidence() -> AccountTx {
    AccountTx::CrossPullClose {
        data: CanonicalValue::Object(vec![("binary".into(), CanonicalValue::String("0x".into()))]),
    }
}

fn deferred_j_claim(left: &EntityId, right: &EntityId) -> AccountTx {
    AccountTx::JEventClaim(JEventClaimTx {
        j_height: 8,
        j_block_hash: [0x88; 32],
        events: vec![JurisdictionEvent::AccountSettled(AccountSettledEvent {
            metadata: JEventMetadata::default(),
            left_entity: left.clone(),
            right_entity: right.clone(),
            token_id: TokenId::new(1).expect("token"),
            left_reserve: BigInt::from(0),
            right_reserve: BigInt::from(0),
            collateral: BigInt::from(1),
            ondelta: BigInt::from(0),
            nonce: 0,
        })],
    })
}

fn incoming_of(
    frame: &xln_rscore_engine::AccountFrame,
    state_hash: [u8; 32],
    hanko: Vec<u8>,
) -> IncomingFrame {
    IncomingFrame {
        frame: frame.clone(),
        dispute: None,
        state_hash,
        frame_hanko: Some(hanko),
        opening_refusal: None,
    }
}

fn envelope(account: &AccountConsensus, from_entity_id: &[u8; 32]) -> AccountInputEnvelope {
    let state = account.replica().state();
    AccountInputEnvelope {
        from_entity_id: *from_entity_id,
        to_entity_id: *account.replica().owner().as_bytes(),
        domain: state.identity().domain().clone(),
        dispute_config: state.dispute_config(),
        watch_seed: Some(state.identity().watch_seed().clone()),
    }
}

fn apply_incoming_frame(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    from_entity_id: &[u8; 32],
    clock: ReceiverClock,
    incoming: IncomingFrame,
    swap_market: &std::sync::Arc<xln_rscore_engine::SwapMarketPolicy>,
) -> Result<xln_rscore_engine::IncomingOutcome, xln_rscore_engine::StateError> {
    apply_incoming_frame_for_role(
        account,
        identity,
        from_entity_id,
        clock,
        incoming,
        swap_market,
        false,
    )
}

fn apply_incoming_frame_for_role(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    from_entity_id: &[u8; 32],
    clock: ReceiverClock,
    incoming: IncomingFrame,
    swap_market: &std::sync::Arc<xln_rscore_engine::SwapMarketPolicy>,
    owning_entity_is_hub: bool,
) -> Result<xln_rscore_engine::IncomingOutcome, xln_rscore_engine::StateError> {
    let envelope = envelope(account, from_entity_id);
    apply_exact_incoming_frame(
        account,
        identity,
        &envelope,
        clock,
        incoming,
        swap_market,
        owning_entity_is_hub,
    )
}

fn apply_incoming_ack(
    account: &mut AccountConsensus,
    from_entity_id: &[u8; 32],
    height: u64,
    state_hash: &[u8; 32],
    hanko: &[u8],
    dispute: Option<CounterpartyDispute>,
) -> Result<AckOutcome, xln_rscore_engine::StateError> {
    apply_incoming_ack_for_role(
        account,
        from_entity_id,
        height,
        state_hash,
        hanko,
        dispute,
        false,
    )
}

fn apply_incoming_ack_for_role(
    account: &mut AccountConsensus,
    from_entity_id: &[u8; 32],
    height: u64,
    state_hash: &[u8; 32],
    hanko: &[u8],
    dispute: Option<CounterpartyDispute>,
    owning_entity_is_hub: bool,
) -> Result<AckOutcome, xln_rscore_engine::StateError> {
    let envelope = envelope(account, from_entity_id);
    apply_exact_incoming_ack(
        account,
        &envelope,
        IncomingAck {
            height,
            frame_hash: *state_hash,
            frame_hanko: Some(hanko.to_vec()),
            dispute,
        },
        owning_entity_is_hub,
    )
}

fn auto_rebalance_shadow_policy() -> CanonicalValue {
    CanonicalValue::Object(vec![
        (
            "r2cRequestSoftLimit".into(),
            CanonicalValue::BigInt(BigInt::from(500)),
        ),
        (
            "hardLimit".into(),
            CanonicalValue::BigInt(BigInt::from(10_000)),
        ),
        (
            "maxAcceptableFee".into(),
            CanonicalValue::BigInt(BigInt::from(1)),
        ),
    ])
}

fn hub_rebalance_fee_policy() -> AccountTx {
    AccountTx::RebalancePolicy {
        notice_period_seconds: None,
        token_id: 1,
        policy_version: 1,
        base_fee: BigInt::from(1),
        liquidity_fee_bps: BigInt::from(0),
        gas_fee: BigInt::from(0),
    }
}

fn commit_txs_bilaterally(
    proposer: &mut Party,
    receiver: &mut Party,
    txs: Vec<AccountTx>,
    timestamp: u64,
    proposer_is_hub: bool,
    receiver_is_hub: bool,
) {
    proposer
        .account
        .admit_txs(txs, "test:bilateralCommit")
        .expect("admit bilateral txs");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut proposer.account,
        &proposer.identity,
        timestamp,
        7,
        &market(),
    )
    .expect("propose bilateral txs") else {
        panic!("expected bilateral proposal");
    };
    let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame_for_role(
        &mut receiver.account,
        &receiver.identity,
        proposer.identity.entity_id(),
        CLOCK,
        incoming_of(&proposed.frame, proposed.state_hash, proposed.hanko.clone()),
        &market(),
        receiver_is_hub,
    )
    .expect("commit bilateral frame") else {
        panic!("expected bilateral commit");
    };
    let ack = apply_incoming_ack_for_role(
        &mut proposer.account,
        receiver.identity.entity_id(),
        proposed.frame.height,
        &proposed.state_hash,
        &ack_hanko,
        None,
        proposer_is_hub,
    )
    .expect("commit bilateral ACK");
    assert!(matches!(ack, AckOutcome::Committed { .. }));
}

fn assert_auto_rebalance_request(account: &AccountConsensus) {
    assert!(matches!(
        account.mempool(),
        [AccountTx::RequestCollateral {
            token_id,
            amount,
            fee_token_id: Some(fee_token_id),
            fee_amount,
            policy_version: 1,
        }] if token_id.get() == 1
            && fee_token_id == token_id
            && amount == &BigInt::from(500)
            && fee_amount == &BigInt::from(1)
    ));
}

fn certify_dispute(identity: &SigningIdentity, draft: &DisputeDraft) -> CounterpartyDispute {
    CounterpartyDispute {
        hanko: Some(
            identity
                .sign_frame(&draft.hash)
                .expect("sign dispute digest"),
        ),
        hash: draft.hash,
        proof_body_hash: draft.proof_body_hash,
        nonce: draft.nonce,
        proposer_is_left: draft.proposer_is_left,
    }
}

fn resign_dispute(
    account: &AccountConsensus,
    identity: &SigningIdentity,
    dispute: &mut CounterpartyDispute,
) {
    let account_identity = account.replica().state().identity();
    let digest = dispute_proof_hash(
        account_identity.domain().chain_id(),
        account_identity.domain().depository_address().bytes(),
        account_identity
            .entity(xln_rscore_engine::Side::Left)
            .as_bytes(),
        account_identity
            .entity(xln_rscore_engine::Side::Right)
            .as_bytes(),
        dispute.nonce,
        dispute.proposer_is_left,
        &dispute.proof_body_hash,
        account_identity.watch_seed().bytes(),
    );
    dispute.hash = digest;
    dispute.hanko = Some(identity.sign_frame(&digest).expect("sign rebuilt dispute"));
}

fn incoming_with_dispute(proposed: &ProposedFrame, identity: &SigningIdentity) -> IncomingFrame {
    let mut incoming = incoming_of(&proposed.frame, proposed.state_hash, proposed.hanko.clone());
    incoming.dispute = proposed
        .dispute
        .as_ref()
        .map(|draft| certify_dispute(identity, draft));
    incoming
}

/// One payment, proposed by LEFT and committed by both sides at the same
/// account state root.
#[test]
fn a_signed_frame_commits_on_both_sides() {
    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");

    let proposal = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose");
    let ProposalOutcome::Proposed(proposed) = proposal else {
        panic!("expected a proposal");
    };
    let ProposedFrame {
        frame,
        state_hash,
        hanko,
        ..
    } = *proposed;
    assert_eq!(frame.height, 1);
    assert_eq!(frame.prev_frame_hash, "genesis");
    assert!(left.account.mempool().is_empty());

    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&frame, state_hash, hanko),
        &market(),
    )
    .expect("apply");
    let IncomingOutcome::Committed {
        height, ack_hanko, ..
    } = outcome
    else {
        panic!("expected a commit, got {outcome:?}");
    };
    assert_eq!(height, 1);
    assert_eq!(right.account.current_height(), 1);

    let ack = apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &state_hash,
        &ack_hanko,
        None,
    )
    .expect("ack");
    assert!(matches!(ack, AckOutcome::Committed { height: 1, .. }));
    assert_eq!(left.account.current_height(), 1);
    assert_eq!(
        left.account
            .replica()
            .state()
            .payment_profile_account_state_root()
            .expect("left root"),
        right
            .account
            .replica()
            .state()
            .payment_profile_account_state_root()
            .expect("right root"),
    );
    assert_eq!(
        left.account
            .replica()
            .state()
            .delta(TokenId::new(1).expect("token"))
            .expect("delta")
            .offdelta(),
        &BigInt::from(-25),
    );
}

/// A resolve commits financial state and its Account-owned queue cleanup as
/// one transition. The duplicate may be queued on the receiver before the
/// frame arrives or on the proposer while its frame awaits the ACK; both
/// replicas must prune it at the same canonical commit boundary.
#[test]
fn committed_htlc_resolve_prunes_queued_lock_replays_on_both_commit_paths() {
    use sha3::{Digest as _, Keccak256};
    use xln_rscore_engine::{HtlcHashlock, HtlcLockTx, HtlcResolveOutcome, HtlcResolveTx};

    let (mut left, mut right) = parties();
    let secret_bytes = [0x5a_u8; 32];
    let secret = format!("0x{}", hex::encode(secret_bytes));
    let lock_id = format!(
        "0x{}",
        hex::encode(<[u8; 32]>::from(Keccak256::digest(secret_bytes)))
    );
    let lock = AccountTx::HtlcLock(HtlcLockTx {
        lock_id: lock_id.clone(),
        hashlock: HtlcHashlock::parse(&lock_id).expect("hashlock"),
        timelock: BigInt::from(1_700_000_900_000_u64),
        reveal_before_height: 100,
        amount: BigInt::from(50),
        token_id: TokenId::new(1).expect("token"),
        delivery_mode: None,
        envelope: None,
    });

    left.account
        .admit_txs(vec![lock.clone()], "test lock")
        .expect("admit lock");
    let ProposalOutcome::Proposed(lock_frame) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose lock") else {
        panic!("expected lock proposal");
    };
    let lock_frame = *lock_frame;
    let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&lock_frame.frame, lock_frame.state_hash, lock_frame.hanko),
        &market(),
    )
    .expect("commit lock") else {
        panic!("expected lock commit");
    };
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &lock_frame.state_hash,
        &ack_hanko,
        None,
    )
    .expect("ack lock");

    left.account
        .admit_txs(
            vec![AccountTx::HtlcResolve(HtlcResolveTx {
                lock_id: lock_id.clone(),
                outcome: HtlcResolveOutcome::Secret { secret },
            })],
            "test resolve",
        )
        .expect("admit resolve");
    let ProposalOutcome::Proposed(resolve_frame) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_001,
        7,
        &market(),
    )
    .expect("propose resolve") else {
        panic!("expected resolve proposal");
    };
    let resolve_frame = *resolve_frame;

    // The same stale retry reaches each side at a different bilateral phase.
    right
        .account
        .admit_txs(vec![lock.clone()], "receiver duplicate")
        .expect("admit receiver duplicate");
    left.account
        .admit_txs(vec![lock], "proposer duplicate")
        .expect("admit proposer duplicate");
    let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(
            &resolve_frame.frame,
            resolve_frame.state_hash,
            resolve_frame.hanko,
        ),
        &market(),
    )
    .expect("commit resolve") else {
        panic!("expected resolve commit");
    };
    assert!(right.account.mempool().iter().all(|tx| !matches!(
        tx,
        AccountTx::HtlcLock(lock) if lock.lock_id == lock_id
    )));

    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        2,
        &resolve_frame.state_hash,
        &ack_hanko,
        None,
    )
    .expect("ack resolve");
    assert!(left.account.mempool().iter().all(|tx| !matches!(
        tx,
        AccountTx::HtlcLock(lock) if lock.lock_id == lock_id
    )));
    assert!(left.account.replica().state().htlc_lock(&lock_id).is_none());
    assert!(
        right
            .account
            .replica()
            .state()
            .htlc_lock(&lock_id)
            .is_none()
    );
}

#[test]
fn transient_coordination_survives_restore_without_moving_the_entity_leaf() {
    let (mut left, mut right) = parties();
    let initial_leaf = left.account.entity_account_leaf().expect("initial leaf");

    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    assert_eq!(left.account.mempool().len(), 1);
    assert_eq!(
        left.account.entity_account_leaf().expect("queued leaf"),
        initial_leaf,
        "a local mempool must not move the committed Entity root",
    );

    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected proposal");
    };
    let proposed = *proposed;
    assert_eq!(
        left.account.entity_account_leaf().expect("pending leaf"),
        initial_leaf,
        "an unacknowledged proposal must not move the committed Entity root",
    );
    let projected = left
        .account
        .projected_leaf_fields()
        .expect("projected fields");
    for transient in [
        "rollbackCount",
        "lastRollbackFrameHash",
        "pendingFrameHash",
        "pendingAccountInput",
        "lastOutboundAckFrame",
    ] {
        assert!(
            projected.iter().all(|(field, _)| field != transient),
            "transient field leaked into Entity leaf: {transient}",
        );
    }

    let mut rollback_snapshot = left.account.consensus_snapshot();
    rollback_snapshot.rollback_count = 7;
    rollback_snapshot.last_rollback_frame_hash = Some([0x71; 32]);
    let restored_pending = AccountConsensus::restore_from_checkpoint(
        left.account.replica().clone(),
        rollback_snapshot,
        &market(),
    )
    .expect("restore pending coordination");
    let restored_snapshot = restored_pending.consensus_snapshot();
    assert!(restored_snapshot.pending.is_some());
    assert_eq!(restored_snapshot.rollback_count, 7);
    assert_eq!(restored_snapshot.last_rollback_frame_hash, Some([0x71; 32]));
    assert_eq!(
        restored_pending
            .entity_account_leaf()
            .expect("restored pending leaf"),
        initial_leaf,
        "recovery-only rollback and pending state must stay outside the root",
    );

    let IncomingOutcome::Committed { .. } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&proposed.frame, proposed.state_hash, proposed.hanko.clone()),
        &market(),
    )
    .expect("commit on receiver") else {
        panic!("expected commit");
    };
    let with_ack_leaf = right
        .account
        .entity_account_leaf()
        .expect("leaf with ACK retry");
    let mut without_ack_snapshot = right.account.consensus_snapshot();
    assert!(without_ack_snapshot.last_outbound_ack.is_some());
    without_ack_snapshot.last_outbound_ack = None;
    let restored_without_ack = AccountConsensus::restore_from_checkpoint(
        right.account.replica().clone(),
        without_ack_snapshot,
        &market(),
    )
    .expect("restore without ACK retry cache");
    assert_eq!(
        restored_without_ack
            .entity_account_leaf()
            .expect("leaf without ACK retry"),
        with_ack_leaf,
        "ACK resend state must not move the committed Entity root",
    );
}

#[test]
fn dispute_preparation_discards_pending_and_retains_only_canonical_deferred_work() {
    let (mut left, right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit pending payment");
    assert!(matches!(
        propose_account_frame(
            &mut left.account,
            &left.identity,
            CLOCK.entity_timestamp,
            CLOCK.finalized_j_height,
            &market(),
        )
        .expect("propose pending payment"),
        ProposalOutcome::Proposed(_)
    ));
    assert!(left.account.pending().is_some());

    left.account
        .admit_txs(
            vec![
                AccountTx::AddDelta {
                    token_id: TokenId::new(2).expect("token"),
                },
                deferred_j_claim(&left.entity_id, &right.entity_id),
                swap_resolve_evidence(),
                cross_pull_close_evidence(),
            ],
            "test",
        )
        .expect("admit queued freeze rows");
    left.account
        .replace_entity_dispute_lifecycle(
            "dispute_preparing",
            Some(CanonicalValue::Object(Vec::new())),
            None,
        )
        .expect("prepare dispute");

    // The peer may answer our start with this proposal, so it stays as evidence only.
    assert!(left.account.pending().is_some());
    assert!(left.account.open_proposal().is_none());
    assert!(!left.account.accepts_external_input());
    assert_eq!(
        left.account
            .mempool()
            .iter()
            .map(AccountTx::wire_name)
            .collect::<Vec<_>>(),
        vec!["j_event_claim", "swap_resolve", "cross_pull_close"]
    );
}

/// The TypeScript engine reads the same vectors: account-local-tx-admission.test.ts.
#[test]
fn money_that_a_hub_holds_for_the_payee_stays_queued_through_the_whole_dispute() {
    let vectors: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../core/__tests__/rscore/disputed-queue-vectors.json"
    ))
    .expect("vectors");
    let (mut hub, payee) = parties();
    let (hub_id, payee_id) = (hub.entity_id.clone(), payee.entity_id.clone());
    let work = |label: &str| {
        let (kind, value) = label.split_once(':').unwrap_or((label, ""));
        if kind == "claim" {
            return deferred_j_claim(&hub_id, &payee_id);
        }
        if kind == "evidence" {
            let mut evidence = swap_resolve_evidence();
            let AccountTx::SwapResolve { offer_id, .. } = &mut evidence else {
                unreachable!()
            };
            *offer_id = value.into();
            return evidence;
        }
        let mut tx = payment(&hub_id, &payee_id, value.parse().expect("amount"));
        let AccountTx::DirectPayment {
            delivery_mode,
            trusted_gateway_entity_id,
            ..
        } = &mut tx
        else {
            unreachable!()
        };
        let gateway = match kind {
            "held" => Some(&hub_id),
            "payer-leg" => Some(&payee_id),
            _ => None,
        };
        if let Some(gateway) = gateway {
            *delivery_mode = DeliveryMode::Trusted;
            *trusted_gateway_entity_id = Some(gateway.to_string());
        }
        tx
    };
    let list = |value: &serde_json::Value| -> Vec<AccountTx> {
        value
            .as_array()
            .expect("list")
            .iter()
            .map(|label| work(label.as_str().expect("label")))
            .collect()
    };
    hub.account
        .admit_txs(list(&vectors["queued"]), "test")
        .expect("admit queue");
    hub.account
        .replace_entity_dispute_lifecycle(
            "dispute_preparing",
            Some(CanonicalValue::Object(Vec::new())),
            None,
        )
        .expect("prepare");
    assert_eq!(
        hub.account.mempool(),
        list(&vectors["kept"]["dispute_preparing"])
    );
    hub.account
        .apply_entity_dispute_finality(AccountDisputeFinality {
            finalized_j_nonce: 9,
            finalized_token_ids: vec![TokenId::new(1).expect("token")],
        })
        .expect("finality");
    let owed = list(&vectors["kept"]["dispute_finalized"]);
    assert_eq!(hub.account.mempool(), owed);
    // It can go nowhere, so it is no work.
    assert!(owed.iter().all(|tx| hub.account.held_forward_waits(tx)));
    let restored = AccountConsensus::restore_from_certified_entity_checkpoint(
        hub.account.replica().clone(),
        hub.account.consensus_snapshot(),
        &market(),
        hub.account.entity_account_leaf().expect("leaf"),
    )
    .expect("restart");
    assert_eq!(restored.mempool(), owed);
}

#[test]
fn direct_disputed_transition_freezes_zero_cooldown_prepare_without_retaining_work() {
    let (mut left, right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit pending payment");
    assert!(matches!(
        propose_account_frame(
            &mut left.account,
            &left.identity,
            CLOCK.entity_timestamp,
            CLOCK.finalized_j_height,
            &market(),
        )
        .expect("propose pending payment"),
        ProposalOutcome::Proposed(_)
    ));
    left.account
        .admit_txs(
            vec![
                deferred_j_claim(&left.entity_id, &right.entity_id),
                swap_resolve_evidence(),
            ],
            "test",
        )
        .expect("admit work before zero-cooldown start");

    left.account
        .replace_entity_dispute_lifecycle("disputed", None, None)
        .expect("direct disputed lifecycle");

    assert!(left.account.pending().is_none());
    assert!(left.account.mempool().is_empty());
    assert!(!left.account.accepts_external_input());
}

#[test]
fn disputed_metadata_update_preserves_work_accumulated_after_initial_freeze() {
    let (mut left, right) = parties();
    left.account
        .replace_entity_dispute_lifecycle(
            "disputed",
            None,
            Some(CanonicalValue::Object(Vec::new())),
        )
        .expect("initial dispute start");
    left.account
        .admit_txs(
            vec![
                payment(&left.entity_id, &right.entity_id, 25),
                swap_resolve_evidence(),
                cross_pull_close_evidence(),
            ],
            "test",
        )
        .expect("admit post-freeze work");
    let before = left.account.mempool().to_vec();

    left.account
        .replace_entity_dispute_lifecycle(
            "disputed",
            None,
            Some(CanonicalValue::Object(vec![(
                "finalizeQueued".into(),
                CanonicalValue::Bool(true),
            )])),
        )
        .expect("metadata-only disputed update");

    assert_eq!(left.account.mempool(), before);
    assert!(!left.account.accepts_external_input());
}

/// Match `core/account/consensus/proposal/admission.ts`: an Entity whose
/// clock trails the bilateral Account head must stamp the next frame at the
/// committed Account timestamp, never move the chain watermark backwards.
#[test]
fn a_proposal_clamps_its_timestamp_to_the_committed_account_watermark() {
    let (mut left, mut right) = parties();
    let committed_timestamp = 1_700_000_000_005;
    right
        .account
        .admit_txs(vec![payment(&right.entity_id, &left.entity_id, 10)], "test")
        .expect("admit peer payment");
    let ProposalOutcome::Proposed(peer) = propose_account_frame(
        &mut right.account,
        &right.identity,
        committed_timestamp,
        7,
        &market(),
    )
    .expect("peer proposal") else {
        panic!("expected peer proposal");
    };
    let peer = *peer;
    assert!(matches!(
        apply_incoming_frame(
            &mut left.account,
            &left.identity,
            right.identity.entity_id(),
            CLOCK,
            incoming_of(&peer.frame, peer.state_hash, peer.hanko),
            &market(),
        )
        .expect("commit peer frame"),
        IncomingOutcome::Committed { .. }
    ));

    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 5)], "test")
        .expect("admit local payment");
    let ProposalOutcome::Proposed(next) = propose_account_frame(
        &mut left.account,
        &left.identity,
        committed_timestamp - 1_000,
        7,
        &market(),
    )
    .expect("lagging-clock proposal") else {
        panic!("expected lagging-clock proposal");
    };
    assert_eq!(next.frame.timestamp, committed_timestamp);
    assert_eq!(next.frame.height, 2);
    assert_eq!(
        next.bundled_ack.as_ref().map(|ack| ack.height),
        Some(1),
        "the successor proposal must carry the ACK for the peer's committed H=1 frame",
    );
}

/// The Entity layer must receive the complete committed frame in canonical
/// transaction order. Accepting a peer frame and receiving an ACK commit the
/// same bytes, but only the former is new inbound work for this replica.
#[test]
fn committed_frame_evidence_preserves_body_order_and_provenance() {
    let (mut left, mut right) = parties();
    let first = payment(&left.entity_id, &right.entity_id, 17);
    let second = payment(&left.entity_id, &right.entity_id, 29);
    left.account
        .admit_txs(vec![first.clone(), second.clone()], "test")
        .expect("admit ordered payments");

    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected a proposal");
    };
    let ProposedFrame {
        frame,
        state_hash,
        hanko,
        ..
    } = *proposed;
    assert_eq!(frame.txs, vec![first, second]);
    let expected_frame = frame.clone();

    let incoming = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&frame, state_hash, hanko),
        &market(),
    )
    .expect("apply frame");
    let IncomingOutcome::Committed {
        ack_hanko,
        committed_frame,
        ..
    } = incoming
    else {
        panic!("expected a frame commit, got {incoming:?}");
    };
    assert!(committed_frame.committed_via_new_frame);
    assert_eq!(committed_frame.frame, expected_frame);

    let ack = apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        expected_frame.height,
        &state_hash,
        &ack_hanko,
        None,
    )
    .expect("apply ack");
    let AckOutcome::Committed {
        committed_frame, ..
    } = ack
    else {
        panic!("expected an ack commit, got {ack:?}");
    };
    assert!(!committed_frame.committed_via_new_frame);
    assert_eq!(committed_frame.frame, expected_frame);
}

/// A frame signed by anyone but the counterparty is not evidence: the peer
/// must refuse it before replaying a single transaction.
#[test]
fn a_frame_signed_by_the_wrong_entity_is_refused() {
    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected a proposal");
    };
    let ProposedFrame {
        frame,
        state_hash,
        hanko,
        ..
    } = *proposed;

    // The counterparty is LEFT; a frame claimed to come from RIGHT itself, or
    // from a stranger, is not this account's business at all.
    for claimed in [
        right.identity.entity_id(),
        SigningIdentity::lazy_from_seed(SEED, "9", 1, 1, BoardDelays::default())
            .expect("stranger")
            .entity_id(),
    ] {
        let outcome = apply_incoming_frame(
            &mut right.account,
            &right.identity,
            claimed,
            CLOCK,
            incoming_of(&frame, state_hash, hanko.clone()),
            &market(),
        )
        .expect("a non-party is a rejection, not a fault");
        let IncomingOutcome::Rejected { reason } = outcome else {
            panic!("expected a rejection, got {outcome:?}");
        };
        assert_eq!(reason, "ACCOUNT_INPUT_PARTY_MISMATCH");
        assert_eq!(right.account.current_height(), 0);
    }

    // The right party, the wrong signature: caught by the Hanko itself.
    let mut forged = incoming_of(&frame, state_hash, hanko.clone());
    forged.frame_hanko = Some(
        right
            .identity
            .sign_frame(&state_hash)
            .expect("forged hanko"),
    );
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        forged,
        &market(),
    )
    .expect("wrong signer is Account input rejection, not engine failure");
    assert!(matches!(
        outcome,
        IncomingOutcome::Rejected { reason }
            if reason.starts_with("ACCOUNT_INPUT_FRAME_HANKO_INVALID")
    ));
    assert_eq!(right.account.current_height(), 0);

    // The Hanko commits the frame hash, so tampering with a field the hash
    // covers is caught by our own replay rather than by recovery.
    let mut tampered = incoming_of(&frame, state_hash, hanko);
    tampered.frame.account_state_root[0] ^= 0x01;
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        tampered,
        &market(),
    )
    .expect("tampered frame is a rejection, not a fault");
    let IncomingOutcome::Rejected { reason } = outcome else {
        panic!("expected a rejection, got {outcome:?}");
    };
    assert_eq!(reason, "ACCOUNT_INPUT_FRAME_HASH_MISMATCH");
    assert_eq!(right.account.current_height(), 0);
}

fn propose_payment(from: &mut Party, to: &Party, amount: i64) -> ProposedFrame {
    if amount > 0 {
        from.account
            .admit_txs(
                vec![payment(&from.entity_id, &to.entity_id, amount)],
                "test",
            )
            .expect("admit");
    }
    let outcome = propose_account_frame(
        &mut from.account,
        &from.identity,
        CLOCK.entity_timestamp,
        7,
        &market(),
    );
    match outcome.expect("propose") {
        ProposalOutcome::Proposed(frame) => *frame,
        outcome => panic!("expected a proposal, got {outcome:?}"),
    }
}

/// Both sides signed a payment at height 1 with a recovery proof.
fn crossed_payments() -> (Party, Party, ProposedFrame, ProposedFrame) {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    let left_frame = propose_payment(&mut left, &right, 25);
    let right_frame = propose_payment(&mut right, &left, 10);
    (left, right, left_frame, right_frame)
}

fn receive_frame(party: &mut Party, from: &Party, incoming: IncomingFrame) -> IncomingOutcome {
    apply_incoming_frame(
        &mut party.account,
        &party.identity,
        from.identity.entity_id(),
        CLOCK,
        incoming,
        &market(),
    )
    .expect("frame verdict")
}

/// `from` commits the proposal of `party` and `party` takes its ACK.
fn commit_proposal(party: &mut Party, from: &mut Party, proposed: &ProposedFrame) {
    let incoming = incoming_with_dispute(proposed, &party.identity);
    let IncomingOutcome::Committed {
        ack_hanko,
        ack_dispute,
        ..
    } = receive_frame(from, party, incoming)
    else {
        panic!("expected a commit");
    };
    let proof = ack_dispute.map(|draft| certify_dispute(&from.identity, &draft));
    let outcome = apply_incoming_ack(
        &mut party.account,
        from.identity.entity_id(),
        proposed.frame.height,
        &proposed.state_hash,
        &ack_hanko,
        proof,
    );
    assert!(matches!(outcome, Ok(AckOutcome::Committed { .. })));
}

/// Both sides propose at the same height: LEFT's frame wins, RIGHT rolls its own
/// transactions back into its queue, commits LEFT's frame and proposes again.
/// Accepting the winner's frame keeps the rollback count; our next acked frame
/// settles it.
#[test]
fn a_same_height_collision_resolves_to_the_left_entity() {
    let (mut left, mut right, left_frame, right_frame) = crossed_payments();
    assert_eq!(left_frame.frame.height, right_frame.frame.height);

    let incoming = incoming_with_dispute(&right_frame, &right.identity);
    let outcome = receive_frame(&mut left, &right, incoming);
    assert!(matches!(
        outcome,
        IncomingOutcome::CollisionIgnored { height: 1, .. }
    ));
    assert_eq!(left.account.current_height(), 0);
    assert!(left.account.pending().is_some());

    commit_proposal(&mut left, &mut right, &left_frame);
    assert_eq!(left.account.current_height(), 1);
    assert_eq!(right.account.mempool().len(), 1);
    assert_eq!(right.account.rollback_count(), 1);

    let second = propose_payment(&mut right, &left, 0);
    assert_eq!(second.frame.height, 2);
    assert_eq!(
        second.frame.prev_frame_hash,
        format!("0x{}", hex::encode(left_frame.state_hash)),
    );
    commit_proposal(&mut right, &mut left, &second);
    assert_eq!(right.account.rollback_count(), 0);
    assert_eq!(right.account.current_height(), 2);
}

/// A checkpoint is not trusted on the way back in: a pending frame is replayed
/// against the committed state, and anything that does not reproduce exactly
/// what was signed fails the restore.
#[test]
fn a_checkpoint_restore_replays_the_pending_frame() {
    use xln_rscore_engine::{ConsensusSnapshot, PendingFrameSnapshot};

    let (mut left, right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected a proposal");
    };
    let ProposedFrame {
        frame,
        state_hash,
        hanko,
        ..
    } = *proposed;

    // What a checkpoint holds: the committed replica (nothing applied yet) and
    // the frame in flight.
    let committed = AccountReplica::new(
        left.entity_id.clone(),
        account_state(&left.entity_id, &right.entity_id, 1_000_000),
    )
    .expect("committed replica");
    let snapshot = |pending: Option<PendingFrameSnapshot>| ConsensusSnapshot {
        mempool: Vec::new(),
        current: None,
        pending,
        rollback_count: 0,
        last_rollback_frame_hash: None,
        counterparty_frame_hanko: None,
        last_outbound_ack: None,
        dispute: None,
        next_proof_nonce: 1,
        counterparty_dispute: None,
        local_committed_frame_hanko: None,
    };
    let saved = PendingFrameSnapshot {
        frame: frame.clone(),
        state_hash,
        hanko: hanko.clone(),
        bundled_ack: None,
        proposal_dispute: None,
    };

    let restored = AccountConsensus::restore_from_checkpoint(
        committed.clone(),
        snapshot(Some(saved.clone())),
        &market(),
    )
    .expect("restore");
    assert_eq!(restored.current_height(), 0);
    let pending = restored.pending().expect("pending");
    assert_eq!(pending.state_hash, state_hash);
    assert_eq!(
        restored.entity_account_leaf().expect("restored leaf"),
        left.account.entity_account_leaf().expect("live leaf"),
    );
    // A dispute start takes the counter arguments from this candidate. It comes back with the frame, and
    // a later board of ours has no part in it: the restored body is the body that we signed.
    let body = |account: &AccountConsensus| {
        let candidate = account.pending().expect("pending").candidate();
        xln_rscore_engine::proof_body_hash(candidate, &[0x77; 20]).expect("body hash")
    };
    let mut replaced = restored.clone();
    replaced.set_local_board_authority(Some(xln_rscore_engine::CertifiedBoardAuthority {
        entity_id: *left.identity.entity_id(),
        registered_board_hash: [0x51; 32],
        previous_board_hash: *left.identity.entity_id(),
        previous_board_valid_until: 0,
        previous_board_hash_2: [0; 32],
        previous_board_valid_until_2: 0,
        board_epoch: 1,
    }));
    assert_eq!(body(&restored), body(&left.account));
    assert_eq!(body(&replaced), body(&left.account));

    // A state root the replay does not reproduce is a database that disagrees
    // with the signature over it.
    let mut tampered = saved.clone();
    tampered.frame.account_state_root[0] ^= 0x01;
    let error = AccountConsensus::restore_from_checkpoint(
        committed.clone(),
        snapshot(Some(tampered)),
        &market(),
    )
    .expect_err("tampered root");
    assert_eq!(
        error.to_string(),
        "ACCOUNT_CHECKPOINT_RESTORE:PENDING_STATE_ROOT_MISMATCH",
    );

    // A frame that does not chain to the committed head is not ours to hold.
    let mut wrong_height = saved.clone();
    wrong_height.frame.height = 4;
    let error = AccountConsensus::restore_from_checkpoint(
        committed.clone(),
        snapshot(Some(wrong_height)),
        &market(),
    )
    .expect_err("wrong height");
    assert_eq!(
        error.to_string(),
        "ACCOUNT_CHECKPOINT_RESTORE:PENDING_HEIGHT:4:1"
    );

    // The hash the signature covers must be the hash of the frame beside it.
    let mut wrong_hash = saved;
    wrong_hash.state_hash[0] ^= 0x01;
    let error =
        AccountConsensus::restore_from_checkpoint(committed, snapshot(Some(wrong_hash)), &market())
            .expect_err("wrong hash");
    assert_eq!(
        error.to_string(),
        "ACCOUNT_CHECKPOINT_RESTORE:PENDING_FRAME_HASH_MISMATCH",
    );
}

fn htlc_lock(timelock: u64, reveal_before_height: u64) -> AccountTx {
    let hashlock = format!("0x{}", "11".repeat(32));
    AccountTx::HtlcLock(xln_rscore_engine::HtlcLockTx {
        lock_id: hashlock.clone(),
        hashlock: xln_rscore_engine::HtlcHashlock::parse(&hashlock).expect("hashlock"),
        timelock: num_bigint::BigInt::from(timelock),
        reveal_before_height,
        amount: num_bigint::BigInt::from(10),
        token_id: TokenId::new(1).expect("token"),
        delivery_mode: None,
        envelope: None,
    })
}

/// LEFT signs exactly these bytes, whether or not its own engine would.
fn signed_by_left(left: &Party, frame: xln_rscore_engine::AccountFrame) -> IncomingFrame {
    let state_hash = frame.hash().expect("frame hash");
    let hanko = left.identity.sign_frame(&state_hash).expect("frame Hanko");
    incoming_of(&frame, state_hash, hanko)
}

/// Both sides at height 1, and a well-formed next frame for LEFT to sign.
fn parties_after_one_payment() -> (Party, Party, xln_rscore_engine::AccountFrame) {
    let (mut left, mut right) = parties();
    let pay = payment(&left.entity_id, &right.entity_id, 25);
    commit_txs_bilaterally(
        &mut left,
        &mut right,
        vec![pay],
        1_700_000_000_000,
        false,
        false,
    );
    let next = xln_rscore_engine::AccountFrame {
        height: 2,
        timestamp: 1_700_000_000_500,
        j_height: 7,
        txs: Vec::new(),
        prev_frame_hash: right.account.prev_frame_hash(),
        account_state_root: right
            .account
            .current()
            .expect("committed frame")
            .frame
            .account_state_root,
    };
    (left, right, next)
}

/// A receiver that was offline past a lock's deadline still commits the lock
/// and later cancels it unrevealed. Refusing it by our own clock would leave a
/// frame that nobody can acknowledge or withdraw.
#[test]
fn a_lock_that_expired_while_the_receiver_was_offline_still_commits() {
    let (mut left, mut right) = parties();
    let timelock = 1_700_000_060_000_u64;
    left.account
        .admit_txs(vec![htlc_lock(timelock, 100)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected a proposal");
    };
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        ReceiverClock {
            entity_timestamp: timelock + 1,
            finalized_j_height: 101,
        },
        incoming_of(&proposed.frame, proposed.state_hash, proposed.hanko),
        &market(),
    )
    .expect("apply");
    assert!(
        matches!(outcome, IncomingOutcome::Committed { height: 1, .. }),
        "{outcome:?}"
    );
}

/// Dropping a signed frame that we cannot replay would leave the peer waiting
/// forever on both lanes, so it becomes dispute evidence. The reason is hashed
/// into the Account leaf: its exact text is shared with TypeScript.
#[test]
fn a_signed_frame_that_fails_replay_opens_a_dispute_with_its_exact_reason() {
    let (left, right, next) = parties_after_one_payment();
    let with_txs = |txs| xln_rscore_engine::AccountFrame {
        txs,
        ..next.clone()
    };
    let hashlock = format!("0x{}", "11".repeat(32));
    for (frame, expected) in [
        (
            with_txs(vec![AccountTx::SwapCancelRequest {
                offer_id: "never-existed".into(),
            }]),
            "Frame application failed: Offer never-existed not found".to_string(),
        ),
        (
            xln_rscore_engine::AccountFrame {
                account_state_root: [0x31; 32],
                ..with_txs(vec![payment(&left.entity_id, &right.entity_id, 1)])
            },
            "Bilateral account state root mismatch".to_string(),
        ),
        (
            with_txs(vec![htlc_lock(next.timestamp, 100)]),
            format!(
                "HTLC_LOCK_FRAME_CLOCK_EXPIRED: lock={hashlock} frameTimestamp={} frameJHeight=7",
                next.timestamp
            ),
        ),
        (
            with_txs(vec![htlc_lock(next.timestamp + 60_000, 7)]),
            format!(
                "HTLC_LOCK_FRAME_CLOCK_EXPIRED: lock={hashlock} frameTimestamp={} frameJHeight=7",
                next.timestamp
            ),
        ),
    ] {
        let mut account = right.account.clone();
        let before = account.entity_account_leaf().expect("leaf");
        let outcome = apply_incoming_frame(
            &mut account,
            &right.identity,
            left.identity.entity_id(),
            CLOCK,
            signed_by_left(&left, frame.clone()),
            &market(),
        )
        .expect("a peer frame is never an engine fault");
        match outcome {
            IncomingOutcome::DisputeRequired {
                reason,
                signed_frame,
                ..
            } if frame
                .txs
                .iter()
                .all(|tx| !matches!(tx, AccountTx::HtlcLock(_))) =>
            {
                assert_eq!(reason, expected);
                assert_eq!(signed_frame.frame, frame);
            }
            IncomingOutcome::Rejected { reason } => assert_eq!(reason, expected),
            other => panic!("expected {expected}, got {other:?}"),
        }
        assert_eq!(account.entity_account_leaf().expect("leaf"), before);
    }
}

fn settlement_upsert() -> AccountTx {
    let text = |value: &str| CanonicalValue::String(value.into());
    let number =
        |value| CanonicalValue::Number(xln_rscore_protocol::CanonicalNumber::from_u16(value));
    AccountTx::SettleTransition {
        data: CanonicalValue::Object(vec![
            ("kind".into(), text("upsert")),
            ("revision".into(), number(1)),
            (
                "ops".into(),
                CanonicalValue::Array(vec![CanonicalValue::Object(vec![
                    ("type".into(), text("r2r")),
                    ("tokenId".into(), number(1)),
                    ("amount".into(), CanonicalValue::BigInt(4.into())),
                ])]),
            ),
            ("executorIsLeft".into(), CanonicalValue::Bool(true)),
        ]),
    }
}

fn own_settlement_proof(party: &Party) -> AccountTx {
    let draft = party.account.settlement_hanko_draft().expect("draft");
    let digest = draft.dispute_hash.expect("own post-settlement proof");
    let hanko = party.identity.sign_frame(&digest).expect("sign proof");
    xln_rscore_engine::attach_settlement_hanko_witnesses(draft, None, Some(&hanko))
        .expect("signed settlement step")
}

/// Signing a proposal moves our proof nonce past the one its settlement Hanko used. The checkpoint
/// holds the moved nonce, and the replay after a restart must still accept that Hanko.
#[test]
fn a_restart_replays_a_pending_settlement_hanko() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    certified_recovery_round(&mut left, &mut right, settlement_upsert());
    let before = left.account.next_proof_nonce();
    let signed = own_settlement_proof(&left);
    left.account
        .admit_txs(vec![signed], "test")
        .expect("queue Hanko");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        CLOCK.entity_timestamp,
        CLOCK.finalized_j_height,
        &market(),
    )
    .expect("propose") else {
        panic!("expected a proposal");
    };
    assert!(left.account.next_proof_nonce() > before);

    // The peer claims a chain event. Its frame waits for ours, so no chain nonce is finalized beside our open
    // proposal, and the state that we signed stays the state that a dispute start takes our arguments from.
    let claim = deferred_j_claim(&left.entity_id, &right.entity_id);
    right
        .account
        .admit_txs(vec![claim], "test")
        .expect("queue claim");
    let ProposalOutcome::Proposed(claimed) = propose_account_frame(
        &mut right.account,
        &right.identity,
        CLOCK.entity_timestamp,
        CLOCK.finalized_j_height,
        &market(),
    )
    .expect("propose claim") else {
        panic!("expected a claim frame");
    };
    let incoming = incoming_with_dispute(&claimed, &right.identity);
    let outcome = receive_frame(&mut left, &right, incoming);
    assert!(
        !matches!(outcome, IncomingOutcome::Committed { .. }),
        "{outcome:?}"
    );
    assert_eq!(left.account.replica().state().j_nonce(), 0);
    let signed = proposed.dispute.as_ref().expect("dispute").proof_body_hash;
    let kept = |account: &AccountConsensus| {
        let candidate = account.pending().expect("pending").candidate();
        xln_rscore_engine::proof_body_hash(candidate, &[0x77; 20]).expect("body hash")
    };
    assert_eq!(kept(&left.account), signed);

    let restored = AccountConsensus::restore_from_checkpoint(
        left.account.replica().clone(),
        left.account.consensus_snapshot(),
        &market(),
    )
    .expect("a sound checkpoint restores");
    assert_eq!(kept(&restored), signed);
    assert_eq!(
        restored.pending().expect("pending").state_hash,
        proposed.state_hash
    );
    assert_eq!(restored.next_proof_nonce(), left.account.next_proof_nonce());
}

/// A frame that commits while our Hanko waits moves the proof nonce past it.
/// Our side signs the same workspace again; a peer that still sends the old one
/// loses only that frame, never the Account.
#[test]
fn a_settlement_hanko_outrun_by_a_newer_proof_is_signed_again_not_disputed() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    certified_recovery_round(&mut left, &mut right, settlement_upsert());
    let stale = own_settlement_proof(&left);
    left.account
        .admit_txs(vec![stale.clone()], "test")
        .expect("queue Hanko");
    assert_eq!(
        left.account.stale_settlement_hanko().expect("stale check"),
        None
    );

    certified_recovery_round(&mut right, &mut left, credit_limit(10_000));
    assert!(
        left.account
            .stale_settlement_hanko()
            .expect("stale check")
            .is_some()
    );
    left.account
        .drop_stale_settlement_hankos()
        .expect("drop stale hankos");
    assert!(left.account.mempool().is_empty());
    assert_ne!(own_settlement_proof(&left), stale);

    let before = right.account.entity_account_leaf().expect("leaf");
    let frame = xln_rscore_engine::AccountFrame {
        height: 3,
        timestamp: CLOCK.entity_timestamp,
        j_height: CLOCK.finalized_j_height,
        txs: vec![stale],
        prev_frame_hash: right.account.prev_frame_hash(),
        account_state_root: [0x31; 32],
    };
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        signed_by_left(&left, frame),
        &market(),
    )
    .expect("a peer frame is never an engine fault");
    assert!(
        matches!(&outcome, IncomingOutcome::Rejected { reason }
            if reason.starts_with("ACCOUNT_INPUT_FRAME_STALE_SETTLEMENT_HANKO:Frame application failed: ")),
        "{outcome:?}"
    );
    assert_eq!(right.account.entity_account_leaf().expect("leaf"), before);
}

/// A newer peer proof slipped under our pending frame would leave that frame
/// unable to replay at the nonce it already signed.
#[test]
fn a_standalone_peer_proof_waits_while_our_pending_frame_holds_a_nonce() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    certified_recovery_round(&mut left, &mut right, credit_limit(10_000));
    let mut proof = right
        .account
        .counterparty_dispute()
        .expect("LEFT proof")
        .clone();
    proof.nonce += 10;
    resign_dispute(&right.account, &left.identity, &mut proof);
    let from_left = envelope(&right.account, left.identity.entity_id());
    let submit = |right: &mut Party| {
        apply_standalone_dispute(&mut right.account, &from_left, CLOCK, proof.clone(), None)
            .expect("standalone verdict")
    };
    assert!(matches!(
        submit(&mut Party {
            account: right.account.clone(),
            identity: right.identity.clone(),
            entity_id: right.entity_id.clone(),
        }),
        StandaloneInputOutcome::Applied { .. }
    ));
    let pay = payment(&right.entity_id, &left.entity_id, 1);
    propose_recovery_frame(&mut right, pay);
    assert!(matches!(
        submit(&mut right),
        StandaloneInputOutcome::Rejected { reason }
            if reason.ends_with("DISPUTE_HANKO_WHILE_NONCE_RESERVED")
    ));
}

/// Before H=1 nothing is signed by both sides, so there is nothing to dispute.
#[test]
fn a_strangers_bad_first_frame_is_refused_and_never_disputed() {
    let (left, mut right) = parties();
    let frame = xln_rscore_engine::AccountFrame {
        height: 1,
        timestamp: 1_700_000_000_000,
        j_height: 7,
        txs: vec![AccountTx::SwapCancelRequest {
            offer_id: "never-existed".into(),
        }],
        prev_frame_hash: right.account.prev_frame_hash(),
        account_state_root: [0x31; 32],
    };
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        signed_by_left(&left, frame),
        &market(),
    )
    .expect("a peer frame is never an engine fault");
    let IncomingOutcome::Rejected { reason } = outcome else {
        panic!("expected a rejection, got {outcome:?}");
    };
    assert_eq!(
        reason,
        "ACCOUNT_INPUT_FRAME_GENESIS_INVALID:Frame application failed: Offer never-existed not found"
    );
    assert_eq!(right.account.current_height(), 0);
}

/// TypeScript commits the ACK phase before it examines the bundled proposal.
/// A bad proposal must therefore not resurrect the pending frame the valid ACK
/// just certified.
#[test]
fn ack_frame_keeps_a_valid_ack_when_the_bundled_frame_is_invalid() {
    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit left payment");
    let ProposalOutcome::Proposed(left_frame) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("left proposal") else {
        panic!("expected left proposal");
    };
    let left_frame = *left_frame;
    let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&left_frame.frame, left_frame.state_hash, left_frame.hanko),
        &market(),
    )
    .expect("right commits left frame") else {
        panic!("expected right commit");
    };

    right
        .account
        .admit_txs(vec![payment(&right.entity_id, &left.entity_id, 10)], "test")
        .expect("admit right payment");
    let ProposalOutcome::Proposed(right_frame) = propose_account_frame(
        &mut right.account,
        &right.identity,
        1_700_000_000_001,
        7,
        &market(),
    )
    .expect("right proposal") else {
        panic!("expected right proposal");
    };
    let mut invalid = incoming_of(
        &right_frame.frame,
        right_frame.state_hash,
        right_frame.hanko,
    );
    invalid.frame.prev_frame_hash = format!("0x{}", "ff".repeat(32));
    invalid.state_hash = invalid.frame.hash().expect("bad-chain frame hash");
    invalid.frame_hanko = Some(
        right
            .identity
            .sign_frame(&invalid.state_hash)
            .expect("sign bad-chain frame"),
    );

    let right_to_left = envelope(&left.account, right.identity.entity_id());
    let outcome = xln_rscore_engine::apply_incoming_ack_frame(
        &mut left.account,
        &left.identity,
        &right_to_left,
        CLOCK,
        IncomingAck {
            height: left_frame.frame.height,
            frame_hash: left_frame.state_hash,
            frame_hanko: Some(ack_hanko),
            dispute: None,
        },
        invalid,
        &market(),
        false,
    )
    .expect("sequential ack_frame");

    let AckFrameOutcome::Applied { ack, frame } = outcome else {
        panic!("ACK phase must commit, got {outcome:?}");
    };
    assert!(matches!(*ack, AckOutcome::Committed { height: 1, .. }));
    assert!(matches!(
        *frame,
        IncomingOutcome::Rejected { ref reason }
            if reason.starts_with("ACCOUNT_INPUT_FRAME_PREV_MISMATCH")
    ));
    assert_eq!(left.account.current_height(), 1);
    assert!(left.account.pending().is_none());
}

/// A frame from the future could satisfy payer-side deadlines early, so it is
/// refused; an old one is ordinary retransmission and is not.
#[test]
fn a_frame_from_the_future_is_refused() {
    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected a proposal");
    };
    let ProposedFrame {
        frame,
        state_hash,
        hanko,
        ..
    } = *proposed;

    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        ReceiverClock {
            // 30s is the allowance; the frame is a second past it.
            entity_timestamp: 1_700_000_000_000 - 30_001,
            finalized_j_height: 7,
        },
        incoming_of(&frame, state_hash, hanko.clone()),
        &market(),
    )
    .expect("apply");
    let IncomingOutcome::Rejected { reason } = outcome else {
        panic!("expected a rejection, got {outcome:?}");
    };
    assert!(
        reason.starts_with("ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID:skew"),
        "{reason}"
    );
    assert_eq!(right.account.current_height(), 0);

    // Inside the allowance the same frame is fine.
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        ReceiverClock {
            entity_timestamp: 1_700_000_000_000 - 30_000,
            finalized_j_height: 7,
        },
        incoming_of(&frame, state_hash, hanko),
        &market(),
    )
    .expect("apply");
    assert!(matches!(
        outcome,
        IncomingOutcome::Committed { height: 1, .. }
    ));
}

/// Delivery is at-least-once: a frame we already committed under, redelivered,
/// is a no-op rather than a fault.
#[test]
fn a_redelivered_ancestor_frame_is_a_no_op() {
    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(first) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected a proposal");
    };
    let first = *first;
    let committed = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&first.frame, first.state_hash, first.hanko.clone()),
        &market(),
    )
    .expect("apply");
    let IncomingOutcome::Committed { ack_hanko, .. } = committed else {
        panic!("expected a commit");
    };
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &first.state_hash,
        &ack_hanko,
        None,
    )
    .expect("ack");

    // A copied stateHash and Hanko cannot authenticate altered frame bytes.
    let leaf_after_first = right.account.entity_account_leaf().expect("leaf");
    let mut altered = incoming_of(&first.frame, first.state_hash, first.hanko.clone());
    altered.frame.account_state_root[0] ^= 0x01;
    let altered = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        altered,
        &market(),
    )
    .expect("altered duplicate is a typed rejection");
    assert!(matches!(
        altered,
        IncomingOutcome::Rejected { reason }
            if reason == "DUPLICATE_FRAME_BYTES_CONFLICT:height=1"
    ));
    assert_eq!(
        right.account.entity_account_leaf().expect("leaf"),
        leaf_after_first
    );

    // The exact frame and exact retained peer certificate remain a no-op that
    // returns the original local ACK after delivery loss.
    let duplicate = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&first.frame, first.state_hash, first.hanko.clone()),
        &market(),
    )
    .expect("exact-current retry retains its certificate");
    let IncomingOutcome::Duplicate {
        height: 1,
        state_hash,
        ack_hanko: duplicate_ack_hanko,
        ..
    } = duplicate
    else {
        panic!("expected exact-current duplicate");
    };
    assert_eq!(state_hash, first.state_hash);
    assert_eq!(duplicate_ack_hanko, ack_hanko);
    assert_eq!(
        right.account.entity_account_leaf().expect("leaf"),
        leaf_after_first
    );

    // Height 2, so height 1 is now an ancestor.
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 5)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(second) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_001,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected a second proposal");
    };
    let second = *second;
    apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&second.frame, second.state_hash, second.hanko.clone()),
        &market(),
    )
    .expect("apply");
    assert_eq!(right.account.current_height(), 2);

    let mut ancestor = incoming_of(&first.frame, first.state_hash, first.hanko);
    ancestor.frame_hanko = None;
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        ancestor,
        &market(),
    )
    .expect("apply");
    assert!(
        matches!(
            outcome,
            IncomingOutcome::Stale {
                height: 1,
                current_height: 2
            }
        ),
        "{outcome:?}",
    );
    assert_eq!(right.account.current_height(), 2);

    // Equal height with another stateHash is a conflict, not an ancestor.
    // It must reach active validation even though the height is already
    // committed, or a peer could hide contradictory evidence as stale.
    let mut conflict = incoming_of(&second.frame, second.state_hash, second.hanko);
    conflict.state_hash[0] ^= 0x01;
    conflict.frame_hanko = Some(
        left.identity
            .sign_frame(&conflict.state_hash)
            .expect("conflict signature"),
    );
    let conflict = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        conflict,
        &market(),
    )
    .expect("equal-height conflict is a typed rejection");
    assert!(matches!(
        conflict,
        IncomingOutcome::Rejected { reason }
            if reason == "ACCOUNT_INPUT_FRAME_HASH_MISMATCH"
    ));
    assert_eq!(right.account.current_height(), 2);
}

/// A successor proposal owns a different Hanko. Retrying the committed head
/// must still return the exact local ACK certificate retained for that head.
#[test]
fn duplicate_current_frame_reuses_committed_hanko_while_successor_is_pending() {
    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit first");
    let ProposalOutcome::Proposed(first) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose first") else {
        panic!("expected first proposal");
    };
    let first = *first;
    let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&first.frame, first.state_hash, first.hanko.clone()),
        &market(),
    )
    .expect("commit first") else {
        panic!("expected first commit");
    };

    right
        .account
        .admit_txs(vec![payment(&right.entity_id, &left.entity_id, 5)], "test")
        .expect("admit successor");
    let ProposalOutcome::Proposed(successor) = propose_account_frame(
        &mut right.account,
        &right.identity,
        1_700_000_000_001,
        7,
        &market(),
    )
    .expect("propose successor") else {
        panic!("expected successor proposal");
    };
    assert_eq!(successor.frame.height, 2);

    let retry = incoming_of(&first.frame, first.state_hash, first.hanko);
    let IncomingOutcome::Duplicate {
        ack_hanko: retried_ack_hanko,
        ..
    } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        retry,
        &market(),
    )
    .expect("duplicate current frame")
    else {
        panic!("expected duplicate outcome");
    };

    assert_eq!(retried_ack_hanko, ack_hanko);
    assert_eq!(right.account.current_height(), 1);
    assert_eq!(
        right.account.pending().map(|pending| pending.frame.height),
        Some(2)
    );
}

#[test]
fn duplicate_ack_frame_authenticates_bundled_predecessor_before_replay() {
    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit first");
    let ProposalOutcome::Proposed(first) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose first") else {
        panic!("expected first proposal");
    };
    let first = *first;
    let IncomingOutcome::Committed {
        ack_hanko: right_ack_hanko,
        ..
    } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&first.frame, first.state_hash, first.hanko),
        &market(),
    )
    .expect("right commits first")
    else {
        panic!("expected first commit");
    };
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &first.state_hash,
        &right_ack_hanko,
        None,
    )
    .expect("left commits first");

    right
        .account
        .admit_txs(vec![payment(&right.entity_id, &left.entity_id, 5)], "test")
        .expect("admit second");
    let ProposalOutcome::Proposed(second) = propose_account_frame(
        &mut right.account,
        &right.identity,
        1_700_000_000_001,
        7,
        &market(),
    )
    .expect("propose second") else {
        panic!("expected second proposal");
    };
    let second = *second;
    let committed = apply_incoming_frame(
        &mut left.account,
        &left.identity,
        right.identity.entity_id(),
        CLOCK,
        incoming_of(&second.frame, second.state_hash, second.hanko.clone()),
        &market(),
    )
    .expect("left commits second");
    assert!(matches!(
        committed,
        IncomingOutcome::Committed { height: 2, .. }
    ));
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 1)], "test")
        .expect("admit successor");
    let ProposalOutcome::Proposed(_) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_002,
        7,
        &market(),
    )
    .expect("propose successor") else {
        panic!("expected successor proposal");
    };
    let pending_hash = left
        .account
        .pending()
        .expect("pending successor")
        .state_hash;
    let leaf = left
        .account
        .entity_account_leaf()
        .expect("leaf before replay");
    let right_to_left = envelope(&left.account, right.identity.entity_id());
    let valid_ack = IncomingAck {
        height: 1,
        frame_hash: first.state_hash,
        frame_hanko: Some(right_ack_hanko.clone()),
        dispute: None,
    };
    let replay = xln_rscore_engine::apply_incoming_ack_frame(
        &mut left.account,
        &left.identity,
        &right_to_left,
        CLOCK,
        valid_ack.clone(),
        incoming_of(&second.frame, second.state_hash, second.hanko.clone()),
        &market(),
        false,
    )
    .expect("valid predecessor under duplicate frame");
    assert!(matches!(replay, AckFrameOutcome::Replay { .. }));
    assert_eq!(
        left.account.pending().expect("pending survives").state_hash,
        pending_hash
    );
    assert_eq!(
        left.account
            .entity_account_leaf()
            .expect("leaf after replay"),
        leaf
    );

    let mut conflicting_ack = valid_ack;
    conflicting_ack.frame_hash[0] ^= 0x01;
    let conflict = xln_rscore_engine::apply_incoming_ack_frame(
        &mut left.account,
        &left.identity,
        &right_to_left,
        CLOCK,
        conflicting_ack,
        incoming_of(&second.frame, second.state_hash, second.hanko),
        &market(),
        false,
    )
    .expect("conflicting ACK is a typed rejection");
    assert!(matches!(
        conflict,
        AckFrameOutcome::Rejected {
            phase: xln_rscore_engine::AckFramePhase::Ack,
            ..
        }
    ));
    assert_eq!(
        left.account
            .pending()
            .expect("pending survives conflict")
            .state_hash,
        pending_hash
    );
    assert_eq!(
        left.account
            .entity_account_leaf()
            .expect("leaf after conflict"),
        leaf
    );
}

/// A frame that fails validation must not cost us our own proposal, even at
/// the same height.
#[test]
fn a_failing_frame_leaves_our_own_proposal_standing() {
    let (left, mut right, left_frame, right_frame) = crossed_payments();
    let genuine = incoming_with_dispute(&left_frame, &left.identity);

    // LEFT's frame, tampered so RIGHT's replay cannot reproduce it.
    let mut broken = genuine.clone();
    broken.frame.account_state_root[0] ^= 0x01;
    let outcome = receive_frame(&mut right, &left, broken);
    assert!(
        matches!(outcome, IncomingOutcome::Rejected { .. }),
        "{outcome:?}"
    );
    let pending = right.account.pending().expect("our proposal survives");
    assert_eq!(pending.state_hash, right_frame.state_hash);
    assert_eq!(right.account.rollback_count(), 0);
    assert_eq!(right.account.mempool().len(), 0);

    // The genuine frame still resolves the collision.
    let outcome = receive_frame(&mut right, &left, genuine);
    assert!(
        matches!(
            outcome,
            IncomingOutcome::Committed {
                rolled_back: Some(RolledBackProposal { restored: 1, .. }),
                ..
            }
        ),
        "{outcome:?}",
    );
    assert_eq!(right.account.rollback_count(), 1);
}

/// The bilateral certificate is part of the leaf: an account that holds the
/// peer's signature over the committed frame does not hash like one that has
/// lost it.
#[test]
fn the_counterparty_certificate_is_committed_in_the_leaf() {
    use xln_rscore_engine::ConsensusSnapshot;

    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected a proposal");
    };
    let proposed = *proposed;
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&proposed.frame, proposed.state_hash, proposed.hanko),
        &market(),
    )
    .expect("apply");
    let IncomingOutcome::Committed { ack_hanko, .. } = outcome else {
        panic!("expected a commit");
    };
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &proposed.state_hash,
        &ack_hanko,
        None,
    )
    .expect("ack");

    let snapshot = left.account.consensus_snapshot();
    assert!(snapshot.counterparty_frame_hanko.is_some());
    assert!(snapshot.local_committed_frame_hanko.is_some());
    let error = AccountConsensus::restore_from_checkpoint(
        left.account.replica().clone(),
        ConsensusSnapshot {
            counterparty_frame_hanko: None,
            ..snapshot
        },
        &market(),
    )
    .expect_err("restore without the bilateral certificate");
    assert!(
        error
            .to_string()
            .contains("CURRENT_FRAME_CERTIFICATE_MISSING"),
        "{error}",
    );
}

#[test]
fn certified_checkpoint_restores_post_finality_state_with_historical_frame() {
    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected proposal");
    };
    let proposed = *proposed;
    let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&proposed.frame, proposed.state_hash, proposed.hanko),
        &market(),
    )
    .expect("commit") else {
        panic!("expected commit");
    };
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &proposed.state_hash,
        &ack_hanko,
        None,
    )
    .expect("ack");
    left.account
        .apply_entity_dispute_finality(AccountDisputeFinality {
            finalized_j_nonce: 8,
            finalized_token_ids: vec![TokenId::new(1).expect("token")],
        })
        .expect("finality");

    let replica = left.account.replica().clone();
    let snapshot = left.account.consensus_snapshot();
    let leaf = left.account.entity_account_leaf().expect("certified leaf");
    AccountConsensus::restore_from_checkpoint(replica.clone(), snapshot.clone(), &market())
        .expect_err("unbound seed must remain frame-bound");
    AccountConsensus::restore_from_certified_entity_checkpoint(replica, snapshot, &market(), leaf)
        .expect("Entity-certified checkpoint");
}

/// Historical signed frames remain hashable, but the live production profile
/// rejects this kind before it can enter the mempool.

#[test]
fn rebalance_policy_is_hashable_at_admission_and_cross_peer_replay() {
    let (mut left, mut right) = parties();
    let policy = AccountTx::RebalancePolicy {
        notice_period_seconds: None,
        token_id: 1,
        policy_version: 7,
        base_fee: BigInt::from(19),
        liquidity_fee_bps: BigInt::from(375),
        gas_fee: BigInt::from(23),
    };
    left.account
        .admit_txs(vec![policy.clone()], "test")
        .expect("rebalance policy is frame-hashable");

    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose policy") else {
        panic!("expected a policy proposal");
    };
    assert_eq!(proposed.frame.txs, vec![policy]);

    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&proposed.frame, proposed.state_hash, proposed.hanko.clone()),
        &market(),
    )
    .expect("replay policy");
    assert!(matches!(
        outcome,
        IncomingOutcome::Committed { height: 1, .. }
    ));
    assert_eq!(right.account.current_height(), 1);
}

#[test]
fn fresh_request_collateral_emits_typed_receipt_but_duplicate_noop_does_not() {
    let (mut left, mut right) = parties();
    commit_txs_bilaterally(
        &mut right,
        &mut left,
        vec![hub_rebalance_fee_policy()],
        1_699_999_999_999,
        true,
        false,
    );
    let request = AccountTx::RequestCollateral {
        token_id: TokenId::new(1).expect("token"),
        amount: BigInt::from(100),
        fee_token_id: Some(TokenId::new(1).expect("fee token")),
        fee_amount: BigInt::from(1),
        policy_version: 1,
    };
    left.account
        .admit_txs(vec![request.clone()], "fresh-request-receipt")
        .expect("admit request");
    let ProposalOutcome::Proposed(first) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose request") else {
        panic!("expected request proposal");
    };
    assert!(matches!(
        first.outputs_by_tx.as_slice(),
        [outputs] if matches!(outputs.as_slice(), [AccountOutput::RequestCollateralCommitted {
            entity_id,
            account_id,
            token_id,
            requested_amount,
            prepaid_fee,
            requested_at,
        }] if entity_id == &left.entity_id.to_string()
            && account_id == &right.entity_id.to_string()
            && token_id.get() == 1
            && requested_amount == &BigInt::from(99)
            && prepaid_fee == &BigInt::from(1)
            && *requested_at == 1_700_000_000_000)
    ));

    let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&first.frame, first.state_hash, first.hanko.clone()),
        &market(),
    )
    .expect("commit request") else {
        panic!("expected request commit");
    };
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        first.frame.height,
        &first.state_hash,
        &ack_hanko,
        None,
    )
    .expect("ack request");

    left.account
        .admit_txs(vec![request], "duplicate-request-noop")
        .expect("admit duplicate");
    let ProposalOutcome::Proposed(duplicate) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_001,
        7,
        &market(),
    )
    .expect("propose duplicate") else {
        panic!("expected duplicate proposal");
    };
    assert_eq!(duplicate.outputs_by_tx.as_slice(), &[Vec::new()]);
}

#[test]
fn request_collateral_rejects_missing_stale_or_underpaid_committed_hub_policy() {
    for (committed, version, fee, expected) in [
        (false, 1, 1, "hub has no committed fee policy"),
        (true, 2, 1, "does not match hub policy v1"),
        (true, 1, 0, "below hub policy fee 1"),
    ] {
        let (mut user, mut hub) = parties();
        if committed {
            commit_txs_bilaterally(
                &mut hub,
                &mut user,
                vec![hub_rebalance_fee_policy()],
                1_699_999_999_999,
                true,
                false,
            );
        }
        let before = user.account.replica().clone();
        user.account
            .admit_txs(
                vec![AccountTx::RequestCollateral {
                    token_id: TokenId::new(1).expect("token"),
                    amount: BigInt::from(100),
                    fee_token_id: Some(TokenId::new(1).expect("fee token")),
                    fee_amount: BigInt::from(fee),
                    policy_version: version,
                }],
                "committed-policy-regression",
            )
            .expect("admit request");
        let ProposalOutcome::Idle { dropped } = propose_account_frame(
            &mut user.account,
            &user.identity,
            1_700_000_000_000,
            7,
            &market(),
        )
        .expect("policy rejection") else {
            panic!("unbacked request proposed");
        };
        assert_eq!(dropped.len(), 1);
        assert!(dropped[0].rejection.message().contains(expected));
        assert!(user.account.mempool().is_empty());
        assert!(user.account.pending().is_none());
        assert_eq!(
            user.account
                .replica()
                .state()
                .payment_profile_account_state_root()
                .expect("after root"),
            before
                .state()
                .payment_profile_account_state_root()
                .expect("before root"),
        );
    }
}

#[test]
fn peer_frame_commit_auto_rebalances_at_the_inclusive_soft_limit_exactly_once() {
    let (mut user, mut hub) = parties_with_collateral(0);
    let token = TokenId::new(1).expect("token");
    user.account
        .set_rebalance_shadow_policy(token, auto_rebalance_shadow_policy())
        .expect("install user policy");
    commit_txs_bilaterally(
        &mut hub,
        &mut user,
        vec![hub_rebalance_fee_policy()],
        1_700_000_000_000,
        true,
        false,
    );

    let transfer = payment(&hub.entity_id, &user.entity_id, 500);
    hub.account
        .admit_txs(vec![transfer], "test:peerAutoRebalance")
        .expect("admit threshold transfer");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut hub.account,
        &hub.identity,
        1_700_000_000_001,
        7,
        &market(),
    )
    .expect("propose threshold transfer") else {
        panic!("expected threshold proposal");
    };
    let incoming = incoming_of(&proposed.frame, proposed.state_hash, proposed.hanko.clone());
    let IncomingOutcome::Committed { events, .. } = apply_incoming_frame_for_role(
        &mut user.account,
        &user.identity,
        hub.identity.entity_id(),
        CLOCK,
        incoming.clone(),
        &market(),
        false,
    )
    .expect("commit threshold transfer") else {
        panic!("expected threshold commit");
    };
    assert!(
        events
            .iter()
            .any(|event| event == "🔄 Auto-rebalance queued 1 tx(s) after frame commit")
    );
    assert_auto_rebalance_request(&user.account);

    let duplicate = apply_incoming_frame_for_role(
        &mut user.account,
        &user.identity,
        hub.identity.entity_id(),
        CLOCK,
        incoming,
        &market(),
        false,
    )
    .expect("duplicate frame");
    assert!(matches!(duplicate, IncomingOutcome::Duplicate { .. }));
    assert_auto_rebalance_request(&user.account);
}

#[test]
fn ack_commit_auto_rebalances_at_the_inclusive_soft_limit_and_hub_role_skips() {
    let (mut user, mut hub) = parties_with_collateral(0);
    commit_txs_bilaterally(
        &mut hub,
        &mut user,
        vec![hub_rebalance_fee_policy()],
        1_700_000_000_000,
        true,
        false,
    );
    let transfer = payment(&hub.entity_id, &user.entity_id, 500);
    commit_txs_bilaterally(
        &mut hub,
        &mut user,
        vec![transfer],
        1_700_000_000_001,
        true,
        false,
    );
    let token = TokenId::new(1).expect("token");
    user.account
        .set_rebalance_shadow_policy(token, auto_rebalance_shadow_policy())
        .expect("install user policy");
    commit_txs_bilaterally(
        &mut hub,
        &mut user,
        vec![AccountTx::AddDelta { token_id: token }],
        1_700_000_000_002,
        true,
        true,
    );
    assert!(
        user.account.mempool().is_empty(),
        "hub role must not originate a request"
    );

    user.account
        .admit_txs(
            vec![AccountTx::AddDelta { token_id: token }],
            "test:ackAutoRebalance",
        )
        .expect("admit ACK trigger");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut user.account,
        &user.identity,
        1_700_000_000_003,
        7,
        &market(),
    )
    .expect("propose ACK trigger") else {
        panic!("expected ACK-trigger proposal");
    };
    let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame_for_role(
        &mut hub.account,
        &hub.identity,
        user.identity.entity_id(),
        CLOCK,
        incoming_of(&proposed.frame, proposed.state_hash, proposed.hanko.clone()),
        &market(),
        true,
    )
    .expect("peer commits ACK trigger") else {
        panic!("expected peer commit");
    };
    let ack = apply_incoming_ack_for_role(
        &mut user.account,
        hub.identity.entity_id(),
        proposed.frame.height,
        &proposed.state_hash,
        &ack_hanko,
        None,
        false,
    )
    .expect("commit ACK trigger");
    assert!(matches!(
        ack,
        AckOutcome::Committed { ref events, .. }
            if events.iter().any(|event| event
                == "🔄 Auto-rebalance queued 1 tx(s) after ACK commit")
    ));
    assert_auto_rebalance_request(&user.account);

    let repeated = apply_incoming_ack_for_role(
        &mut user.account,
        hub.identity.entity_id(),
        proposed.frame.height,
        &proposed.state_hash,
        &ack_hanko,
        None,
        false,
    )
    .expect("repeat ACK");
    assert!(matches!(repeated, AckOutcome::Accepted { .. }));
    assert_auto_rebalance_request(&user.account);
}

#[test]
fn selected_proposal_executes_selected_order_and_preserves_unselected_fifo() {
    let (mut left, right) = parties();
    let first = payment(&left.entity_id, &right.entity_id, 11);
    let middle = payment(&left.entity_id, &right.entity_id, 22);
    let last = payment(&left.entity_id, &right.entity_id, 33);
    left.account
        .admit_txs(
            vec![first.clone(), middle.clone(), last.clone()],
            "selected-order",
        )
        .expect("admit");

    let ProposalOutcome::Proposed(proposed) = propose_account_frame_with_selection(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        AccountProposalSelection::Selected(vec![last.clone(), first.clone()]),
        &market(),
    )
    .expect("selected proposal") else {
        panic!("expected proposal");
    };

    assert_eq!(proposed.frame.txs, vec![last, first]);
    assert_eq!(left.account.mempool(), [middle]);
}

#[test]
fn selected_proposal_consumes_only_selected_multiplicity() {
    let (mut left, right) = parties();
    let duplicate = payment(&left.entity_id, &right.entity_id, 7);
    let survivor = payment(&left.entity_id, &right.entity_id, 9);
    left.account
        .admit_txs(
            vec![duplicate.clone(), duplicate.clone(), survivor.clone()],
            "selected-multiplicity",
        )
        .expect("admit");

    let ProposalOutcome::Proposed(proposed) = propose_account_frame_with_selection(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        AccountProposalSelection::Selected(vec![duplicate.clone()]),
        &market(),
    )
    .expect("selected proposal") else {
        panic!("expected proposal");
    };

    assert_eq!(
        proposed.frame.txs.as_slice(),
        std::slice::from_ref(&duplicate)
    );
    assert_eq!(left.account.mempool(), [duplicate, survivor]);
}

#[test]
fn selected_proposal_rejects_empty_oversize_and_non_subset_windows() {
    let (mut left, right) = parties();
    let absent = payment(&left.entity_id, &right.entity_id, 7);

    let empty = propose_account_frame_with_selection(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        AccountProposalSelection::Selected(Vec::new()),
        &market(),
    )
    .expect_err("empty selection");
    assert_eq!(empty, StateError::EmptyProposalSelection);

    let oversize = propose_account_frame_with_selection(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        AccountProposalSelection::Selected(vec![absent.clone(); ACCOUNT_MEMPOOL_SIZE + 1]),
        &market(),
    )
    .expect_err("oversize selection");
    assert_eq!(
        oversize,
        StateError::ProposalSelectionLimitExceeded {
            actual: ACCOUNT_MEMPOOL_SIZE + 1,
            maximum: ACCOUNT_MEMPOOL_SIZE,
        }
    );

    let missing = propose_account_frame_with_selection(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        AccountProposalSelection::Selected(vec![absent]),
        &market(),
    )
    .expect_err("selection must be a mempool multiset subset");
    assert_eq!(
        missing,
        StateError::ProposalSelectionNotInMempool { index: 0 }
    );
    assert!(left.account.mempool().is_empty());
}

#[test]
fn selected_deferred_transaction_stays_at_its_original_mempool_position() {
    use num_bigint::BigInt as Big;
    use xln_rscore_engine::{HtlcHashlock, HtlcLockTx};

    let (mut left, right) = parties();
    let before = payment(&left.entity_id, &right.entity_id, 1);
    let after = payment(&left.entity_id, &right.entity_id, 2);
    let lock = |index: usize| {
        let hashlock = format!("0x{:02x}{}", index % 256, "11".repeat(31));
        AccountTx::HtlcLock(HtlcLockTx {
            lock_id: hashlock.clone(),
            hashlock: HtlcHashlock::parse(&hashlock).expect("hashlock"),
            timelock: Big::from(1_700_000_900_000_u64),
            reveal_before_height: 100,
            amount: Big::from(10),
            token_id: TokenId::new(1).expect("token"),
            delivery_mode: None,
            envelope: None,
        })
    };
    let selected = (0..33).map(lock).collect::<Vec<_>>();
    let mut queue = Vec::with_capacity(35);
    queue.push(before.clone());
    queue.extend(selected.clone());
    queue.push(after.clone());
    left.account
        .admit_txs(queue, "selected-deferred-position")
        .expect("admit");

    let ProposalOutcome::Proposed(proposed) = propose_account_frame_with_selection(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        AccountProposalSelection::Selected(selected.clone()),
        &market(),
    )
    .expect("selected proposal") else {
        panic!("expected proposal");
    };

    assert_eq!(proposed.frame.txs.len(), 32);
    assert_eq!(proposed.dropped.len(), 1);
    assert_eq!(
        left.account.mempool(),
        [before, selected[32].clone(), after]
    );
}

/// Capacity is a "not yet", not a "no": a lock the frame had no room for
/// stays queued and goes into the next one.
///
/// The other half of the contract — a matcher-caused rejection failing the
/// proposal instead of being dropped — is pinned by the unit test beside
/// `critical_kind` in consensus/proposal/propose.rs, because reaching it here
/// would need a swap market this fixture does not install.
#[test]
fn the_proposal_window_defers_a_capacity_rejection() {
    use num_bigint::BigInt as Big;
    use xln_rscore_engine::{HtlcHashlock, HtlcLockTx};

    let (mut left, right) = parties();
    let lock = |index: usize| {
        let hashlock = format!("0x{:02x}{}", index % 256, "11".repeat(31));
        AccountTx::HtlcLock(HtlcLockTx {
            lock_id: hashlock.clone(),
            hashlock: HtlcHashlock::parse(&hashlock).expect("hashlock"),
            timelock: Big::from(1_700_000_900_000_u64),
            reveal_before_height: 100,
            amount: Big::from(10),
            token_id: TokenId::new(1).expect("token"),
            delivery_mode: None,
            envelope: None,
        })
    };
    // 32 locks is the account limit; the 33rd has nowhere to go this frame.
    left.account
        .admit_txs((0..33).map(lock).collect(), "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected a proposal");
    };
    assert_eq!(proposed.frame.txs.len(), 32);
    assert_eq!(proposed.dropped.len(), 1);
    assert_eq!(
        left.account.mempool().len(),
        1,
        "the deferred lock is still queued",
    );

    let _ = right;
}

/// Parity target: `proposalFailureDisposition`
/// (core/account/consensus/proposal/transactions.ts:243) keeps a payment that
/// hit the signed-settlement freeze queued for after the settlement lands,
/// and `getSignedSettlementWorkspaceTxError` rejects it in mutation.ts before
/// routing. A Rust hub over the same signed workspace must neither propose
/// the payment nor forget it.
#[test]
fn the_proposal_window_defers_a_payment_frozen_by_a_signed_settlement() {
    let (mut left, right) = parties_with_signed_workspace();
    let payment = payment(&left.entity_id, &right.entity_id, 1);
    // Money that the hub holds is no work either until the settlement ends.
    let mut held = payment.clone();
    let AccountTx::DirectPayment {
        delivery_mode,
        trusted_gateway_entity_id,
        ..
    } = &mut held
    else {
        unreachable!()
    };
    *delivery_mode = DeliveryMode::Trusted;
    *trusted_gateway_entity_id = Some(left.entity_id.to_string());
    assert!(left.account.held_forward_waits(&held));
    left.account
        .admit_txs(vec![payment.clone()], "signed-workspace")
        .expect("admit");
    let outcome = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose");
    let ProposalOutcome::Idle { dropped } = outcome else {
        panic!("a frozen payment was proposed");
    };
    assert_eq!(dropped.len(), 1);
    assert_eq!(
        dropped[0].rejection.code(),
        "SETTLEMENT_SIGNED_ACCOUNT_FROZEN"
    );
    assert_eq!(
        dropped[0].rejection.message(),
        "SETTLEMENT_SIGNED_ACCOUNT_FROZEN:direct_payment"
    );
    assert_eq!(
        dropped[0].disposition,
        xln_rscore_engine::Disposition::Deferred
    );
    assert!(left.account.pending().is_none());
    assert_eq!(left.account.mempool(), [payment]);
}

/// Parity target: classifyFailedTransaction (transactions.ts) returns
/// 'deferred' before throwCriticalProposalFailure. A matcher swap_resolve held
/// by the signed-settlement freeze must wait, not fail the whole Entity batch.
#[test]
fn the_proposal_window_defers_a_swap_resolve_frozen_by_a_signed_settlement() {
    let (mut left, _right) = parties_with_signed_workspace();
    let resolve = AccountTx::SwapResolve {
        offer_id: "offer-1".to_string(),
        give_token_id: 1,
        want_token_id: 2,
        expected_resting_give_amount: BigInt::from(1),
        give_amount: BigInt::from(0),
        want_amount: BigInt::from(0),
        fee_amount: BigInt::from(0),
        cancel_remainder: true,
        comment: None,
    };
    left.account
        .admit_txs(vec![resolve.clone()], "signed-workspace")
        .expect("admit");
    let outcome = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("a frozen swap_resolve is deferred, not a CriticalProposalFailure");
    let ProposalOutcome::Idle { dropped } = outcome else {
        panic!("a frozen swap_resolve was proposed");
    };
    assert_eq!(
        dropped[0].rejection.message(),
        "SETTLEMENT_SIGNED_ACCOUNT_FROZEN:swap_resolve"
    );
    assert_eq!(
        dropped[0].disposition,
        xln_rscore_engine::Disposition::Deferred
    );
    assert_eq!(left.account.mempool(), [resolve]);
}

/// A frame's effects do not leave the account until the peer has committed
/// it. The proposal carries none; the ack carries them.
#[test]
fn outputs_are_held_until_the_peer_acks() {
    use num_bigint::BigInt as Big;
    use sha3::{Digest as _, Keccak256};
    use xln_rscore_engine::{
        AccountOutput, HtlcHashlock, HtlcLockTx, HtlcResolveOutcome, HtlcResolveTx,
    };

    let (mut left, mut right) = parties();
    let secret_bytes = [0x5a_u8; 32];
    let secret = format!("0x{}", hex::encode(secret_bytes));
    let hashlock_bytes: [u8; 32] = Keccak256::digest(secret_bytes).into();
    let hashlock_text = format!("0x{}", hex::encode(hashlock_bytes));
    let hashlock = HtlcHashlock::parse(&hashlock_text).expect("hashlock");
    let second_secret_bytes = [0x6b_u8; 32];
    let second_secret = format!("0x{}", hex::encode(second_secret_bytes));
    let second_hashlock_bytes: [u8; 32] = Keccak256::digest(second_secret_bytes).into();
    let second_hashlock_text = format!("0x{}", hex::encode(second_hashlock_bytes));
    let second_hashlock = HtlcHashlock::parse(&second_hashlock_text).expect("second hashlock");

    // Height 1: LEFT locks, both sides commit.
    left.account
        .admit_txs(
            vec![
                AccountTx::HtlcLock(HtlcLockTx {
                    lock_id: hashlock_text.clone(),
                    hashlock,
                    timelock: Big::from(1_700_000_900_000_u64),
                    reveal_before_height: 100,
                    amount: Big::from(50),
                    token_id: TokenId::new(1).expect("token"),
                    delivery_mode: None,
                    envelope: None,
                }),
                AccountTx::HtlcLock(HtlcLockTx {
                    lock_id: second_hashlock_text.clone(),
                    hashlock: second_hashlock,
                    timelock: Big::from(1_700_000_900_000_u64),
                    reveal_before_height: 100,
                    amount: Big::from(30),
                    token_id: TokenId::new(1).expect("token"),
                    delivery_mode: None,
                    envelope: None,
                }),
            ],
            "test",
        )
        .expect("admit lock");
    let ProposalOutcome::Proposed(lock_frame) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose lock") else {
        panic!("expected a proposal");
    };
    let lock_frame = *lock_frame;
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&lock_frame.frame, lock_frame.state_hash, lock_frame.hanko),
        &market(),
    )
    .expect("apply lock");
    let IncomingOutcome::Committed { ack_hanko, .. } = outcome else {
        panic!("expected a commit");
    };
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &lock_frame.state_hash,
        &ack_hanko,
        None,
    )
    .expect("ack lock");

    // Height 2: RIGHT resolves with the secret. Its effect is the secret
    // itself, which must not escape before LEFT has committed the frame.
    right
        .account
        .admit_txs(
            vec![
                AccountTx::HtlcResolve(HtlcResolveTx {
                    lock_id: hashlock_text.clone(),
                    outcome: HtlcResolveOutcome::Secret { secret },
                }),
                AccountTx::HtlcResolve(HtlcResolveTx {
                    lock_id: second_hashlock_text.clone(),
                    outcome: HtlcResolveOutcome::Secret {
                        secret: second_secret,
                    },
                }),
            ],
            "test",
        )
        .expect("admit resolve");
    let ProposalOutcome::Proposed(resolve) = propose_account_frame(
        &mut right.account,
        &right.identity,
        1_700_000_000_001,
        7,
        &market(),
    )
    .expect("propose resolve") else {
        panic!("expected a proposal");
    };
    let resolve = *resolve;
    let pending_snapshot = right.account.consensus_snapshot();
    right.account = AccountConsensus::restore_from_checkpoint(
        right.account.replica().clone(),
        pending_snapshot,
        &market(),
    )
    .expect("restore pending resolve before ack");

    // LEFT holds the peer's signed frame, so its own effects are released at
    // commit.
    let outcome = apply_incoming_frame(
        &mut left.account,
        &left.identity,
        right.identity.entity_id(),
        CLOCK,
        incoming_of(&resolve.frame, resolve.state_hash, resolve.hanko),
        &market(),
    )
    .expect("apply resolve");
    let IncomingOutcome::Committed {
        ack_hanko,
        committed_frame,
        ..
    } = outcome
    else {
        panic!("expected a commit");
    };
    let outputs = committed_frame
        .outputs_by_tx
        .iter()
        .flatten()
        .collect::<Vec<_>>();
    assert!(
        outputs
            .iter()
            .any(|output| matches!(output, AccountOutput::HtlcSecret { .. })),
        "{outputs:?}",
    );
    assert_eq!(committed_frame.outputs_by_tx.len(), 2);
    for (row, expected_lock_id) in committed_frame
        .outputs_by_tx
        .iter()
        .zip([hashlock_text.as_str(), second_hashlock_text.as_str()])
    {
        assert!(
            matches!(row.as_slice(), [AccountOutput::HtlcSecret { lock_id, .. }] if lock_id == expected_lock_id),
            "{row:?}",
        );
    }

    // RIGHT only learns the frame is committed when the ack arrives, and that
    // is when its own copy of the effect is released.
    let ack = apply_incoming_ack(
        &mut right.account,
        left.identity.entity_id(),
        2,
        &resolve.state_hash,
        &ack_hanko,
        None,
    )
    .expect("ack resolve");
    let AckOutcome::Committed {
        committed_frame, ..
    } = ack
    else {
        panic!("expected an ack commit, got {ack:?}");
    };
    let outputs = committed_frame
        .outputs_by_tx
        .iter()
        .flatten()
        .collect::<Vec<_>>();
    assert!(
        outputs
            .iter()
            .any(|output| matches!(output, AccountOutput::HtlcSecret { .. })),
        "{outputs:?}",
    );
    assert_eq!(committed_frame.outputs_by_tx.len(), 2);
}

/// A valid signed secret inside the 30-second enforcement reserve never commits
/// off chain. From the beneficiary it is dispute evidence, because we owe that
/// lock. Its payer can only give its own money away, so that frame is refused.
#[test]
fn a_secret_inside_the_enforcement_reserve_requires_dispute_unless_the_payer_reveals() {
    for payer_reveals in [false, true] {
        late_reveal(payer_reveals);
    }
}

fn late_reveal(payer_reveals: bool) {
    use num_bigint::BigInt as Big;
    use sha3::{Digest as _, Keccak256};
    use xln_rscore_engine::{HtlcHashlock, HtlcLockTx, HtlcResolveOutcome, HtlcResolveTx};

    let (mut left, mut right) = parties();
    let secret_bytes = [0x7c_u8; 32];
    let secret = format!("0x{}", hex::encode(secret_bytes));
    let hashlock_bytes: [u8; 32] = Keccak256::digest(secret_bytes).into();
    let hashlock_text = format!("0x{}", hex::encode(hashlock_bytes));
    let timelock = 1_700_000_100_000_u64;
    left.account
        .admit_txs(
            vec![AccountTx::HtlcLock(HtlcLockTx {
                lock_id: hashlock_text.clone(),
                hashlock: HtlcHashlock::parse(&hashlock_text).expect("hashlock"),
                timelock: Big::from(timelock),
                reveal_before_height: 100,
                amount: Big::from(50),
                token_id: TokenId::new(1).expect("token"),
                delivery_mode: None,
                envelope: None,
            })],
            "test",
        )
        .expect("admit lock");
    let ProposalOutcome::Proposed(lock_frame) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose lock") else {
        panic!("expected lock proposal");
    };
    let lock_frame = *lock_frame;
    let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&lock_frame.frame, lock_frame.state_hash, lock_frame.hanko),
        &market(),
    )
    .expect("commit lock") else {
        panic!("expected lock commit");
    };
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &lock_frame.state_hash,
        &ack_hanko,
        None,
    )
    .expect("ack lock");

    let (mut revealer, mut receiver) = if payer_reveals {
        (left, right)
    } else {
        (right, left)
    };
    revealer
        .account
        .admit_txs(
            vec![AccountTx::HtlcResolve(HtlcResolveTx {
                lock_id: hashlock_text.clone(),
                outcome: HtlcResolveOutcome::Secret {
                    secret: secret.clone(),
                },
            })],
            "test",
        )
        .expect("admit secret");
    let ProposalOutcome::Proposed(resolve_frame) = propose_account_frame(
        &mut revealer.account,
        &revealer.identity,
        timelock - 20_000,
        7,
        &market(),
    )
    .expect("propose secret") else {
        panic!("expected secret proposal");
    };
    let resolve_frame = *resolve_frame;
    let outcome = apply_incoming_frame(
        &mut receiver.account,
        &receiver.identity,
        revealer.identity.entity_id(),
        ReceiverClock {
            entity_timestamp: timelock - 10_000,
            finalized_j_height: 7,
        },
        incoming_of(
            &resolve_frame.frame,
            resolve_frame.state_hash,
            resolve_frame.hanko,
        ),
        &market(),
    )
    .expect("deadline disposition");
    assert_eq!(receiver.account.current_height(), 1);
    if payer_reveals {
        assert!(
            matches!(&outcome, IncomingOutcome::Rejected { reason }
                if reason == &format!("HTLC_SECRET_REVEALED_BY_PAYER: lock={hashlock_text}")),
            "{outcome:?}"
        );
        return;
    }
    let IncomingOutcome::DisputeRequired {
        reason,
        evidence_secrets,
        signed_frame,
    } = outcome
    else {
        panic!("expected dispute-required outcome, got {outcome:?}");
    };
    assert!(
        reason.starts_with("HTLC_SECRET_ENFORCEMENT_WINDOW_TOO_SHORT"),
        "{reason}"
    );
    assert_eq!(evidence_secrets.len(), 1);
    assert_eq!(evidence_secrets[0].hashlock, hashlock_text);
    assert_eq!(evidence_secrets[0].secret, secret);
    assert_eq!(signed_frame.state_hash, resolve_frame.state_hash);
}

/// A recovery witness is a second, independent certificate: the receiver
/// rebuilds its Solidity digest, recovers the account counterparty, and only
/// then retains it. The ACK path performs the same check in the other
/// direction before releasing the pending frame's effects.
#[test]
fn counterparty_dispute_hankos_are_verified_on_frame_and_ack() {
    let transformer = [0x77_u8; 20];
    let (mut left, mut right) = parties_with_transformer(Some(transformer));
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected proposal");
    };
    let proposed = *proposed;
    let proposal_dispute = proposed.dispute.clone().expect("proposal dispute");
    assert!(proposed.dispute_signature.is_some());
    assert!(proposed.dispute_hanko.is_some());

    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_with_dispute(&proposed, &left.identity),
        &market(),
    )
    .expect("verified frame");
    let IncomingOutcome::Committed {
        ack_hanko,
        ack_dispute_signature,
        ack_dispute_hanko,
        ..
    } = outcome
    else {
        panic!("expected commit, got {outcome:?}");
    };
    assert!(ack_dispute_signature.is_some());
    assert!(ack_dispute_hanko.is_some());
    let stored = right
        .account
        .counterparty_dispute()
        .expect("stored peer dispute");
    assert_eq!(stored.proof_body_hash, proposal_dispute.proof_body_hash);
    assert_eq!(stored.nonce, proposal_dispute.nonce);

    let left_to_right = envelope(&right.account, left.identity.entity_id());
    let standalone = apply_standalone_dispute(
        &mut right.account,
        &left_to_right,
        CLOCK,
        certify_dispute(&left.identity, &proposal_dispute),
        None,
    )
    .expect("standalone dispute reducer");
    assert_eq!(
        standalone,
        StandaloneInputOutcome::Applied { events: Vec::new() }
    );

    let ack_draft = right
        .account
        .consensus_snapshot()
        .last_outbound_ack
        .and_then(|ack| ack.dispute)
        .expect("ack dispute");
    let ack = apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &proposed.state_hash,
        &ack_hanko,
        Some(certify_dispute(&right.identity, &ack_draft)),
    )
    .expect("verified ack");
    assert!(matches!(ack, AckOutcome::Committed { .. }));
    assert_eq!(
        left.account
            .counterparty_dispute()
            .expect("stored ack dispute")
            .proof_body_hash,
        ack_draft.proof_body_hash,
    );
}

fn propose_recovery_frame(proposer: &mut Party, tx: AccountTx) -> Box<ProposedFrame> {
    proposer.account.admit_txs(vec![tx], "test").expect("admit");
    let timestamp = CLOCK.entity_timestamp - 10 + proposer.account.current_height();
    let outcome = propose_account_frame(
        &mut proposer.account,
        &proposer.identity,
        timestamp,
        CLOCK.finalized_j_height,
        &market(),
    )
    .expect("propose");
    let ProposalOutcome::Proposed(proposed) = outcome else {
        panic!("expected proposal, got {outcome:?}");
    };
    proposed
}

/// A neutral credit or policy change leaves the proof body unchanged. With
/// jNonce zero, the two signers take successive nonces starting at one.
fn certified_recovery_round(proposer: &mut Party, peer: &mut Party, tx: AccountTx) -> [u8; 32] {
    let height = proposer.account.current_height() + 1;
    let proposer_is_left = proposer.identity.entity_id() < peer.identity.entity_id();
    let previous_ack = proposer.account.outbound_ack().cloned();
    let proposed = propose_recovery_frame(proposer, tx);
    assert_eq!(proposed.frame.height, height);
    assert_eq!(
        proposed.bundled_ack,
        previous_ack.filter(|a| a.height + 1 == height)
    );
    let proof = proposer
        .account
        .pending()
        .and_then(|p| p.proposal_dispute())
        .expect("pending proposal retains the presigned recovery proof");
    assert_eq!(proof.nonce, height);
    assert_eq!(proof.proposer_is_left, proposer_is_left);
    assert_eq!(proof.hanko, proposed.dispute_hanko);
    assert!(proposed.dispute_signature.is_some());
    let incoming = incoming_with_dispute(&proposed, &proposer.identity);
    assert_eq!(
        incoming.dispute.as_ref().and_then(|d| d.hanko.as_ref()),
        proof.hanko.as_ref()
    );
    let body = proof.proof_body_hash;
    let committed = apply_incoming_frame(
        &mut peer.account,
        &peer.identity,
        proposer.identity.entity_id(),
        CLOCK,
        incoming.clone(),
        &market(),
    )
    .expect("accept signed proposal");
    let IncomingOutcome::Committed {
        ack_hanko,
        ack_dispute_signature: Some(_),
        ack_dispute_hanko: Some(ack_proof_hanko),
        ..
    } = committed
    else {
        panic!("expected fresh ACK proof, got {committed:?}");
    };
    assert_eq!(
        peer.account.counterparty_dispute(),
        incoming.dispute.as_ref()
    );
    let ack = peer
        .account
        .outbound_ack()
        .and_then(|a| a.dispute.clone())
        .expect("ACK proof");
    assert_eq!(ack.hash, proof.hash, "an ACK signs the proof it accepts");
    assert_eq!(ack.nonce, proof.nonce);
    assert_eq!(ack.proposer_is_left, proposer_is_left);
    assert_eq!(ack.proof_body_hash, body);
    assert_eq!(ack.hanko.as_ref(), Some(&ack_proof_hanko));
    let signed_ack = certify_dispute(&peer.identity, &ack);
    assert_eq!(signed_ack.hanko, ack.hanko);
    let result = apply_incoming_ack(
        &mut proposer.account,
        peer.identity.entity_id(),
        height,
        &proposed.state_hash,
        &ack_hanko,
        Some(signed_ack.clone()),
    )
    .expect("accept signed ACK");
    assert!(matches!(result, AckOutcome::Committed { .. }), "{result:?}");
    assert_eq!(proposer.account.counterparty_dispute(), Some(&signed_ack));
    assert_eq!(proposer.account.current_height(), height);
    assert_eq!(peer.account.current_height(), height);

    // At-least-once delivery must resend the exact certified ACK, even
    // though a new proposal for the same proof body now needs a fresh nonce.
    let cursor = peer.account.next_proof_nonce();
    let retried = apply_incoming_frame(
        &mut peer.account,
        &peer.identity,
        proposer.identity.entity_id(),
        CLOCK,
        incoming,
        &market(),
    )
    .expect("duplicate proposal");
    let IncomingOutcome::Duplicate {
        ack_hanko: replayed,
        ack_dispute,
        ..
    } = retried
    else {
        panic!("expected cached ACK, got {retried:?}");
    };
    assert_eq!(replayed, ack_hanko);
    assert_eq!(ack_dispute.as_deref(), Some(&ack));
    assert_eq!(peer.account.next_proof_nonce(), cursor);
    body
}

#[test]
fn a_parent_selected_candidate_supersedes_the_peer_ack_on_a_neutral_policy_update() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    let policy = |version| AccountTx::RebalancePolicy {
        notice_period_seconds: None,
        token_id: 1,
        policy_version: version,
        base_fee: BigInt::from(version),
        liquidity_fee_bps: BigInt::from(375),
        gas_fee: BigInt::from(23),
    };
    let body = certified_recovery_round(&mut left, &mut right, policy(1));
    assert_eq!(
        certified_recovery_round(&mut left, &mut right, policy(2)),
        body
    );
}

fn credit_limit(amount: i64) -> AccountTx {
    AccountTx::SetCreditLimit {
        token_id: TokenId::new(1).expect("token"),
        amount: BigInt::from(amount),
    }
}

/// Mirror both three-frame sequences in ack-dispute-nonce.test.ts.
/// After A -> B, B holds the higher nonce but its ACK names A as proposer.
/// Reversing direction therefore exercises the role check in isolation.
#[test]
fn ack_and_proposal_supersede_peer_proofs_for_both_proposer_roles() {
    for starts_left in [true, false] {
        for reverse_again in [true, false] {
            let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
            let (a, b) = if starts_left {
                (&mut left, &mut right)
            } else {
                (&mut right, &mut left)
            };
            let body = certified_recovery_round(a, b, credit_limit(10_000));
            assert_eq!(certified_recovery_round(b, a, credit_limit(20_000)), body);
            let (proposer, peer) = if reverse_again { (a, b) } else { (b, a) };
            assert_eq!(
                certified_recovery_round(proposer, peer, credit_limit(30_000)),
                body
            );
        }
    }
}

#[test]
fn pending_ack_requires_the_local_proposer_role_and_our_own_proof_at_an_equal_nonce() {
    for local_is_left in [true, false] {
        let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
        let (local, peer) = if local_is_left {
            (&mut left, &mut right)
        } else {
            (&mut right, &mut left)
        };
        let old_body = certified_recovery_round(peer, local, credit_limit(10_000));
        let pay = payment(&local.entity_id, &peer.entity_id, 1);
        let proposed = propose_recovery_frame(local, pay);
        let draft = proposed.dispute.as_ref().expect("new proposal proof");
        assert_ne!(draft.proof_body_hash, old_body);
        assert_eq!(draft.nonce, 2);
        let outcome = apply_incoming_frame(
            &mut peer.account,
            &peer.identity,
            local.identity.entity_id(),
            CLOCK,
            incoming_with_dispute(&proposed, &local.identity),
            &market(),
        )
        .expect("peer accepts proposal");
        let IncomingOutcome::Committed {
            ack_hanko,
            ack_dispute: Some(ack),
            ..
        } = outcome
        else {
            panic!("expected certified ACK, got {outcome:?}");
        };
        let honest = certify_dispute(&peer.identity, &ack);
        let submit = |local: &mut Party, proof| {
            apply_incoming_ack(
                &mut local.account,
                peer.identity.entity_id(),
                proposed.frame.height,
                &proposed.state_hash,
                &ack_hanko,
                proof,
            )
            .expect("ACK verdict")
        };
        let before = local.account.entity_account_leaf().expect("before");
        // Each alternative carries a valid peer signature over its own digest.
        for (nonce, role, body, reason) in [
            (
                3,
                !local_is_left,
                draft.proof_body_hash,
                "DISPUTE_HANKO_PROPOSER_ROLE_MISMATCH",
            ),
            (
                2,
                local_is_left,
                old_body,
                "DISPUTE_HANKO_DOES_NOT_SUPERSEDE_LOCAL_PROOF",
            ),
            (
                1,
                local_is_left,
                draft.proof_body_hash,
                "DISPUTE_HANKO_DOES_NOT_SUPERSEDE_LOCAL_PROOF",
            ),
        ] {
            let mut proof = honest.clone();
            proof.nonce = nonce;
            proof.proposer_is_left = role;
            proof.proof_body_hash = body;
            resign_dispute(&local.account, &peer.identity, &mut proof);
            let verdict = submit(local, Some(proof));
            assert!(
                matches!(&verdict, AckOutcome::Rejected { reason: error } if error.starts_with(reason)),
                "{verdict:?}"
            );
        }
        assert!(
            matches!(submit(local, None), AckOutcome::Rejected { reason } if reason.starts_with("DISPUTE_HANKO_REQUIRED:"))
        );
        assert_eq!(local.account.entity_account_leaf().expect("after"), before);
        assert_eq!(
            local.account.pending().expect("still pending").state_hash,
            proposed.state_hash
        );
        assert!(matches!(
            submit(local, Some(honest.clone())),
            AckOutcome::Committed { height: 2, .. }
        ));
        assert!(matches!(
            submit(local, Some(honest)),
            AckOutcome::Accepted { height: 2 }
        ));
    }
}

#[test]
fn conflicting_proposal_must_beat_the_live_proof_before_rolling_back_right() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    let previous = certified_recovery_round(&mut left, &mut right, credit_limit(10_000));
    let pay = payment(&right.entity_id, &left.entity_id, 1);
    let pending = propose_recovery_frame(&mut right, pay);
    let local = pending.dispute.as_ref().expect("RIGHT proof");
    assert_ne!(local.proof_body_hash, previous);
    assert_eq!((local.nonce, local.proposer_is_left), (2, false));
    let proposed = propose_recovery_frame(&mut left, credit_limit(20_000));
    let incoming = incoming_with_dispute(&proposed, &left.identity);
    let peer = incoming.dispute.as_ref().expect("LEFT proof");
    assert_eq!(peer.proof_body_hash, previous);
    assert_eq!((peer.nonce, peer.proposer_is_left), (2, true));
    let submit = |right: &mut Party, frame| {
        apply_incoming_frame(
            &mut right.account,
            &right.identity,
            left.identity.entity_id(),
            CLOCK,
            frame,
            &market(),
        )
        .expect("frame verdict")
    };
    let before = right.account.entity_account_leaf().expect("before");
    // The previously stored peer proof still covers this body, but cannot
    // displace the different local proof already signed for the losing frame.
    let required = "DISPUTE_HANKO_REQUIRED_TO_REPLACE_PENDING_FRAME: localNonce=2";
    let mut missing = incoming.clone();
    missing.dispute = None;
    assert!(
        matches!(submit(&mut right, missing), IncomingOutcome::DisputeRequired { reason, .. }
        if reason == required)
    );
    let mut weaker = incoming.clone();
    let dispute = weaker.dispute.as_mut().expect("peer proof");
    dispute.nonce = 1;
    resign_dispute(&right.account, &left.identity, dispute);
    let verdict = submit(&mut right, weaker);
    assert!(
        matches!(&verdict, IncomingOutcome::DisputeRequired { reason, .. } if reason == required),
        "{verdict:?}"
    );
    assert_eq!(right.account.entity_account_leaf().expect("after"), before);
    assert_eq!(
        right.account.pending().expect("intact").state_hash,
        pending.state_hash
    );
    assert_eq!(right.account.rollback_count(), 0);
    assert!(matches!(
        submit(&mut right, incoming),
        IncomingOutcome::Committed {
            height: 2,
            rolled_back: Some(_),
            ..
        }
    ));
    assert_eq!(right.account.rollback_count(), 1);
}

#[test]
fn unchanged_body_allows_an_omitted_ack_proof_and_reuses_the_newer_local_certificate() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    certified_recovery_round(&mut left, &mut right, credit_limit(10_000));
    let proposal = propose_recovery_frame(&mut left, credit_limit(20_000));
    let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_with_dispute(&proposal, &left.identity),
        &market(),
    )
    .expect("second proposal") else {
        panic!("expected ACK");
    };
    let ack = apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        2,
        &proposal.state_hash,
        &ack_hanko,
        None,
    )
    .expect("same body ACK");
    assert!(
        matches!(ack, AckOutcome::Committed { height: 2, .. }),
        "{ack:?}"
    );
    let newer = left
        .account
        .dispute()
        .expect("retained local proof")
        .clone();
    assert_eq!(newer.nonce, 2);
    assert!(newer.hanko.is_some());
    assert_eq!(
        left.account
            .counterparty_dispute()
            .expect("older peer proof")
            .nonce,
        1
    );
    let cursor = left.account.next_proof_nonce();
    let next = propose_recovery_frame(&mut left, credit_limit(30_000));
    assert_eq!(next.dispute.as_ref(), Some(&newer));
    assert!(next.dispute_signature.is_none());
    assert!(next.dispute_hanko.is_none());
    assert_eq!(left.account.next_proof_nonce(), cursor);
}

#[test]
fn a_fresh_proposal_cannot_pair_a_current_frame_with_a_retired_dispute_signer() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    let proposed = propose_recovery_frame(&mut left, credit_limit(10_000));
    let mut incoming = incoming_with_dispute(&proposed, &left.identity);
    let old_key = [0x35; 32];
    let old_board =
        SigningIdentity::lazy_from_key(old_key, "old", 1, 1, BoardDelays::default()).unwrap();
    let owner = *left.identity.entity_id();
    let authority = CertifiedBoardAuthority {
        entity_id: owner,
        registered_board_hash: owner,
        previous_board_hash: *old_board.entity_id(),
        previous_board_valid_until: CLOCK.entity_timestamp / 1_000 + 1,
        previous_board_hash_2: [0; 32],
        previous_board_valid_until_2: 0,
        board_epoch: 2,
    };
    let proof = incoming.dispute.as_mut().expect("proposal proof");
    let old_hanko =
        build_single_signer_hanko(&owner, &proof.hash, &old_key, 1, 1, BoardDelays::default())
            .unwrap();
    xln_rscore_engine::verify_dispute_hanko_with_authority(
        &old_hanko,
        &proof.hash,
        &owner,
        Some(&authority),
        CLOCK.entity_timestamp,
        true,
    )
    .expect("a historical ACK could still use this signature");
    proof.hanko = Some(old_hanko);
    let context = xln_rscore_engine::IncomingFrameSecurityContext {
        clock: CLOCK,
        owning_entity_is_hub: false,
        peer_certified_board_authority: Some(&authority),
        local_certified_board_authority: None,
        refusal_reason: None,
    };
    let envelope = envelope(&right.account, &owner);
    let submit = |right: &mut Party, input| {
        xln_rscore_engine::apply_incoming_frame_with_authority(
            &mut right.account,
            &right.identity,
            &envelope,
            input,
            &market(),
            context,
        )
        .expect("proposal verdict")
    };
    let rejected = submit(&mut right, incoming);
    assert!(
        matches!(&rejected, IncomingOutcome::Rejected { reason }
        if reason == &StateError::BoardAuthorityUnavailable.to_string()),
        "{rejected:?}"
    );
    assert_eq!(right.account.current_height(), 0);
    assert!(matches!(
        submit(&mut right, incoming_with_dispute(&proposed, &left.identity)),
        IncomingOutcome::Committed { height: 1, .. }
    ));
}

/// A valid frame certificate does not bless its attached dispute witness. A
/// foreign signer and a role bit changed underneath the original signature
/// are both rejected before replay, leaving the account at H=0.
#[test]
fn a_forged_or_retargeted_dispute_hanko_is_refused_before_frame_replay() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77_u8; 20]));
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected proposal");
    };
    let proposed = *proposed;

    let mut wrong_signer = incoming_with_dispute(&proposed, &left.identity);
    let draft = proposed.dispute.as_ref().expect("dispute");
    wrong_signer.dispute.as_mut().expect("wire dispute").hanko = Some(
        right
            .identity
            .sign_frame(&draft.hash)
            .expect("foreign signature"),
    );
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        wrong_signer,
        &market(),
    )
    .expect("foreign dispute signer is an Account input rejection");
    assert!(matches!(
        outcome,
        IncomingOutcome::Rejected { reason }
            if reason.starts_with("ACCOUNT_INPUT_DISPUTE_HANKO_INVALID")
    ));
    assert_eq!(right.account.current_height(), 0);

    let mut wrong_role = incoming_with_dispute(&proposed, &left.identity);
    let dispute = wrong_role.dispute.as_mut().expect("wire dispute");
    dispute.proposer_is_left = !dispute.proposer_is_left;
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        wrong_role,
        &market(),
    )
    .expect("retargeted role is an Account input rejection");
    assert!(matches!(
        outcome,
        IncomingOutcome::Rejected { reason }
            if reason.starts_with("ACCOUNT_INPUT_DISPUTE_HANKO_INVALID")
                || reason == "ACCOUNT_BOARD_AUTHORITY_UNAVAILABLE"
    ));
    assert_eq!(right.account.current_height(), 0);
}

/// Even a genuine Hanko by the correct counterparty is not enough: its proof
/// body must be the body Rust independently derives from the replayed frame.
#[test]
fn a_signed_dispute_for_another_proof_body_is_refused() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77_u8; 20]));
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected proposal");
    };
    let proposed = *proposed;
    let mut incoming = incoming_with_dispute(&proposed, &left.identity);
    let dispute = incoming.dispute.as_mut().expect("wire dispute");
    dispute.proof_body_hash[0] ^= 0x01;
    resign_dispute(&right.account, &left.identity, dispute);

    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming,
        &market(),
    )
    .expect("valid signature, invalid candidate binding");
    let IncomingOutcome::Rejected { reason } = outcome else {
        panic!("expected rejection, got {outcome:?}");
    };
    assert!(
        reason.starts_with("ACCOUNT_INPUT_FRAME_GENESIS_INVALID:DISPUTE_HANKO_PROOFBODY_MISMATCH"),
        "{reason}"
    );
    assert_eq!(right.account.current_height(), 0);
    assert!(right.account.counterparty_dispute().is_none());
}

/// A frame whose nonce skips ahead, or that no safe integer can hold, is a typed
/// reject before the witness is stored.
#[test]
fn a_frame_moves_the_proof_nonce_by_a_bounded_step() {
    const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let outcome = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose");
    let ProposalOutcome::Proposed(proposed) = outcome else {
        panic!("expected proposal");
    };
    let mut incoming = incoming_with_dispute(&proposed, &left.identity);
    let highest = right.account.next_proof_nonce() + 1_000;
    let skips =
        |nonce: u64| format!("DISPUTE_HANKO_NONCE_SKIPS_AHEAD: received={nonce} highest={highest}");
    let out_of_shape = |nonce: u64| format!("SHAPE_INVALID:PROOF_NONCE:{nonce}");
    for (nonce, refused) in [
        (highest + 1, Some(skips(highest + 1))),
        (MAX_SAFE_INTEGER - 1, Some(skips(MAX_SAFE_INTEGER - 1))),
        (MAX_SAFE_INTEGER, Some(out_of_shape(MAX_SAFE_INTEGER))),
        (
            MAX_SAFE_INTEGER + 1,
            Some(out_of_shape(MAX_SAFE_INTEGER + 1)),
        ),
        (highest, None),
    ] {
        let dispute = incoming.dispute.as_mut().expect("wire dispute");
        dispute.nonce = nonce;
        resign_dispute(&right.account, &left.identity, dispute);
        let outcome = apply_incoming_frame(
            &mut right.account,
            &right.identity,
            left.identity.entity_id(),
            CLOCK,
            incoming.clone(),
            &market(),
        )
        .expect("a nonce is never a fault");
        let Some(refused) = refused else {
            assert!(matches!(outcome, IncomingOutcome::Committed { .. }));
            assert_eq!(
                right.account.counterparty_dispute().expect("stored").nonce,
                nonce
            );
            return;
        };
        let expected = format!("ACCOUNT_INPUT_DISPUTE_HANKO_INVALID:{refused}");
        assert!(
            matches!(&outcome, IncomingOutcome::Rejected { reason } if *reason == expected),
            "{outcome:?}"
        );
        assert!(right.account.counterparty_dispute().is_none());
    }
}

/// A current-frame retry must carry the exact peer proposal certificate
/// retained at commit. Missing or substituted bytes are protocol errors,
/// while the exact retry is a no-op that re-sends the retained local ACK.
#[test]
fn duplicate_current_frame_requires_exact_counterparty_hanko() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77_u8; 20]));
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected proposal");
    };
    let proposed = *proposed;
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_with_dispute(&proposed, &left.identity),
        &market(),
    )
    .expect("frame");
    let IncomingOutcome::Committed { ack_hanko, .. } = outcome else {
        panic!("expected commit");
    };
    let ack_draft = right
        .account
        .consensus_snapshot()
        .last_outbound_ack
        .and_then(|ack| ack.dispute)
        .expect("ack dispute");
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &proposed.state_hash,
        &ack_hanko,
        Some(certify_dispute(&right.identity, &ack_draft)),
    )
    .expect("ack");

    let right_leaf = right.account.entity_account_leaf().expect("right leaf");
    let mut malformed_dispute = incoming_with_dispute(&proposed, &left.identity);
    malformed_dispute.dispute.as_mut().expect("dispute").hanko = Some(Vec::new());
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        malformed_dispute,
        &market(),
    )
    .expect("malformed dispute remains a typed rejection before replay classification");
    assert!(matches!(
        outcome,
        IncomingOutcome::Rejected { reason }
            if reason == "ACCOUNT_INPUT_DISPUTE_HANKO_INVALID:SHAPE_INVALID:HANKO_MISSING"
    ));

    let mut missing = incoming_with_dispute(&proposed, &left.identity);
    missing.frame_hanko = None;
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        missing,
        &market(),
    )
    .expect("missing current-frame certificate is a typed rejection");
    assert!(matches!(
        outcome,
        IncomingOutcome::Rejected { reason }
            if reason == "ACCOUNT_INPUT_FRAME_HANKO_MISSING"
    ));

    let mut substituted = incoming_with_dispute(&proposed, &left.identity);
    substituted.frame_hanko = Some(
        right
            .identity
            .sign_frame(&proposed.state_hash)
            .expect("well-formed substitute certificate"),
    );
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        substituted,
        &market(),
    )
    .expect("substituted current-frame certificate is a typed rejection");
    assert!(matches!(
        outcome,
        IncomingOutcome::Rejected { reason }
            if reason == "ACCOUNT_INPUT_FRAME_HANKO_CONFLICT"
    ));

    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_with_dispute(&proposed, &left.identity),
        &market(),
    )
    .expect("exact current-frame retry");
    let IncomingOutcome::Duplicate {
        ack_hanko: retried_ack_hanko,
        height: 1,
        ..
    } = outcome
    else {
        panic!("expected exact duplicate");
    };
    assert_eq!(retried_ack_hanko, ack_hanko);
    assert_eq!(
        right
            .account
            .entity_account_leaf()
            .expect("right leaf after"),
        right_leaf,
    );

    let left_leaf = left.account.entity_account_leaf().expect("left leaf");
    let mut obsolete_dispute = certify_dispute(&right.identity, &ack_draft);
    obsolete_dispute.hanko = Some(vec![0]);
    let ack = apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &proposed.state_hash,
        &ack_hanko,
        Some(obsolete_dispute),
    )
    .expect("repeated ack validates its witness");
    assert!(matches!(
        ack,
        AckOutcome::Rejected { reason }
            if reason.starts_with("ACCOUNT_INPUT_DISPUTE_HANKO_INVALID")
    ));
    assert_eq!(
        left.account.entity_account_leaf().expect("left leaf after"),
        left_leaf,
    );
}

#[test]
fn exact_dispute_hash_is_account_bound_before_mutation() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77_u8; 20]));
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected proposal");
    };
    let mut incoming = incoming_with_dispute(&proposed, &left.identity);
    incoming.dispute.as_mut().expect("dispute").hash[0] ^= 0x01;
    let leaf = right.account.entity_account_leaf().expect("leaf before");
    let exact_envelope = envelope(&right.account, left.identity.entity_id());

    let outcome = apply_exact_incoming_frame(
        &mut right.account,
        &right.identity,
        &exact_envelope,
        CLOCK,
        incoming,
        &market(),
        false,
    )
    .expect("wrong wire hash is an Account input rejection, not an engine failure");
    assert!(matches!(
        outcome,
        IncomingOutcome::Rejected { reason }
            if reason == "ACCOUNT_INPUT_DISPUTE_HANKO_INVALID:HASH_MISMATCH"
    ));
    assert_eq!(right.account.current_height(), 0);
    assert_eq!(
        right.account.entity_account_leaf().expect("leaf after"),
        leaf
    );
}

#[test]
fn envelope_sentinels_precede_mutation_and_watch_seed_absence_is_preserved() {
    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit");
    let ProposalOutcome::Proposed(proposed) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose") else {
        panic!("expected proposal");
    };
    let incoming = incoming_of(&proposed.frame, proposed.state_hash, proposed.hanko.clone());
    let leaf = right.account.entity_account_leaf().expect("leaf before");
    let mut wrong = envelope(&right.account, left.identity.entity_id());
    wrong.dispute_config = AccountDisputeConfig::new(11, 10).expect("sentinel config");

    let rejected = apply_exact_incoming_frame(
        &mut right.account,
        &right.identity,
        &wrong,
        CLOCK,
        incoming.clone(),
        &market(),
        false,
    )
    .expect("envelope mismatch is a typed rejection");
    assert!(matches!(
        rejected,
        IncomingOutcome::Rejected { reason }
            if reason == "ACCOUNT_INPUT_DISPUTE_CONFIG_MISMATCH"
    ));
    assert_eq!(right.account.current_height(), 0);
    assert_eq!(
        right
            .account
            .entity_account_leaf()
            .expect("leaf after reject"),
        leaf
    );

    let mut seed_absent = envelope(&right.account, left.identity.entity_id());
    seed_absent.watch_seed = None;
    let committed = apply_exact_incoming_frame(
        &mut right.account,
        &right.identity,
        &seed_absent,
        CLOCK,
        incoming,
        &market(),
        false,
    )
    .expect("omitted seed remains absent instead of being defaulted");
    assert!(matches!(
        committed,
        IncomingOutcome::Committed { height: 1, .. }
    ));
    assert_eq!(right.account.current_height(), 1);
}

#[test]
fn standalone_ack_replay_boundaries_match_typescript_certificate_gates() {
    let (mut left, mut right) = parties();
    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 25)], "test")
        .expect("admit first");
    let ProposalOutcome::Proposed(first) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose first") else {
        panic!("expected first proposal");
    };
    let first = *first;
    let committed = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&first.frame, first.state_hash, first.hanko),
        &market(),
    )
    .expect("commit first on receiver");
    let IncomingOutcome::Committed { ack_hanko, .. } = committed else {
        panic!("expected first commit");
    };
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        1,
        &first.state_hash,
        &ack_hanko,
        None,
    )
    .expect("commit first on proposer");

    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 5)], "test")
        .expect("admit second");
    let ProposalOutcome::Proposed(second) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_001,
        7,
        &market(),
    )
    .expect("propose second") else {
        panic!("expected second proposal");
    };
    let second = *second;
    let left_leaf = left.account.entity_account_leaf().expect("left leaf");
    let pending_hash = left.account.pending().expect("pending second").state_hash;
    let left_envelope = envelope(&left.account, right.identity.entity_id());

    let repeated = apply_exact_incoming_ack(
        &mut left.account,
        &left_envelope,
        IncomingAck {
            height: 1,
            frame_hash: first.state_hash,
            frame_hanko: Some(ack_hanko.clone()),
            dispute: None,
        },
        false,
    )
    .expect("exact current ACK is accepted without touching the pending frame");
    assert!(matches!(repeated, AckOutcome::Accepted { height: 1 }));
    assert_eq!(
        left.account
            .pending()
            .expect("pending survives repeat")
            .state_hash,
        pending_hash,
    );

    for frame_hanko in [None, Some(vec![0])] {
        let repeated = apply_exact_incoming_ack(
            &mut left.account,
            &left_envelope,
            IncomingAck {
                height: 1,
                frame_hash: [0x44; 32],
                frame_hanko,
                dispute: None,
            },
            false,
        )
        .expect("a non-current ACK is rejected");
        assert!(matches!(repeated, AckOutcome::Rejected { .. }));
    }
    let invalid_active = apply_exact_incoming_ack(
        &mut left.account,
        &left_envelope,
        IncomingAck {
            height: 2,
            frame_hash: second.state_hash,
            frame_hanko: Some(vec![0]),
            dispute: None,
        },
        false,
    )
    .expect("bad active ACK certificate is an Account input rejection");
    assert!(matches!(
        invalid_active,
        AckOutcome::Rejected { reason }
            if reason.starts_with("ACCOUNT_INPUT_FRAME_HANKO_INVALID")
    ));
    assert_eq!(
        left.account.entity_account_leaf().expect("left leaf"),
        left_leaf
    );
    assert_eq!(
        left.account.pending().expect("pending survives").state_hash,
        pending_hash,
    );

    let second_commit = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming_of(&second.frame, second.state_hash, second.hanko.clone()),
        &market(),
    )
    .expect("commit second on receiver");
    let IncomingOutcome::Committed {
        ack_hanko: second_ack_hanko,
        ..
    } = second_commit
    else {
        panic!("expected second commit");
    };
    apply_incoming_ack(
        &mut left.account,
        right.identity.entity_id(),
        2,
        &second.state_hash,
        &second_ack_hanko,
        None,
    )
    .expect("commit second on proposer");

    let right_leaf = right.account.entity_account_leaf().expect("right leaf");
    let right_envelope = envelope(&right.account, left.identity.entity_id());
    let delayed_predecessor_hanko = left
        .identity
        .sign_frame(&first.state_hash)
        .expect("sign predecessor ACK");
    let delayed = apply_exact_incoming_ack(
        &mut right.account,
        &right_envelope,
        IncomingAck {
            height: 1,
            frame_hash: first.state_hash,
            frame_hanko: Some(delayed_predecessor_hanko.clone()),
            dispute: None,
        },
        false,
    )
    .expect("authenticated immediate predecessor ACK is an idempotent no-op");
    assert!(matches!(delayed, AckOutcome::Accepted { height: 1 }));
    assert_eq!(right.account.current_height(), 2);
    assert_eq!(
        right.account.entity_account_leaf().expect("right leaf"),
        right_leaf
    );

    left.account
        .admit_txs(vec![payment(&left.entity_id, &right.entity_id, 1)], "test")
        .expect("admit third");
    let ProposalOutcome::Proposed(third) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_002,
        7,
        &market(),
    )
    .expect("propose third") else {
        panic!("expected third proposal");
    };
    let bundled = xln_rscore_engine::apply_incoming_ack_frame(
        &mut right.account,
        &right.identity,
        &right_envelope,
        CLOCK,
        IncomingAck {
            height: 1,
            frame_hash: first.state_hash,
            frame_hanko: Some(delayed_predecessor_hanko.clone()),
            dispute: None,
        },
        incoming_of(&third.frame, third.state_hash, third.hanko.clone()),
        &market(),
        false,
    )
    .expect("stale ACK cannot authorize a bundled successor");
    assert!(matches!(
        bundled,
        AckFrameOutcome::Rejected {
            phase: xln_rscore_engine::AckFramePhase::Ack,
            ..
        }
    ));
    assert_eq!(right.account.current_height(), 2);
    assert_eq!(
        right.account.entity_account_leaf().expect("right leaf"),
        right_leaf
    );

    for (height, frame_hash, frame_hanko) in [
        (1, [0x55; 32], Some(vec![0])),
        (2, second.state_hash, Some(vec![0])),
    ] {
        let invalid = apply_exact_incoming_ack(
            &mut right.account,
            &right_envelope,
            IncomingAck {
                height,
                frame_hash,
                frame_hanko,
                dispute: None,
            },
            false,
        )
        .expect("only exact authenticated current/predecessor ACKs are no-ops");
        assert!(matches!(invalid, AckOutcome::Rejected { .. }));
    }
    let future = apply_exact_incoming_ack(
        &mut right.account,
        &right_envelope,
        IncomingAck {
            height: 4,
            frame_hash: [0x66; 32],
            frame_hanko: Some(vec![0]),
            dispute: None,
        },
        false,
    )
    .expect("unmatched future ACK is an Account input rejection");
    assert!(matches!(
        future,
        AckOutcome::Rejected { reason }
            if reason == "ACCOUNT_INPUT_ACK_UNMATCHED:4:none"
    ));
    assert_eq!(
        right.account.entity_account_leaf().expect("right leaf"),
        right_leaf
    );
}

fn market() -> std::sync::Arc<xln_rscore_engine::SwapMarketPolicy> {
    std::sync::Arc::default()
}

#[test]
fn certified_settlement_hankos_replace_the_pre_admitted_unsigned_tx() {
    let (mut left, _) = parties();
    let unsigned = AccountTx::SettleTransition {
        data: CanonicalValue::Object(vec![
            ("kind".into(), CanonicalValue::String("hanko".into())),
            (
                "settlementHash".into(),
                CanonicalValue::String(format!("0x{}", "11".repeat(32))),
            ),
            (
                "postProof".into(),
                CanonicalValue::Object(vec![(
                    "disputeHash".into(),
                    CanonicalValue::String(format!("0x{}", "22".repeat(32))),
                )]),
            ),
        ]),
    };
    let draft = SettlementHankoDraft {
        tx: unsigned.clone(),
        settlement_hash: Some([0x11; 32]),
        dispute_hash: Some([0x22; 32]),
        settlement_nonce: 1,
        proof_nonce: 2,
    };
    left.account
        .admit_txs(vec![unsigned.clone()], "settlement-unsigned-test")
        .expect("pre-admit unsigned transition");
    let before = left.account.entity_account_leaf().expect("unsigned leaf");

    left.account
        .attach_certified_settlement_hanko(draft, Some(&[0x31, 0x32]), Some(&[0x41, 0x42]))
        .expect("attach certified witnesses");

    assert_eq!(left.account.mempool().len(), 1, "one canonical transition");
    assert_ne!(
        left.account.mempool()[0],
        unsigned,
        "witness bytes attached"
    );
    assert_eq!(
        canonical_tx_value(&left.account.mempool()[0]).expect("signed canonical tx"),
        canonical_tx_value(&unsigned).expect("unsigned canonical tx"),
    );
    assert_eq!(
        left.account.entity_account_leaf().expect("signed leaf"),
        before,
        "post-certification witness attachment must not move Account leaf",
    );
}

#[test]
fn mempool_overflow_names_only_rejected_admission_and_keeps_prior_queue() {
    let (mut left, right) = parties();
    let tx = payment(&left.entity_id, &right.entity_id, 1);
    left.account
        .admit_txs(vec![tx.clone(); ACCOUNT_MEMPOOL_SIZE - 1], "capacity seed")
        .expect("9999 genuine intents fit");
    let error = left
        .account
        .admit_txs(vec![tx.clone(), tx.clone()], "capacity boundary")
        .expect_err("10001st intent must reject");
    assert!(
        error
            .to_string()
            .starts_with("ACCOUNT_MEMPOOL_ADMISSION_REJECTED:1:"),
        "{error}"
    );
    assert_eq!(left.account.mempool().len(), ACCOUNT_MEMPOOL_SIZE - 1);
    left.account
        .admit_txs(vec![tx], "after exact eviction")
        .expect("the accepted sibling still fits after removing only index 1");
    assert_eq!(left.account.mempool().len(), ACCOUNT_MEMPOOL_SIZE);
}

#[test]
fn review_2_chain_selected_unacked_proposal_is_not_retained_in_account() {
    let (mut alice, bob) = parties_with_transformer(Some([0x77; 20]));
    let mut snapshot = alice.account.consensus_snapshot();
    snapshot.next_proof_nonce = 8;
    alice.account = AccountConsensus::restore_from_checkpoint(
        alice.account.replica().clone(),
        snapshot,
        &market(),
    )
    .unwrap();
    let committed =
        xln_rscore_engine::proof_body_hash(alice.account.replica(), &[0x77; 20]).unwrap();
    let tx = payment(&alice.entity_id, &bob.entity_id, 1);
    alice.account.admit_txs(vec![tx], "review-2").unwrap();
    let ProposalOutcome::Proposed(proposal) = propose_account_frame(
        &mut alice.account,
        &alice.identity,
        CLOCK.entity_timestamp,
        7,
        &market(),
    )
    .unwrap() else {
        panic!("N8 proposal");
    };
    let proof = proposal.dispute.unwrap();
    assert_eq!(proof.nonce, 8);
    assert_ne!(proof.proof_body_hash, committed);
    assert!(
        proposal.dispute_hanko.is_some(),
        "Bob holds Alice's proposal signature without ACKing"
    );
    alice
        .account
        .apply_entity_dispute_started(xln_rscore_engine::AccountDisputeStartedFinality {
            j_nonce: proof.nonce,
            active_dispute: CanonicalValue::Object(vec![
                ("observedOnChain".into(), CanonicalValue::Bool(true)),
                (
                    "initialProofbodyHash".into(),
                    CanonicalValue::String(entity_hex(&proof.proof_body_hash)),
                ),
                (
                    "initialNonce".into(),
                    CanonicalValue::Number(
                        xln_rscore_engine::CanonicalNumber::try_from_u64(proof.nonce).unwrap(),
                    ),
                ),
            ]),
        })
        .unwrap();
    assert!(
        alice.account.pending().is_none(),
        "Entity queues the authenticated exit; Account must discard the uncommitted proposal"
    );
}

fn credit_limit_tx(amount: i64) -> AccountTx {
    AccountTx::SetCreditLimit {
        token_id: TokenId::new(1).expect("token"),
        amount: BigInt::from(amount),
    }
}

#[test]
fn superseding_ack_and_proposal_nonces_advance_on_both_sides() {
    for left_starts in [true, false] {
        for role in ["ack", "proposal"] {
            let (left, right) = parties_with_transformer(Some([0x77; 20]));
            let (mut proposer, mut accepter) = if left_starts {
                (left, right)
            } else {
                (right, left)
            };
            certified_recovery_round(&mut proposer, &mut accepter, credit_limit_tx(10_000));
            certified_recovery_round(&mut accepter, &mut proposer, credit_limit_tx(20_000));

            let own_before = accepter.account.dispute().expect("accepter proof").nonce;
            let peer_before = accepter
                .account
                .counterparty_dispute()
                .expect("peer proof")
                .nonce;
            assert!(
                own_before <= peer_before,
                "left_starts={left_starts} role={role}: own={own_before} peer={peer_before}"
            );

            if role == "ack" {
                let f3 = propose_recovery_frame(&mut proposer, credit_limit_tx(30_000));
                let incoming = incoming_with_dispute(&f3, &proposer.identity);
                let committed = apply_incoming_frame(
                    &mut accepter.account,
                    &accepter.identity,
                    proposer.identity.entity_id(),
                    CLOCK,
                    incoming,
                    &market(),
                )
                .expect("accept frame 3");
                assert!(matches!(committed, IncomingOutcome::Committed { .. }));
                let ack = accepter
                    .account
                    .outbound_ack()
                    .and_then(|item| item.dispute.as_ref())
                    .expect("frame 3 ack proof");
                assert!(ack.nonce > peer_before, "{ack:?}");
                assert_eq!(ack.proposer_is_left, left_starts);
            } else {
                let f3 = propose_recovery_frame(&mut accepter, credit_limit_tx(30_000));
                let proof = f3.dispute.as_ref().expect("frame 3 proposal proof");
                assert!(proof.nonce > peer_before, "{proof:?}");
                assert_eq!(proof.proposer_is_left, !left_starts);
            }
        }
    }
}

#[test]
fn elevated_j_nonce_forces_proposal_and_ack_proof_nonce_above_j_nonce() {
    for left_proposes in [true, false] {
        let first = SigningIdentity::lazy_from_seed(SEED, "1", 1, 1, BoardDelays::default())
            .expect("identity 1");
        let second = SigningIdentity::lazy_from_seed(SEED, "2", 1, 1, BoardDelays::default())
            .expect("identity 2");
        let first_id = EntityId::parse(&entity_hex(first.entity_id())).expect("entity 1");
        let second_id = EntityId::parse(&entity_hex(second.entity_id())).expect("entity 2");
        let (left_id, right_id, left_identity, right_identity) = if first_id < second_id {
            (first_id, second_id, first, second)
        } else {
            (second_id, first_id, second, first)
        };
        let domain = AccountDomain::new(
            31_337,
            DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("depository"),
        )
        .expect("domain");
        let identity = AccountIdentity::new(
            domain,
            left_id.clone(),
            right_id.clone(),
            WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
        )
        .expect("identity");
        let state = AccountState::restore_full(AccountStateSeed {
            identity,
            dispute_config: AccountDisputeConfig::new(10, 10).expect("dispute config"),
            deltas: vec![
                Delta::new(
                    TokenId::new(1).expect("token"),
                    BigInt::from(1_000_000),
                    BigInt::from(0),
                    BigInt::from(0),
                    BigInt::from(500_000),
                    BigInt::from(500_000),
                    BigInt::from(0),
                    BigInt::from(0),
                    BigInt::from(0),
                    BigInt::from(0),
                )
                .expect("delta"),
            ],
            locks: Vec::new(),
            j_nonce: 5,
            last_finalized_j_height: 0,
            carried: Default::default(),
            rebalance_fee_policies: Vec::new(),
            swap_offers: Vec::new(),
            lending_intents: Vec::new(),
            pulls: Vec::new(),
            settlement_workspace: None,
        })
        .expect("state");
        let party = |entity_id: EntityId, identity: SigningIdentity| {
            let mut replica = AccountReplica::new(entity_id.clone(), state.clone()).expect("rep");
            replica.set_clause_evaluator([0x77; 20]);
            Party {
                entity_id,
                identity,
                account: AccountConsensus::new(replica),
            }
        };
        let (left, right) = (
            party(left_id, left_identity),
            party(right_id, right_identity),
        );
        let (mut proposer, mut accepter) = if left_proposes {
            (left, right)
        } else {
            (right, left)
        };

        let proposed = propose_recovery_frame(&mut proposer, credit_limit_tx(10_000));
        let proposal_proof = proposed.dispute.as_ref().expect("proposal proof");
        assert!(proposal_proof.nonce >= 6, "{proposal_proof:?}");

        let incoming = incoming_with_dispute(&proposed, &proposer.identity);
        let outcome = apply_incoming_frame(
            &mut accepter.account,
            &accepter.identity,
            proposer.identity.entity_id(),
            CLOCK,
            incoming,
            &market(),
        )
        .expect("accept elevated jNonce frame");
        assert!(matches!(outcome, IncomingOutcome::Committed { .. }));
        let ack_proof = accepter
            .account
            .outbound_ack()
            .and_then(|item| item.dispute.as_ref())
            .expect("ack proof");
        assert!(ack_proof.nonce >= 6, "{ack_proof:?}");
        assert_eq!(ack_proof.hash, proposal_proof.hash, "{ack_proof:?}");
    }
}

#[test]
fn equal_nonce_right_proof_cannot_supersede_left_proof_over_different_body() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    let f1_tx = payment(&left.entity_id, &right.entity_id, 100);
    certified_recovery_round(&mut left, &mut right, f1_tx);
    let stored_left = left
        .account
        .counterparty_dispute()
        .expect("stored left proof")
        .clone();
    assert!(stored_left.proposer_is_left);

    let right_tx = payment(&right.entity_id, &left.entity_id, 200);
    let right_proposed = propose_recovery_frame(&mut right, right_tx);
    let mut incoming = incoming_with_dispute(&right_proposed, &right.identity);
    let forged = incoming.dispute.as_mut().expect("right proof");
    assert_ne!(forged.proof_body_hash, stored_left.proof_body_hash);
    assert!(!forged.proposer_is_left);
    forged.nonce = stored_left.nonce;
    resign_dispute(&right.account, &right.identity, forged);

    let outcome = apply_incoming_frame(
        &mut left.account,
        &left.identity,
        right.identity.entity_id(),
        CLOCK,
        incoming,
        &market(),
    )
    .expect("evaluate equal-nonce right frame");
    assert!(
        matches!(outcome, IncomingOutcome::Refused { ref events, ref proof, .. }
            if events.iter().any(|event| event.contains("ACCOUNT_FRAME_BELOW_REFUSAL"))
                && proof.nonce > stored_left.nonce),
        "{outcome:?}"
    );
    assert_eq!(left.account.current_height(), 1);
}

/// INVARIANT: we never sign two bodies at one rank (nonce, proposer side). The chain has no order
/// between them, so the peer would choose. Mirrors ack-dispute-nonce.test.ts.
#[test]
fn a_peer_cannot_get_another_body_signed_at_a_rank_we_already_signed() {
    for (peer_is_left, chain_nonce) in [(true, 0), (false, 0), (true, 2), (false, 2)] {
        let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
        let (left_id, right_id) = (left.entity_id.clone(), right.entity_id.clone());
        let first = payment(&left_id, &right_id, 100);
        certified_recovery_round(&mut left, &mut right, first);
        if chain_nonce > 0 {
            // Both sides report the settlement, so the chain nonce rises on both.
            let AccountTx::JEventClaim(mut claim) = deferred_j_claim(&left_id, &right_id) else {
                unreachable!()
            };
            let JurisdictionEvent::AccountSettled(event) = &mut claim.events[0] else {
                unreachable!()
            };
            event.nonce = chain_nonce;
            event.collateral = BigInt::from(1_000_000);
            certified_recovery_round(&mut left, &mut right, AccountTx::JEventClaim(claim.clone()));
            certified_recovery_round(&mut right, &mut left, AccountTx::JEventClaim(claim));
        }
        let (peer, own) = if peer_is_left {
            (&mut left, &mut right)
        } else {
            (&mut right, &mut left)
        };
        let paid = payment(&peer.entity_id, &own.entity_id, 7);
        let body = certified_recovery_round(peer, own, paid);
        assert_eq!(own.account.replica().state().j_nonce(), chain_nonce);
        let height = own.account.current_height();

        let next = payment(&peer.entity_id, &own.entity_id, 9);
        let proposed = propose_recovery_frame(peer, next);
        // The first try meets the rank of our ACK. A refusal signs one rank higher, so the next try
        // meets that one.
        for _ in 0..3 {
            let signed = own.account.dispute().expect("our proof").clone();
            assert_eq!(signed.proof_body_hash, body);
            assert_eq!(signed.proposer_is_left, peer_is_left);
            let mut incoming = incoming_with_dispute(&proposed, &peer.identity);
            let reused = incoming.dispute.as_mut().expect("peer proof");
            assert_ne!(reused.proof_body_hash, body);
            reused.nonce = signed.nonce;
            resign_dispute(&peer.account, &peer.identity, reused);
            let outcome = apply_incoming_frame(
                &mut own.account,
                &own.identity,
                peer.identity.entity_id(),
                CLOCK,
                incoming,
                &market(),
            )
            .expect("evaluate the reused rank");
            assert!(
                !matches!(outcome, IncomingOutcome::Committed { .. }),
                "{outcome:?}"
            );
            assert_eq!(own.account.current_height(), height);
            let kept = own.account.dispute().expect("our proof");
            assert_eq!(kept.proof_body_hash, body);
        }
    }
}
