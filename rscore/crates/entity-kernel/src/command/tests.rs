use std::collections::BTreeMap;

use num_bigint::BigInt;
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use super::*;
use crate::{
    ConsensusMode, EntityConsensusConfig, EntityFrameAuthority, EntityLeaderState,
    EntityVoteChoice, LocalEntityControlTx,
};

const SIGNER: &str = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";

fn number(value: u64) -> CanonicalValue {
    CanonicalValue::Number(CanonicalNumber::try_from_u64(value).expect("number"))
}

fn object(entries: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
    CanonicalValue::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.into(), value))
            .collect(),
    )
}

fn command_fixture() -> CanonicalValue {
    let signer = SIGNER;
    let inner = object(vec![
        ("type", CanonicalValue::String("directPayment".into())),
        (
            "data",
            object(vec![
                (
                    "targetEntityId",
                    CanonicalValue::String(format!("0x{}", "22".repeat(32))),
                ),
                ("tokenId", number(1)),
                ("amount", CanonicalValue::BigInt(7.into())),
                (
                    "route",
                    CanonicalValue::Array(vec![
                        CanonicalValue::String(format!("0x{}", "33".repeat(32))),
                        CanonicalValue::String(format!("0x{}", "44".repeat(32))),
                    ]),
                ),
                ("deliveryMode", CanonicalValue::String("direct".into())),
            ]),
        ),
    ]);
    let proposal = object(vec![
        ("type", CanonicalValue::String("propose".into())),
        ("data", object(vec![
            ("proposer", CanonicalValue::String(signer.into())),
            ("action", object(vec![
                ("type", CanonicalValue::String("entity_transaction".into())),
                ("data", object(vec![
                    ("version", number(1)),
                    ("actionHash", CanonicalValue::String("0xd3e4196bae8f3acd6cdce108c0f6e94f51daa196d510db52ddd503e0cd3d61f1".into())),
                    ("txs", CanonicalValue::Array(vec![inner])),
                ])),
            ])),
        ])),
    ]);
    object(vec![
        ("version", number(1)),
        ("entityId", CanonicalValue::String("0xc2a0d9cd6291049ac6e77327a00d94638bface4c078a7db5c9fd68ef57d19a64".into())),
        ("stackKey", CanonicalValue::String(UNREGISTERED_ENTITY_COMMAND_STACK_KEY.into())),
        ("boardHash", CanonicalValue::String("0xc2a0d9cd6291049ac6e77327a00d94638bface4c078a7db5c9fd68ef57d19a64".into())),
        ("boardEpoch", number(0)),
        ("authorSignerId", CanonicalValue::String(signer.into())),
        ("authorSigner", CanonicalValue::String(signer.into())),
        ("nonce", CanonicalValue::BigInt(1.into())),
        ("txsHash", CanonicalValue::String("0x8823ed776f0edfacf6a69f73c7e97b9147a536c9b8cee9f1b7a818a372f51868".into())),
        ("txs", CanonicalValue::Array(vec![proposal])),
        ("signature", CanonicalValue::String("0x51613383daa0779d5ee8b2891b47dccda7d812f966086f932168aea8fa1cf2085a155d81add14ae03cc9678e554f19d75a5e9eef77ad2922d52f135bab27362f01".into())),
    ])
}

fn authority() -> EntityFrameAuthority {
    let signer = SIGNER.to_string();
    EntityFrameAuthority {
        config: EntityConsensusConfig {
            mode: ConsensusMode::ProposerBased,
            threshold: 1,
            validators: vec![signer.clone()],
            shares: BTreeMap::from([(signer.clone(), 1)]),
            jurisdiction: None,
        },
        leader_state: EntityLeaderState {
            active_validator_id: signer,
            view: 0,
            changed_at_height: 0,
        },
    }
}

fn text(value: &str) -> CanonicalValue {
    CanonicalValue::String(value.into())
}

fn typed(kind: &str, data: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
    object(vec![("type", text(kind)), ("data", object(data))])
}

/// The command of the fixture with `tx` as its only transaction.
fn decode_single(tx: CanonicalValue) -> Result<Vec<LocalEntityTx>, EntityCommandError> {
    let CanonicalValue::Object(mut fields) = command_fixture() else {
        unreachable!()
    };
    let txs = vec![tx];
    let txs_hash = hash::hash_entity_command_txs(&txs)?;
    for (key, value) in &mut fields {
        match key.as_str() {
            "txsHash" => *value = text(&txs_hash),
            "txs" => *value = CanonicalValue::Array(txs.clone()),
            _ => {}
        }
    }
    decode_signed_entity_command(&CanonicalValue::Object(fields)).map(|command| command.native_txs)
}

/// Parity target: the `vote` rows of `core/entity/tx-validation/index.ts`.
#[test]
fn a_vote_knows_three_choices_and_a_short_comment() {
    let vote = |choice: &str, extra: Option<(&str, String)>| {
        let mut data = vec![
            ("proposalId", text("prop_1")),
            ("voter", text(SIGNER)),
            ("choice", text(choice)),
        ];
        data.extend(extra.map(|(key, value)| (key, CanonicalValue::String(value))));
        decode_single(typed("vote", data))
    };
    for (choice, expected) in [
        ("yes", EntityVoteChoice::Yes),
        ("no", EntityVoteChoice::No),
        ("abstain", EntityVoteChoice::Abstain),
    ] {
        let native = vote(choice, None).expect(choice);
        let [LocalEntityTx::Control(LocalEntityControlTx::Vote(cast))] = &native[..] else {
            panic!("a vote: {native:?}");
        };
        assert_eq!((cast.choice, &cast.comment), (expected, &None));
    }
    // The limit counts the units of a JavaScript string. This sign takes two.
    let comment = |signs: usize| Some(("comment", "\u{1f5f3}".repeat(signs)));
    assert!(vote("no", comment(140)).is_ok());
    for (choice, extra, reason) in [
        ("no", comment(141), "ENTITY_PROPOSAL_COMMENT_TOO_LONG:282"),
        ("maybe", None, "ENTITY_PROPOSAL_VOTE_CHOICE_INVALID"),
        (
            "no",
            Some(("weight", "9".into())),
            "ENTITY_COMMAND_FIELDS_INVALID:command.vote",
        ),
    ] {
        let error = vote(choice, extra).expect_err(reason).to_string();
        assert!(error.contains(reason), "{error}");
    }
}

/// Parity target: `isCollectiveEntityActionTx` and `assertEntityProposalAction`.
#[test]
fn a_proposal_speaks_for_no_single_member_and_names_its_hash_one_way() {
    let propose = |inner: CanonicalValue, capitals: bool| {
        let txs = vec![inner];
        let mut action_hash = hash::hash_collective_action_txs(&txs)?;
        if capitals {
            action_hash = format!("0x{}", action_hash[2..].to_uppercase());
        }
        let action = typed(
            "entity_transaction",
            vec![
                ("version", number(1)),
                ("actionHash", text(&action_hash)),
                ("txs", CanonicalValue::Array(txs)),
            ],
        );
        decode_single(typed(
            "propose",
            vec![("proposer", text(SIGNER)), ("action", action)],
        ))
    };
    let clear_batch = || typed("j_clear_batch", vec![]);
    assert!(propose(clear_batch(), false).is_ok());
    let chat = typed(
        "chat",
        vec![("from", text(SIGNER)), ("message", text("hi"))],
    );
    let clear = typed(
        "materializeCrossJurisdictionClear",
        vec![
            ("proposerSignerId", text(SIGNER)),
            ("orderId", text("order")),
            ("binary", text("0x")),
        ],
    );
    for (inner, capitals, reason) in [
        (chat, false, "ENTITY_COLLECTIVE_ACTION_TX_FORBIDDEN:chat"),
        (
            clear,
            false,
            "ENTITY_COLLECTIVE_ACTION_TX_FORBIDDEN:materializeCrossJurisdictionClear",
        ),
        (clear_batch(), true, "ENTITY_PROPOSAL_ACTION_HASH_MISMATCH"),
    ] {
        let error = propose(inner, capitals).expect_err(reason).to_string();
        assert!(error.contains(reason), "{error}");
    }
}

#[test]
fn a_chat_line_has_no_other_field() {
    let chat = |extra: &[&str]| {
        let mut data = vec![("from", text(SIGNER)), ("message", text(""))];
        data.extend(extra.iter().map(|key| (*key, text("x"))));
        decode_single(typed("chat", data))
    };
    assert!(chat(&[]).is_ok());
    assert!(chat(&["to"]).is_err());
}

#[test]
fn matches_typescript_signed_command_vector_and_nonce_rules() {
    let command = decode_signed_entity_command(&command_fixture()).expect("command");
    assert_eq!(
        command.command_hash,
        "0xd8f022e3d1ff494cf10ccb1faaab11386ef034d55ae3e76cb65f5b4f6ac1419e"
    );
    assert_eq!(command.native_txs.len(), 1);
    assert_eq!(
        current_entity_command_board_hash(&authority(), &command.author_signer).expect("board"),
        command.board_hash
    );
    let (board, disposition) = assert_signed_entity_command(
        &command.entity_id,
        &authority(),
        &command.author_signer,
        0,
        UNREGISTERED_ENTITY_COMMAND_STACK_KEY,
        None,
        &command,
    )
    .expect("verified");
    assert_eq!(disposition, EntityCommandDisposition::Next);
    let mut state = None;
    advance_entity_command_nonce(&mut state, &board, &command).expect("advance");
    assert_eq!(
        get_entity_command_disposition(state.as_ref(), &command).expect("retry"),
        EntityCommandDisposition::Retry
    );
}

#[test]
fn weighted_board_hash_matches_typescript() {
    let left = format!("0x{}", "11".repeat(20));
    let right = format!("0x{}", "22".repeat(20));
    let authority = EntityFrameAuthority {
        config: EntityConsensusConfig {
            mode: ConsensusMode::ProposerBased,
            threshold: 2,
            validators: vec![left.clone(), right.clone()],
            shares: BTreeMap::from([(left.clone(), 1), (right.clone(), 2)]),
            jurisdiction: None,
        },
        leader_state: EntityLeaderState {
            active_validator_id: left.clone(),
            view: 0,
            changed_at_height: 0,
        },
    };
    assert_eq!(
        current_entity_command_board_hash(&authority, &left).expect("board hash"),
        "0xb2833a6c8de583ecbe7708c5cd0ba6f96ccaf503c6a1fd3d34167d71667cd25e"
    );
}

#[test]
fn cancellation_gap_and_signature_encoding_are_strict() {
    let command = decode_signed_entity_command(&command_fixture()).expect("command");
    let state = EntityCommandNonceState {
        version: 1,
        board_hash: command.board_hash.clone(),
        board_epoch: 0,
        by_signer: BTreeMap::from([(
            command.author_signer_id.clone(),
            EntityCommandNonceRecord {
                nonce: 1.into(),
                command_hash: format!("0x{}", "11".repeat(32)),
            },
        )]),
    };
    assert_eq!(
        get_entity_command_disposition(Some(&state), &command).expect("cancel"),
        EntityCommandDisposition::Cancel
    );
    let mut gap = command.clone();
    gap.nonce = BigInt::from(3_u8);
    assert!(
        get_entity_command_disposition(Some(&state), &gap)
            .expect_err("gap")
            .to_string()
            .contains("ENTITY_COMMAND_NONCE_MISMATCH:3:2")
    );
    let mut invalid_v = command_fixture();
    let CanonicalValue::Object(fields) = &mut invalid_v else {
        unreachable!()
    };
    let signature = fields
        .iter_mut()
        .find(|(key, _)| key == "signature")
        .expect("signature");
    let CanonicalValue::String(value) = &mut signature.1 else {
        unreachable!()
    };
    value.replace_range(value.len() - 2.., "1b");
    assert!(
        decode_signed_entity_command(&invalid_v)
            .expect_err("v=27")
            .to_string()
            .contains("SIGNATURE_INVALID")
    );
}

/// The TypeScript engine reads the same vectors: account-input-commitment.test.ts.
#[test]
fn the_command_and_frame_hashes_bind_what_the_payer_pays_beside_what_the_payee_gets() {
    let vectors: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../core/__tests__/rscore/trusted-fee-hash-vectors.json"
    ))
    .expect("vectors");
    let text = |value: &str| CanonicalValue::String(value.into());
    let [entity, peer, hub, root] =
        ["aa", "bb", "11", "22"].map(|byte| format!("0x{}", byte.repeat(32)));
    let proposer = format!("0x{}", "01".repeat(20));
    let context = object(vec![
        ("version", number(1)),
        ("proposerReplicaId", text(&format!("{entity}:{proposer}"))),
        ("entityId", text(&entity)),
        ("proposerSignerId", text(&proposer)),
        ("parentFrameHash", text(&hub)),
        ("height", number(4)),
        ("gossipProfiles", CanonicalValue::Array(Vec::new())),
        ("peerAssertions", CanonicalValue::Array(Vec::new())),
        (
            "htlc",
            object(vec![
                ("version", number(1)),
                ("entries", CanonicalValue::Array(Vec::new())),
                ("originated", CanonicalValue::Array(Vec::new())),
            ]),
        ),
    ]);
    for vector in vectors.as_array().expect("list") {
        let sender_amount: BigInt = vector["senderAmount"]
            .as_str()
            .and_then(|amount| amount.parse().ok())
            .expect("amount");
        let data = object(vec![
            ("targetEntityId", text(&peer)),
            ("tokenId", number(1)),
            ("amount", CanonicalValue::BigInt(7.into())),
            ("senderAmount", CanonicalValue::BigInt(sender_amount)),
            (
                "route",
                CanonicalValue::Array(vec![text(&entity), text(&hub), text(&peer)]),
            ),
            ("deliveryMode", text("trusted")),
            ("trustedGatewayEntityId", text(&hub)),
        ]);
        let command = object(vec![
            ("type", text("directPayment")),
            ("data", data.clone()),
        ]);
        assert_eq!(
            super::hash::hash_entity_command_txs(&[command]).expect("command hash"),
            vector["command"].as_str().expect("command")
        );
        let tx = crate::CanonicalEntityTx::from_frame_projection(
            crate::EntityTxKind::DirectPayment,
            data,
        )
        .expect("tx");
        let frame = crate::compute_entity_frame_hash(&crate::EntityFrameBody {
            parent_frame_hash: &hub,
            height: 4,
            timestamp: 1_700_000_000_456,
            txs: &[tx],
            events: &[],
            entity_id: &entity,
            state_root: &root,
            authority_root: &root,
            entity_context: &context,
            entity_context_bytes: None,
            j_prefix_certificate: None,
        })
        .expect("frame hash");
        assert_eq!(frame, vector["frame"].as_str().expect("frame"));
    }
}
