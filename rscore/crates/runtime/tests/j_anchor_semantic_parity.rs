//! The signed anchor executes in the Entity kernel. Cold import and the
//! public Runtime input boundary have separate responsibilities.
use serde_json::{Value, json};
use xln_rscore_entity_kernel::{
    CanonicalEntityTx, ConsensusMode, EntityConsensusConfig, EntityConsensusSection,
    EntityFrameAuthority, EntityLeaderState, EntityRegistryActionState, EntityStateSlice,
    EntityTxKind, JBatchState, apply_j_history_anchor_with_account_conditions,
    compute_entity_consensus_root, compute_entity_owned_sections, compute_entity_section_digest,
    project_entity_consensus_sections,
};
use xln_rscore_protocol::{CanonicalValue, EMPTY_RADIX_ROOT};
use xln_rscore_runtime::{RuntimeEntityInput, canonical_value_from_tagged_json};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../fixtures/j-anchor/parity-v1.json"))
        .expect("TypeScript anchor vector")
}

fn initial(f: &Value) -> (EntityStateSlice, EntityFrameAuthority) {
    let signer = f["signer"].as_str().expect("signer").to_string();
    let mut state = EntityStateSlice::empty(f["entityId"].as_str().expect("entity"), 1000);
    state.height = 5;
    state.last_finalized_j_height = 9;
    state.reserves.insert(1, 99.into());
    state.entity_registry_action_state = Some(EntityRegistryActionState {
        generation: 3,
        ..Default::default()
    });
    let authority = EntityFrameAuthority {
        config: EntityConsensusConfig {
            mode: ConsensusMode::ProposerBased,
            threshold: 1,
            validators: vec![signer.clone()],
            shares: [(signer.clone(), 1)].into(),
            jurisdiction: Some(canonical_value_from_tagged_json(&f["jurisdiction"]).expect("J")),
        },
        leader_state: EntityLeaderState {
            active_validator_id: signer,
            view: 0,
            changed_at_height: 0,
        },
    };
    (state, authority)
}

fn check_root(state: &EntityStateSlice, authority: &EntityFrameAuthority, expected: &Value) {
    let owned = compute_entity_owned_sections(state, EMPTY_RADIX_ROOT, 0).expect("owned");
    let nonces = EntityConsensusSection {
        field: "nonces".into(),
        digest: compute_entity_section_digest(&CanonicalValue::Map(Vec::new())).expect("nonces"),
    };
    let actual = project_entity_consensus_sections(&[nonces], owned, authority, state.height)
        .expect("complete native section manifest");
    let rows = expected["sections"].as_array().expect("sections");
    assert_eq!(actual.len(), rows.len());
    for (section, row) in actual.iter().zip(rows) {
        assert_eq!(section.field, row["field"]);
        assert_eq!(section.digest, row["digest"], "{}", section.field);
    }
    assert_eq!(
        compute_entity_consensus_root(&actual).expect("root"),
        expected["root"]
    );
}

fn tx(data: &Value) -> CanonicalEntityTx {
    CanonicalEntityTx::from_frame_projection(
        EntityTxKind::JAnchor,
        canonical_value_from_tagged_json(data).expect("TS anchor payload"),
    )
    .expect("frame projection")
}

#[test]
fn signed_anchor_matches_every_ts_section_and_redelivery_is_idempotent() {
    let f = fixture();
    let (mut state, authority) = initial(&f);
    check_root(&state, &authority, &f["before"]);
    let claim = tx(&f["tx"]["data"]);
    assert!(
        apply_j_history_anchor_with_account_conditions(&mut state, &authority, &claim, false)
            .expect("anchor")
    );
    check_root(&state, &authority, &f["after"]);
    let committed = state.clone();
    assert!(
        !apply_j_history_anchor_with_account_conditions(&mut state, &authority, &claim, false)
            .expect("replay")
    );
    assert_eq!(state, committed);
    let board = state.certified_board_state.expect("board");
    assert_eq!(board.records().count(), 1);
    assert_eq!(board.records().next().expect("record").1.board_epoch, 2);
}

#[test]
fn ts_rejections_leave_the_entire_native_state_intact() {
    let f = fixture();
    let cases = f["rejections"].as_array().expect("rejections");
    assert_eq!(cases.len(), 10);
    for case in cases {
        let (mut state, mut authority) = initial(&f);
        let mut data = f["tx"]["data"].clone();
        match case["basis"].as_str().expect("basis") {
            "before" => (),
            "after" => {
                assert!(
                    apply_j_history_anchor_with_account_conditions(
                        &mut state,
                        &authority,
                        &tx(&data),
                        false,
                    )
                    .expect("anchor")
                )
            }
            "ahead" => {
                state.j_batch_state = Some(JBatchState {
                    entity_nonce: Some(9),
                    ..Default::default()
                })
            }
            "multiple" => {
                let other = format!("0x{}", "55".repeat(20));
                authority.config.validators.push(other.clone());
                authority.config.shares.insert(other, 1);
            }
            name => panic!("unknown initial state {name}"),
        }
        data.as_object_mut()
            .expect("data")
            .extend(case["patch"].as_object().expect("patch").clone());
        let before = state.clone();
        let error = apply_j_history_anchor_with_account_conditions(
            &mut state,
            &authority,
            &tx(&data),
            false,
        )
        .expect_err("reject");
        assert_eq!(
            error.to_string(),
            format!(
                "ENTITY_J_EVENT_INVALID:{}",
                case["reason"].as_str().expect("TS code")
            )
        );
        assert_eq!(state, before);
    }
}

#[test]
fn even_a_valid_signature_does_not_grant_raw_runtime_ingress() {
    let f = fixture();
    let input =
        json!({"entityId":f["entityId"],"signerId":f["signer"],"entityTxs":[f["tx"].clone()]});
    assert_eq!(
        RuntimeEntityInput::decode(input)
            .expect_err("protocol input")
            .to_string(),
        "RUNTIME_ENTITY_TX_EXECUTION_UNSUPPORTED:j_anchor"
    );
}
