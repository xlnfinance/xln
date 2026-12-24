mod support;

use std::collections::BTreeMap;

use num_bigint::BigInt;
use serde_json::{Value, json};
use support::canonical;
use xln_rscore_engine::{BoardActivatedEvent, EntityId, JEventMetadata, JurisdictionEvent};
use xln_rscore_entity_kernel::{
    CanonicalEntityTx, CertifiedBoardRecord, CertifiedBoardSource, CertifiedBoardState,
    ConsensusMode, EntityCommandDisposition, EntityConsensusConfig, EntityFrameAuthority,
    EntityFrameEvent, EntityJOutput, EntityLeaderState, EntityPropose,
    EntityRegistryGovernanceIntent, EntityTxKind, EntityVote, EntityVoteChoice,
    FinalizedJEventBatch, HashType, LocalEntityControlTx, LocalEntityTx,
    advance_entity_command_nonce, apply_local_entity_control_tx, assert_signed_entity_command,
    canonical_entity_registry_action_intent, certified_board_stack_key,
    compute_entity_consensus_root, compute_entity_owned_sections, decode_local_entity_control_tx,
    decode_signed_entity_command, project_entity_consensus_sections, resolve_activated_authority,
};
use xln_rscore_protocol::CanonicalValue;

fn fixture() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/entity-control-semantics/group-b-v1.json"
    )))
    .expect("TypeScript Entity control fixture")
}

fn tagged(value: &CanonicalValue) -> Value {
    match value {
        CanonicalValue::Null => Value::Null,
        CanonicalValue::Bool(value) => Value::Bool(*value),
        CanonicalValue::String(value) => Value::String(value.clone()),
        CanonicalValue::Number(value) => serde_json::from_str(value.as_str()).expect("number"),
        CanonicalValue::BigInt(value) => {
            json!({ "__xlnType": "BigInt", "value": value.to_string() })
        }
        CanonicalValue::Array(values) => Value::Array(values.iter().map(tagged).collect()),
        CanonicalValue::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, value)| (key.clone(), tagged(value)))
                .collect(),
        ),
        other => panic!("unsupported fixture canonical value: {other:?}"),
    }
}

fn word(value: &str) -> [u8; 32] {
    let bytes = hex::decode(value.strip_prefix("0x").expect("0x")).expect("hex");
    bytes.try_into().expect("bytes32")
}

fn provider_registry(case: &Value, target: bool) -> CertifiedBoardState {
    let jurisdiction = canonical(&case["setup"]["config"]["jurisdiction"]);
    let stack_key = certified_board_stack_key(&jurisdiction).expect("stack key");
    let mut registry = CertifiedBoardState::empty(stack_key);
    let current_id = word(case["setup"]["entityId"].as_str().expect("entityId"));
    registry
        .put(CertifiedBoardRecord {
            stack_key,
            entity_id: current_id,
            board_hash: [0x44; 32],
            board_epoch: 0,
            previous_board_hash: [0; 32],
            previous_board_valid_until: 0,
            previous_board_hash_2: [0; 32],
            previous_board_valid_until_2: 0,
            source: CertifiedBoardSource::EntityRegistered,
        })
        .expect("current record");
    if target {
        registry
            .put(CertifiedBoardRecord {
                stack_key,
                entity_id: {
                    let mut value = [0; 32];
                    value[31] = 3;
                    value
                },
                board_hash: [0x55; 32],
                board_epoch: 1,
                previous_board_hash: [0x44; 32],
                previous_board_valid_until: 1_700_604_800,
                previous_board_hash_2: [0; 32],
                previous_board_valid_until_2: 0,
                source: CertifiedBoardSource::BoardActivated,
            })
            .expect("target record");
    }
    registry
}

fn authority(case: &Value) -> EntityFrameAuthority {
    let config = &case["setup"]["config"];
    let validators = config["validators"]
        .as_array()
        .expect("validators")
        .iter()
        .map(|value| value.as_str().expect("validator").to_string())
        .collect::<Vec<_>>();
    let shares = config["shares"]
        .as_object()
        .expect("shares")
        .iter()
        .map(|(signer, value)| {
            let power = value["value"]
                .as_str()
                .expect("share")
                .parse::<u16>()
                .expect("u16 share");
            (signer.clone(), power)
        })
        .collect::<BTreeMap<_, _>>();
    EntityFrameAuthority {
        config: EntityConsensusConfig {
            mode: ConsensusMode::ProposerBased,
            threshold: config["threshold"]["value"]
                .as_str()
                .expect("threshold")
                .parse()
                .expect("u16 threshold"),
            validators: validators.clone(),
            shares,
            jurisdiction: config.get("jurisdiction").map(canonical),
        },
        leader_state: EntityLeaderState {
            active_validator_id: validators[0].clone(),
            view: 0,
            changed_at_height: 0,
        },
    }
}

fn event_json(event: &EntityFrameEvent) -> Value {
    match event {
        EntityFrameEvent::Text {
            validator_id,
            message,
        } => json!({ "type": "text", "validatorId": validator_id, "message": message }),
        EntityFrameEvent::Status { message } => json!({ "type": "status", "message": message }),
    }
}

fn assert_case_evidence(
    name: &str,
    case: &Value,
    state: &xln_rscore_entity_kernel::EntityStateSlice,
    events: &[EntityFrameEvent],
) {
    let actual_events = events.iter().map(event_json).collect::<Vec<_>>();
    assert_eq!(
        Value::Array(actual_events),
        case["evidence"]["events"],
        "{name}: events"
    );
    let actual = compute_entity_owned_sections(state, [0; 32], 0).expect("owned sections");
    for field in case["changedSections"]
        .as_array()
        .expect("changed sections")
    {
        let field = field.as_str().expect("field");
        let actual_digest = actual
            .iter()
            .find(|row| row.field == field)
            .expect("actual field")
            .digest
            .as_str();
        let expected_digest = case["after"]["sections"]
            .as_array()
            .expect("sections")
            .iter()
            .find(|row| row["field"] == field)
            .and_then(|row| row["digest"].as_str())
            .expect("expected digest");
        assert_eq!(actual_digest, expected_digest, "{name}: {field}");
    }
    let expected_sections = case["after"]["sections"]
        .as_array()
        .expect("sections")
        .iter()
        .map(|row| xln_rscore_entity_kernel::EntityConsensusSection {
            field: row["field"].as_str().expect("field").to_string(),
            digest: row["digest"].as_str().expect("digest").to_string(),
        })
        .collect::<Vec<_>>();
    assert_eq!(
        compute_entity_consensus_root(&expected_sections).expect("root"),
        case["after"]["root"],
        "{name}: root"
    );
}

#[test]
fn typescript_and_rust_control_reducers_match_exact_sections_events_and_effects() {
    let fixture = fixture();
    let cases = fixture["cases"].as_array().expect("cases");
    for name in [
        "chat",
        "chatMessage",
        "profile-update",
        "initOrderbookExt",
        "setHubConfig",
        "mintReserves",
    ] {
        let case = cases
            .iter()
            .find(|case| case["name"] == name)
            .expect("named case");
        let kind =
            EntityTxKind::parse(case["tx"]["type"].as_str().expect("tx type")).expect("kind");
        let tx = CanonicalEntityTx::from_frame_projection(kind, canonical(&case["tx"]["data"]))
            .expect("canonical tx");
        let decoded = decode_local_entity_control_tx(&tx)
            .expect("decode")
            .expect("control tx");
        let mut state =
            support::entity_state(case["setup"]["timestamp"].as_u64().expect("timestamp"));
        state.entity_id = case["setup"]["entityId"]
            .as_str()
            .expect("entityId")
            .to_string();
        let mut events = Vec::new();
        let result = apply_local_entity_control_tx(
            &mut state,
            decoded,
            &mut events,
            &authority(case),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect("apply control tx");

        assert_case_evidence(name, case, &state, &events);
        assert_eq!(
            result.hashes_to_sign.len(),
            case["evidence"]["hashesToSign"].as_array().unwrap().len(),
            "{name}: hashes"
        );
        assert_eq!(
            result.approved_entity_txs.len(),
            case["evidence"]["approvedEntityTxs"]
                .as_array()
                .unwrap()
                .len(),
            "{name}: approved txs"
        );
        assert_eq!(
            result.j_outputs.len(),
            case["evidence"]["jOutputs"].as_array().unwrap().len(),
            "{name}: J outputs"
        );
        if name == "mintReserves" {
            let EntityJOutput::MintReserves {
                jurisdiction_name,
                entity_id,
                token_id,
                amount,
                timestamp,
            } = &result.j_outputs[0]
            else {
                panic!("mintReserves: exact J output")
            };
            let expected = &case["evidence"]["jOutputs"][0];
            assert_eq!(
                jurisdiction_name,
                expected["jurisdictionName"].as_str().unwrap()
            );
            assert_eq!(hex_word(entity_id), expected["jTxs"][0]["entityId"]);
            assert_eq!(
                *token_id,
                expected["jTxs"][0]["data"]["tokenId"].as_u64().unwrap()
            );
            assert_eq!(
                amount.to_string(),
                expected["jTxs"][0]["data"]["amount"]["value"]
                    .as_str()
                    .unwrap()
            );
            assert_eq!(
                *timestamp,
                expected["jTxs"][0]["timestamp"].as_u64().unwrap()
            );
        }
    }
}

#[test]
fn typescript_and_rust_observers_match_and_nobody_leaves_no_section() {
    let fixture = fixture();
    let cases = fixture["cases"].as_array().expect("cases");
    let mut state = support::entity_state(2_000);
    for (name, named) in [("setObservers", true), ("removeObservers", false)] {
        let case = cases
            .iter()
            .find(|case| case["name"] == name)
            .expect("observers case");
        let tx = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::SetObservers,
            canonical(&case["tx"]["data"]),
        )
        .expect("observers tx");
        let decoded = decode_local_entity_control_tx(&tx)
            .expect("decode")
            .expect("control");
        let mut events = Vec::new();
        apply_local_entity_control_tx(
            &mut state,
            decoded,
            &mut events,
            &authority(case),
            0,
            &BTreeMap::new(),
        )
        .expect("apply observers");
        assert_case_evidence(name, case, &state, &events);
        let sections = compute_entity_owned_sections(&state, [0; 32], 0).expect("owned sections");
        assert_eq!(
            sections.iter().any(|row| row.field == "observers"),
            named,
            "{name}"
        );
    }
}

#[test]
fn typescript_and_rust_governance_propose_and_vote_match() {
    let fixture = fixture();
    let cases = fixture["cases"].as_array().expect("cases");
    let proposed = cases
        .iter()
        .find(|case| case["name"] == "propose")
        .expect("propose");
    let voted = cases
        .iter()
        .find(|case| case["name"] == "vote")
        .expect("vote");
    let entity_id = proposed["setup"]["entityId"]
        .as_str()
        .expect("entityId")
        .to_string();
    let mut state = support::entity_state(2_000);
    state.entity_id = entity_id.clone();
    let mut events = Vec::new();
    let proposal_data = &proposed["tx"]["data"];
    let proposer = proposal_data["proposer"]
        .as_str()
        .expect("proposer")
        .to_string();
    let propose_result = apply_local_entity_control_tx(
        &mut state,
        LocalEntityControlTx::Propose(EntityPropose {
            proposer,
            action: canonical(&proposal_data["action"]),
            board_hash: entity_id.clone(),
            board_epoch: 0,
            command_nonce: BigInt::from(1),
        }),
        &mut events,
        &authority(proposed),
        0,
        &std::collections::BTreeMap::new(),
    )
    .expect("propose");
    assert!(propose_result.approved_entity_txs.is_empty());
    assert_case_evidence("propose", proposed, &state, &events);

    events.clear();
    let vote_data = &voted["tx"]["data"];
    let vote_result = apply_local_entity_control_tx(
        &mut state,
        LocalEntityControlTx::Vote(EntityVote {
            proposal_id: vote_data["proposalId"]
                .as_str()
                .expect("proposalId")
                .to_string(),
            voter: vote_data["voter"].as_str().expect("voter").to_string(),
            choice: EntityVoteChoice::Yes,
            comment: vote_data["comment"].as_str().map(str::to_string),
            board_hash: entity_id,
            board_epoch: 0,
        }),
        &mut events,
        &authority(voted),
        0,
        &std::collections::BTreeMap::new(),
    )
    .expect("vote");
    assert!(vote_result.approved_entity_txs.is_empty());
    assert_case_evidence("vote", voted, &state, &events);
}

#[test]
fn typescript_signed_entity_command_matches_rust_authority_nonce_and_inner_effect() {
    let fixture = fixture();
    let case = fixture["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .find(|case| case["name"] == "entityCommand")
        .expect("entityCommand");
    let command = decode_signed_entity_command(&canonical(&case["tx"]["data"]))
        .expect("decode signed command");
    let signer = command.author_signer.clone();
    let (board, disposition) = assert_signed_entity_command(
        case["setup"]["entityId"].as_str().expect("entityId"),
        &authority(case),
        &signer,
        0,
        &command.stack_key,
        None,
        &command,
    )
    .expect("authorize signed command");
    assert_eq!(disposition, EntityCommandDisposition::Next);
    let mut state = support::entity_state(2_000);
    state.entity_id = case["setup"]["entityId"]
        .as_str()
        .expect("entityId")
        .to_string();
    let mut events = Vec::new();
    for tx in command.native_txs.clone() {
        let LocalEntityTx::Control(tx) = tx else {
            panic!("control command")
        };
        apply_local_entity_control_tx(
            &mut state,
            tx,
            &mut events,
            &authority(case),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect("apply command tx");
    }
    assert_eq!(
        advance_entity_command_nonce(&mut state.entity_command_nonces, &board, &command)
            .expect("advance nonce"),
        EntityCommandDisposition::Next,
    );
    assert_case_evidence("entityCommand", case, &state, &events);
}

#[test]
fn typescript_and_rust_entity_registry_actions_match_state_events_hashes_and_j_intents() {
    let fixture = fixture();
    let cases = fixture["cases"].as_array().expect("cases");
    for name in [
        "entityRegistryTransfer",
        "entityRegistryReleaseControlShares",
        "entityRegistryCancelAction",
    ] {
        let case = cases
            .iter()
            .find(|case| case["name"] == name)
            .expect("provider case");
        let mut state = support::entity_state(2_000);
        state.entity_id = case["setup"]["entityId"]
            .as_str()
            .expect("entityId")
            .to_string();
        state.certified_board_state = Some(provider_registry(case, false));
        if name == "entityRegistryCancelAction" {
            let transfer = cases
                .iter()
                .find(|row| row["name"] == "entityRegistryTransfer")
                .expect("transfer");
            let tx = CanonicalEntityTx::from_frame_projection(
                EntityTxKind::EntityRegistryTransfer,
                canonical(&transfer["tx"]["data"]),
            )
            .expect("transfer tx");
            let decoded = decode_local_entity_control_tx(&tx)
                .expect("decode transfer")
                .expect("control");
            apply_local_entity_control_tx(
                &mut state,
                decoded,
                &mut Vec::new(),
                &authority(case),
                0,
                &std::collections::BTreeMap::new(),
            )
            .expect("pending transfer");
        }
        let kind = EntityTxKind::parse(case["tx"]["type"].as_str().expect("type")).expect("kind");
        let tx = CanonicalEntityTx::from_frame_projection(kind, canonical(&case["tx"]["data"]))
            .expect("provider tx");
        let decoded = decode_local_entity_control_tx(&tx)
            .expect("decode")
            .expect("control");
        let mut events = Vec::new();
        let result = apply_local_entity_control_tx(
            &mut state,
            decoded,
            &mut events,
            &authority(case),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect("apply provider tx");
        assert_case_evidence(name, case, &state, &events);

        let expected_hash = &case["evidence"]["hashesToSign"][0];
        assert_eq!(result.hashes_to_sign.len(), 1, "{name}: one hash");
        assert_eq!(
            result.hashes_to_sign[0].kind,
            HashType::EntityRegistryAction,
            "{name}: hash kind"
        );
        assert_eq!(
            result.hashes_to_sign[0].hash, expected_hash["hash"],
            "{name}: hash"
        );
        assert_eq!(
            result.hashes_to_sign[0].context, expected_hash["context"],
            "{name}: context"
        );

        let EntityJOutput::EntityRegistryActionIntent {
            jurisdiction_name,
            intent,
            signer_id,
        } = &result.j_outputs[0]
        else {
            panic!("{name}: provider J output")
        };
        let expected = &case["evidence"]["jOutputs"][0];
        assert_eq!(
            jurisdiction_name,
            expected["jurisdictionName"].as_str().unwrap(),
            "{name}: jurisdiction"
        );
        assert_eq!(
            signer_id,
            expected["jTxs"][0]["data"]["signerId"].as_str().unwrap(),
            "{name}: signer"
        );
        assert_eq!(
            tagged(&canonical_entity_registry_action_intent(intent).expect("canonical intent")),
            expected["jTxs"][0]["data"]["intent"],
            "{name}: intent",
        );
    }
}

fn hex_word(value: &[u8]) -> String {
    format!("0x{}", hex::encode(value))
}

#[test]
fn typescript_and_rust_control_board_governance_match_exact_j_intents() {
    let fixture = fixture();
    let cases = fixture["cases"].as_array().expect("cases");
    for name in [
        "entityRegistryProposeControlBoard",
        "proposeOwnBoard",
        "entityRegistryActivateBoard",
    ] {
        let case = cases
            .iter()
            .find(|case| case["name"] == name)
            .expect("governance case");
        let mut state = support::entity_state(2_000);
        state.entity_id = case["setup"]["entityId"]
            .as_str()
            .expect("entityId")
            .to_string();
        state.certified_board_state = Some(provider_registry(case, true));
        let kind = EntityTxKind::parse(case["tx"]["type"].as_str().expect("type")).expect("kind");
        let tx = CanonicalEntityTx::from_frame_projection(kind, canonical(&case["tx"]["data"]))
            .expect("governance tx");
        let decoded = decode_local_entity_control_tx(&tx)
            .expect("decode")
            .expect("control");
        let mut events = Vec::new();
        let result = apply_local_entity_control_tx(
            &mut state,
            decoded,
            &mut events,
            &authority(case),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect("apply governance tx");
        assert_case_evidence(name, case, &state, &events);
        let expected = &case["evidence"]["jOutputs"][0];
        let EntityJOutput::GovernanceIntent {
            jurisdiction_name,
            intent,
        } = &result.j_outputs[0]
        else {
            panic!("{name}: governance output")
        };
        assert_eq!(
            jurisdiction_name,
            expected["jurisdictionName"].as_str().unwrap()
        );
        let data = &expected["jTxs"][0]["data"];
        match intent {
            EntityRegistryGovernanceIntent::ProposeControlBoard {
                shareholder_entity_id,
                target_entity_id,
                authority,
                encoded_board,
                target_board_epoch,
                action_nonce,
                proposal_hash,
                supporter_votes,
                signer_id,
                timestamp,
            } => {
                assert_eq!(
                    hex_word(shareholder_entity_id),
                    expected["jTxs"][0]["entityId"]
                );
                assert_eq!(hex_word(target_entity_id), data["targetEntityId"]);
                assert_eq!(hex_word(encoded_board), data["encodedBoard"]);
                assert_eq!(*authority as u64, data["authority"].as_u64().unwrap_or(1));
                assert_eq!(target_board_epoch.to_string(), data["boardEpoch"]["value"]);
                assert_eq!(action_nonce.to_string(), data["actionNonce"]["value"]);
                assert_eq!(hex_word(proposal_hash), data["proposalHash"]);
                assert_eq!(signer_id, data["signerId"].as_str().unwrap());
                assert_eq!(
                    *timestamp,
                    expected["jTxs"][0]["timestamp"].as_u64().unwrap()
                );
                assert_eq!(supporter_votes.len(), 1);
                assert_eq!(
                    hex_word(&supporter_votes[0].entity_id),
                    data["supporterVotes"][0]["entityId"]
                );
                assert!(supporter_votes[0].hanko_signature.is_none());
                assert_eq!(result.hashes_to_sign[0].hash, data["proposalHash"]);
                assert_eq!(
                    result.hashes_to_sign[0].context,
                    case["evidence"]["hashesToSign"][0]["context"]
                );
            }
            EntityRegistryGovernanceIntent::ActivateBoard {
                entity_id,
                target_entity_id,
                signer_id,
                timestamp,
            } => {
                assert_eq!(hex_word(entity_id), expected["jTxs"][0]["entityId"]);
                assert_eq!(hex_word(target_entity_id), data["targetEntityId"]);
                assert_eq!(signer_id, data["signerId"].as_str().unwrap());
                assert_eq!(
                    *timestamp,
                    expected["jTxs"][0]["timestamp"].as_u64().unwrap()
                );
                assert!(result.hashes_to_sign.is_empty());
            }
        }
    }
}

#[test]
fn a_person_with_the_majority_of_the_shares_needs_no_record_in_the_registry() {
    let fixture = fixture();
    let case = fixture["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .find(|case| case["name"] == "entityRegistryProposeControlBoard")
        .expect("governance case");
    let person = [0x77; 32];
    let mut state = support::entity_state(2_000);
    state.entity_id = hex_word(&person);
    state.certified_board_state = Some(provider_registry(case, true));
    let kind = EntityTxKind::parse(case["tx"]["type"].as_str().expect("type")).expect("kind");
    let tx = CanonicalEntityTx::from_frame_projection(kind, canonical(&case["tx"]["data"]))
        .expect("governance tx");
    let decoded = decode_local_entity_control_tx(&tx)
        .expect("decode")
        .expect("control");
    let result = apply_local_entity_control_tx(
        &mut state,
        decoded,
        &mut Vec::new(),
        &authority(case),
        0,
        &std::collections::BTreeMap::new(),
    )
    .expect("a personal wallet may propose");
    let EntityJOutput::GovernanceIntent {
        intent:
            EntityRegistryGovernanceIntent::ProposeControlBoard {
                shareholder_entity_id,
                ..
            },
        ..
    } = &result.j_outputs[0]
    else {
        panic!("governance output")
    };
    assert_eq!(shareholder_entity_id, &person);
}

fn activation_batch(event: &Value) -> FinalizedJEventBatch {
    let data = &event["data"];
    let text = |field: &str| data[field].as_str().expect("activation field");
    let number = |field: &str| text(field).parse::<BigInt>().expect("activation number");
    let j_height = event["blockNumber"].as_u64().expect("block number");
    FinalizedJEventBatch {
        j_height,
        j_block_hash: word(event["blockHash"].as_str().expect("block hash")),
        events: vec![JurisdictionEvent::BoardActivated(BoardActivatedEvent {
            metadata: JEventMetadata {
                block_number: Some(j_height),
                ..JEventMetadata::default()
            },
            entity_id: EntityId::parse(text("entityId")).expect("entity"),
            previous_board_hash: word(text("previousBoardHash")),
            new_board_hash: word(text("newBoardHash")),
            previous_board_valid_until: number("previousBoardValidUntil"),
            board_epoch: number("boardEpoch"),
            encoded_board: hex::decode(&text("encodedBoard")[2..]).expect("encoded board"),
        })],
        dispute_finalization_evidence: Vec::new(),
        reserve_updates: Vec::new(),
        account_claims: Vec::new(),
    }
}

#[test]
fn typescript_and_rust_take_the_same_board_from_its_activation() {
    let fixture = fixture();
    for case in fixture["activations"].as_array().expect("activations") {
        let name = case["name"].as_str().expect("name");
        let entity_id =
            EntityId::parse(case["setup"]["entityId"].as_str().expect("entityId")).expect("entity");
        let batches = case["events"]
            .as_array()
            .expect("events")
            .iter()
            .map(activation_batch)
            .collect::<Vec<_>>();
        let outcome =
            resolve_activated_authority(&authority(case), entity_id.as_bytes(), 1, &batches);
        if let Some(code) = case["outcome"]["error"].as_str() {
            let error = outcome.expect_err(name).to_string();
            assert!(error.contains(code), "{name}: {error}");
            continue;
        }
        let post = outcome.expect(name);
        assert_eq!(
            post.config,
            authority(&json!({ "setup": { "config": case["outcome"]["config"] } })).config,
            "{name}"
        );
        let sections = project_entity_consensus_sections(&[], Vec::new(), &post, 1)
            .expect("authority sections");
        for row in case["outcome"]["sections"].as_array().expect("sections") {
            let field = row["field"].as_str().expect("field");
            let actual = sections
                .iter()
                .find(|section| section.field == field)
                .unwrap_or_else(|| panic!("{name}: {field}"));
            assert_eq!(actual.digest, row["digest"], "{name}: {field}");
        }
    }
}
