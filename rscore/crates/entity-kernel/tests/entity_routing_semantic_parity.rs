mod support;

use std::collections::{BTreeMap, BTreeSet};

use ethabi::ethereum_types::U256;
use num_bigint::BigInt;
use support::{HUB, canonical, digest_bytes, entity_state};
use xln_rscore_engine::{EntityId, JEventMetadata, JurisdictionEvent, ReserveUpdatedEvent};
use xln_rscore_entity_kernel::{
    CanonicalEntityTx, ConsensusMode, CrossJurisdictionRuntimeOutput, EntityConsensusConfig,
    EntityConsensusSection, EntityFrameAuthority, EntityFrameEvent, EntityKernelError,
    EntityLeaderState, EntityStateSlice, EntityTxKind, FinalizedJEventBatch, JReserveUpdate,
    LocalEntityControlTx, LocalEntityOutput, LocalEntityOutputTx, LocalEntityTx,
    apply_finalized_j_event_batches, apply_local_entity_control_tx, authorize_runtime_output,
    compute_entity_consensus_root, compute_entity_owned_sections, decode_local_entity_control_tx,
    decode_local_entity_tx, project_entity_consensus_sections,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

const PEER: [u8; 32] = [0x22; 32];
const EXTERNAL: [u8; 32] = [0x33; 32];
/// The Depository pays an R2E to an address, so the id is one address with leading zero bytes.
const EXTERNAL_ADDRESS: [u8; 32] = {
    let mut id = [0x33; 32];
    let mut index = 0;
    while index < 12 {
        id[index] = 0;
        index += 1;
    }
    id
};

fn fixture() -> serde_json::Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/entity-routing-semantics/parity-v1.json"
    )))
    .expect("TypeScript Entity routing semantic fixture")
}

fn case<'a>(fixture: &'a serde_json::Value, name: &str) -> &'a serde_json::Value {
    fixture["cases"]
        .as_array()
        .expect("fixture cases")
        .iter()
        .find(|row| row["name"].as_str() == Some(name))
        .unwrap_or_else(|| panic!("missing fixture case {name}"))
}

fn authority() -> EntityFrameAuthority {
    EntityFrameAuthority {
        config: EntityConsensusConfig {
            mode: ConsensusMode::ProposerBased,
            threshold: 1,
            validators: vec![HUB.into()],
            shares: BTreeMap::from([(HUB.into(), 1)]),
            jurisdiction: None,
        },
        leader_state: EntityLeaderState {
            active_validator_id: HUB.into(),
            view: 0,
            changed_at_height: 0,
        },
    }
}

fn carried_sections() -> Vec<EntityConsensusSection> {
    // This TS vector explicitly installs leaderState at H=0. Ordinary imported
    // genesis omits it, so carry the fixture's actual field presence rather
    // than asking projection to invent an absent genesis leader.
    let mut sections = project_entity_consensus_sections(&[], Vec::new(), &authority(), 1)
        .expect("fixture authority sections");
    sections.retain(|section| section.field == "leaderState");
    sections.push(EntityConsensusSection {
        field: "nonces".into(),
        digest: "0x76be8b528d0075f7aae98d6fa57a6d3c83ae480a8469e668d7b0af968995ac71".into(),
    });
    sections
}

fn assert_case(name: &str, tx: LocalEntityControlTx) {
    let fixture = fixture();
    let expected = case(&fixture, name);
    let mut state = entity_state(2_000);
    state.reserves.insert(1, BigInt::from(100));
    let mut events = Vec::new();
    let result = apply_local_entity_control_tx(
        &mut state,
        tx,
        &mut events,
        &authority(),
        0,
        &std::collections::BTreeMap::new(),
    )
    .expect("production local Entity reducer");

    let accounts_root = digest_bytes(expected["accountsRoot"].as_str().expect("accounts root"));
    let sections = compute_entity_owned_sections(&state, accounts_root, 0).expect("owned sections");
    let sections = project_entity_consensus_sections(
        &carried_sections(),
        sections,
        &authority(),
        state.height,
    )
    .expect("complete sections");
    assert_eq!(
        compute_entity_consensus_root(&sections).expect("Entity root"),
        expected["stateRoot"].as_str().expect("state root"),
    );
    let expected_events = expected["events"]
        .as_array()
        .expect("events")
        .iter()
        .map(|row| EntityFrameEvent::Status {
            message: row["message"].as_str().expect("status message").into(),
        })
        .collect::<Vec<_>>();
    assert_eq!(events, expected_events);
    assert!(result.j_outputs.is_empty());
    assert!(result.hashes_to_sign.is_empty());
    assert!(result.approved_entity_txs.is_empty());
    assert_eq!(expected["effects"].as_array().expect("effects").len(), 0);
    assert_eq!(
        expected["outbox"]["outputs"]
            .as_array()
            .expect("outputs")
            .len(),
        0
    );
}

fn e2r_tx() -> LocalEntityControlTx {
    let tx = CanonicalEntityTx::from_frame_projection(
        xln_rscore_entity_kernel::EntityTxKind::E2r,
        CanonicalValue::Object(vec![
            (
                "contractAddress".into(),
                CanonicalValue::String(format!("0x{}", "44".repeat(20))),
            ),
            (
                "tokenType".into(),
                CanonicalValue::Number(CanonicalNumber::from_u32(1)),
            ),
            (
                "externalTokenId".into(),
                CanonicalValue::BigInt(BigInt::from(7)),
            ),
            (
                "internalTokenId".into(),
                CanonicalValue::Number(CanonicalNumber::from_u32(1)),
            ),
            ("amount".into(), CanonicalValue::BigInt(BigInt::from(1))),
        ]),
    )
    .expect("canonical e2r");
    decode_local_entity_control_tx(&tx)
        .expect("decode e2r")
        .expect("control e2r")
}

#[test]
fn reserve_and_j_batch_control_reducers_match_typescript_roots_events_effects_and_outbox() {
    assert_case("e2r-queues-external-token-deposit", e2r_tx());
    assert_case(
        "r2e-queues-external-withdrawal",
        LocalEntityControlTx::R2e {
            receiving_entity: EXTERNAL_ADDRESS,
            token_id: 1,
            amount: U256::from(8),
        },
    );
    assert_case(
        "r2r-queues-reserve-transfer",
        LocalEntityControlTx::R2r {
            receiving_entity: PEER,
            token_id: 1,
            amount: U256::from(7),
        },
    );
    assert_case(
        "r2c-queues-remote-collateral",
        LocalEntityControlTx::R2c {
            receiving_entity: Some(PEER),
            counterparty: EXTERNAL,
            token_id: 1,
            amount: U256::from(6),
        },
    );
    assert_case(
        "j-rebroadcast-without-sent-batch-is-a-signed-warning",
        LocalEntityControlTx::JRebroadcast {
            gas_bump_bps: Some(1_250),
        },
    );
    assert_case(
        "j-abort-without-sent-batch-is-a-signed-warning",
        LocalEntityControlTx::JAbortSentBatch {
            reason: Some("fixture".into()),
            requeue_to_current: true,
        },
    );
    assert_case(
        "j-clear-without-batch-is-a-signed-warning",
        LocalEntityControlTx::JClearBatch {
            reason: Some("fixture".into()),
        },
    );
}

#[test]
fn transfer_admission_matches_typescript_before_decoding() {
    let fixture = fixture();
    let rows = fixture["admission"].as_array().expect("admission");
    assert!(rows.iter().any(|row| row["admitted"] == true));
    assert!(rows.iter().any(|row| row["admitted"] == false));
    for row in rows {
        let kind = EntityTxKind::parse(row["tx"]["type"].as_str().expect("type")).expect("kind");
        let tx = CanonicalEntityTx::from_frame_projection(kind, canonical(&row["tx"]["data"]))
            .expect("canonical tx");
        let admitted = xln_rscore_entity_kernel::require_entity_tx_schema(&tx).is_ok();
        assert_eq!(
            admitted,
            row["admitted"].as_bool().expect("admitted"),
            "{row}"
        );
    }
}

#[test]
fn a_refused_transfer_decodes_and_is_rejected_alone_with_the_typescript_reason() {
    let fixture = fixture();
    let refusals = fixture["refusals"].as_array().expect("refusals");
    assert!(!refusals.is_empty());
    for refusal in refusals {
        let kind =
            EntityTxKind::parse(refusal["tx"]["type"].as_str().expect("type")).expect("kind");
        let tx = CanonicalEntityTx::from_frame_projection(kind, canonical(&refusal["tx"]["data"]))
            .expect("canonical tx");
        // A Runtime input that TypeScript recorded has to replay, so decoding never fails here.
        let Some(LocalEntityTx::Control(control)) = decode_local_entity_tx(&tx).expect("decode")
        else {
            panic!("refusals are control transactions: {refusal}");
        };
        let mut state = entity_state(2_000);
        state.reserves.insert(1, BigInt::from(100));
        let before = state.clone();
        let mut events = Vec::new();
        let result = apply_local_entity_control_tx(
            &mut state,
            control,
            &mut events,
            &authority(),
            0,
            &BTreeMap::new(),
        );
        assert!(
            matches!(&result, Err(EntityKernelError::RejectedEntityTx { detail, .. })
                if Some(detail.as_str()) == refusal["reason"].as_str()),
            "{refusal}: {:?}",
            result.err()
        );
        assert_eq!(state, before);
        assert!(events.is_empty());
    }
}

/// One pair of one deposit is one uint256 on chain.
/// Parity: "two deposits of one pair keep the bound of one uint256" (TS).
#[test]
fn two_deposits_of_one_pair_keep_the_bound_of_one_uint256() {
    let mut state = entity_state(2_000);
    let all = (BigInt::from(1) << 256) - 1;
    state.reserves.insert(1, all);
    let mut deposit = |amount| {
        let control = LocalEntityControlTx::R2c {
            receiving_entity: Some(PEER),
            counterparty: EXTERNAL,
            token_id: 1,
            amount,
        };
        let applied = apply_local_entity_control_tx(
            &mut state,
            control,
            &mut Vec::new(),
            &authority(),
            0,
            &BTreeMap::new(),
        );
        applied.map(|_| ())
    };
    deposit(U256::MAX).expect("the whole reserve");
    let refused = deposit(U256::one());
    assert!(
        matches!(&refused, Err(EntityKernelError::RejectedEntityTx { detail, .. })
            if detail == "AMOUNT_OVERFLOW"),
        "{refused:?}"
    );
}

fn nested_abort(reason: &str) -> CanonicalEntityTx {
    CanonicalEntityTx::from_frame_projection(
        EntityTxKind::JAbortSentBatch,
        CanonicalValue::Object(vec![
            ("reason".into(), CanonicalValue::String(reason.into())),
            ("requeueToCurrent".into(), CanonicalValue::Bool(true)),
        ]),
    )
    .expect("nested abort")
}

fn self_output(entity_txs: Vec<CanonicalEntityTx>) -> CrossJurisdictionRuntimeOutput {
    CrossJurisdictionRuntimeOutput {
        source_entity_id: HUB.into(),
        source_signer_id: HUB.into(),
        target_entity_id: HUB.into(),
        entity_txs,
    }
}

fn emitted_abort() -> LocalEntityOutput {
    LocalEntityOutput {
        entity_id: HUB.into(),
        target_signer_id: Some(HUB.into()),
        entity_txs: vec![LocalEntityOutputTx::Projected(nested_abort(
            "runtime-output",
        ))],
    }
}

fn continuation_section(state: &EntityStateSlice) -> serde_json::Value {
    compute_entity_owned_sections(state, [0; 32], 0)
        .expect("sections")
        .into_iter()
        .find(|section| section.field == "pendingSelfContinuations")
        .map(|section| serde_json::Value::String(section.digest))
        .unwrap_or(serde_json::Value::Null)
}

#[test]
fn self_continuation_counts_hashes_and_rejections_match_typescript() {
    let fixture = fixture();
    let expected = &fixture["selfContinuation"];
    let hash = expected["committedHash"]
        .as_str()
        .expect("TS nested tx hash");
    let mut state = entity_state(2_000);
    let mut remote = emitted_abort();
    remote.entity_id = format!("0x{}", "22".repeat(32));
    let mut mixed = emitted_abort();
    mixed.entity_txs.push(LocalEntityOutputTx::Projected(
        CanonicalEntityTx::from_frame_projection(
            EntityTxKind::SetHubConfig,
            CanonicalValue::Object(vec![]),
        )
        .expect("non-continuation"),
    ));
    state
        .record_emitted_self_continuations(&[remote, mixed])
        .expect("only self-addressed control batches are recorded");
    assert!(state.pending_self_continuations.is_empty());
    state
        .record_emitted_self_continuations(&[emitted_abort(), emitted_abort()])
        .expect("two emitted continuations");
    assert_eq!(state.pending_self_continuations.get(hash), Some(&2));
    assert!(matches!(
        authorize_runtime_output(&mut state, &self_output(Vec::new()), &authority()),
        Err(EntityKernelError::InvalidLocalEntityTx { kind: "runtimeOutput", detail })
            if detail == "RUNTIME_OUTPUT_TXS_MISSING"
    ));
    assert_eq!(continuation_section(&state), expected["initialSection"]);
    for step in expected["steps"].as_array().expect("steps") {
        let nested = step["reasons"]
            .as_array()
            .expect("reasons")
            .iter()
            .map(|reason| nested_abort(reason.as_str().expect("reason")))
            .collect();
        let before = state.pending_self_continuations.clone();
        let result = authorize_runtime_output(&mut state, &self_output(nested), &authority());
        match step["rejection"].as_str() {
            None => result.expect("committed work"),
            Some(want) => {
                assert!(
                    matches!(
                        result,
                        Err(EntityKernelError::InvalidLocalEntityTx { kind: "runtimeOutput", detail })
                            if detail == want
                    ),
                    "TS rejection: {want}"
                );
                assert_eq!(state.pending_self_continuations, before);
            }
        }
        assert_eq!(
            state
                .pending_self_continuations
                .get(hash)
                .copied()
                .unwrap_or(0),
            step["remaining"].as_u64().expect("remaining count")
        );
        assert_eq!(continuation_section(&state), step["section"]);
    }
    assert!(state.pending_self_continuations.is_empty());
}

#[test]
fn runtime_output_authorizes_then_reenters_the_same_typescript_matched_reducer() {
    let fixture = fixture();
    let expected = case(&fixture, "runtime-output-reenters-the-canonical-reducer");
    let mut state = entity_state(2_000);
    state.reserves.insert(1, BigInt::from(100));
    state
        .record_emitted_self_continuations(&[emitted_abort()])
        .expect("previous frame");
    let nested = nested_abort("runtime-output");
    authorize_runtime_output(&mut state, &self_output(vec![nested.clone()]), &authority())
        .expect("self Runtime output authority");
    assert!(state.pending_self_continuations.is_empty());
    let decoded = decode_local_entity_control_tx(&nested)
        .expect("decode nested tx")
        .expect("nested control tx");
    let mut events = Vec::new();
    let result = apply_local_entity_control_tx(
        &mut state,
        decoded,
        &mut events,
        &authority(),
        0,
        &std::collections::BTreeMap::new(),
    )
    .expect("canonical nested reducer");
    assert_eq!(
        events,
        vec![EntityFrameEvent::Status {
            message: expected["events"][0]["message"]
                .as_str()
                .expect("event")
                .into(),
        }]
    );
    let sections = compute_entity_owned_sections(&state, [0; 32], 0).expect("sections");
    let sections = project_entity_consensus_sections(
        &carried_sections(),
        sections,
        &authority(),
        state.height,
    )
    .expect("complete sections");
    assert_eq!(
        compute_entity_consensus_root(&sections).expect("root"),
        expected["stateRoot"].as_str().expect("state root")
    );
    assert!(result.j_outputs.is_empty());
    assert!(result.hashes_to_sign.is_empty());
}

#[test]
fn authenticated_j_event_matches_typescript_event_effect_and_empty_outbox_projection() {
    let fixture = fixture();
    let expected = case(&fixture, "j-event-applies-authenticated-reserve-finality");
    let owner = EntityId::parse(HUB).expect("owner");
    let event = JurisdictionEvent::ReserveUpdated(ReserveUpdatedEvent {
        metadata: JEventMetadata {
            block_number: Some(43),
            block_hash: Some([0xaa; 32]),
            transaction_hash: Some([0xbb; 32]),
            log_index: Some(0),
            event_index: Some(0),
        },
        entity: owner.as_hex(),
        token_id: 1,
        new_balance: BigInt::from(91),
    });
    let mut state = EntityStateSlice::empty(HUB, 1_000);
    let result = apply_finalized_j_event_batches(
        &mut state,
        43,
        &[FinalizedJEventBatch {
            j_height: 43,
            j_block_hash: [0xaa; 32],
            events: vec![event],
            dispute_finalization_evidence: vec![],
            reserve_updates: vec![JReserveUpdate {
                token_id: 1,
                own_reserve: BigInt::from(91),
            }],
            account_claims: vec![],
        }],
        "entity-routing-j-event",
        None,
        &BTreeSet::new(),
        &BTreeMap::new(),
    )
    .expect("production J watcher reducer");

    assert_eq!(state.last_finalized_j_height, 43);
    assert_eq!(state.reserves.get(&1), Some(&BigInt::from(91)));
    assert_eq!(
        result.frame_events,
        vec![EntityFrameEvent::Status {
            message: expected["events"][0]["message"]
                .as_str()
                .expect("event")
                .into(),
        }]
    );
    assert!(result.proposal_work.is_empty());
    assert!(result.routed_entity_outputs.is_empty());
    let effect = &expected["effects"][0];
    assert_eq!(effect["eventName"], "JEventReceived");
    assert_eq!(effect["data"]["tokenId"], 1);
    assert_eq!(effect["data"]["newBalance"], "91");
    assert!(
        expected["outbox"]["accountTxs"]
            .as_array()
            .expect("outbox")
            .is_empty()
    );
}

#[test]
fn clear_pending_batches_matches_typescript_reject_code_text_and_preserves_evidence() {
    use xln_rscore_entity_kernel::{EntityKernelError, JBatch, JBatchState, SentJBatch};
    let cases: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/entity-routing-semantics/j-clear-pending-v1.json"
    )))
    .expect("TypeScript clear pending vectors");
    for expected in cases.as_array().expect("cases") {
        let pending = expected["pending"].as_str().expect("pending kind");
        let draft = || JBatch {
            reserve_to_reserve: vec![xln_rscore_entity_kernel::j_batch::ReserveToReserve {
                receiving_entity: PEER,
                token_id: U256::one(),
                amount: U256::from(10),
            }],
            ..JBatch::default()
        };
        let mut batch = JBatchState {
            batch: draft(),
            ..JBatchState::default()
        };
        if pending == "sent" || pending == "both" {
            batch.sent_batch = Some(SentJBatch {
                batch: draft(),
                batch_hash: [0x44; 32],
                encoded_batch: vec![],
                entity_nonce: 1,
                first_submitted_at: 1000,
                last_submitted_at: 1000,
                submit_attempts: 1,
                fee_overrides: None,
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            });
        }
        if pending != "sent" {
            batch.recovery_batches.push(if pending == "empty-recovery" {
                JBatch::default()
            } else {
                draft()
            });
        }
        let mut state = entity_state(2000);
        state.j_batch_state = Some(batch);
        let before = state.clone();
        let mut events = Vec::new();
        let error = apply_local_entity_control_tx(
            &mut state,
            LocalEntityControlTx::JClearBatch { reason: None },
            &mut events,
            &authority(),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect_err("signed or recovery batch must reject before mutation");
        let EntityKernelError::RejectedEntityTx { kind, detail } = error else {
            panic!("expected typed user reject: {error:?}");
        };
        assert_eq!(kind, "j_clear_batch");
        let (code, message) = detail.split_once(':').expect("code and text");
        assert_eq!(code, expected["code"].as_str().unwrap());
        assert_eq!(message, expected["message"].as_str().unwrap());
        assert_eq!(expected["disposition"], "reject");
        assert_eq!(expected["stateUnchanged"], true);
        assert_eq!(state, before, "{pending}: no evidence or state mutation");
        assert!(events.is_empty());
    }
}
