use super::*;
use crate::local_financial::test_fixtures::{account_view, dispute_view};
use ethabi::ethereum_types::U256;
use num_bigint::BigInt;
use sha3::{Digest, Keccak256};
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

fn entry(secret: [u8; 32]) -> crate::PaybookEntry {
    crate::PaybookEntry {
        hashlock: hex(&Keccak256::digest(secret)),
        secret: Some(hex(&secret)),
        inbound_entity: Some(hex(&[0x22; 32])),
        outbound_entity: None,
        description: None,
        token_id: Some(1),
        amount: Some(BigInt::from(10)),
        sender_lock_amount: None,
        started_at_ms: Some(1),
        originated: false,
        inbound_settled: false,
        outbound_settled: false,
        secret_ack_pending: false,
        secret_ack_started_at: None,
        secret_ack_deadline_at: None,
        revealed_on_chain: false,
        pending_fee: None,
        created_timestamp: 1,
    }
}

fn payment_proof_body() -> ProofBody {
    ProofBody {
        watch_seed: [0x33; 32],
        left_response_seconds: 10,
        right_response_seconds: 20,
        offdeltas: vec![BigInt::from(7)],
        token_ids: vec![U256::from(1)],
        transformers: [None, Some([0x62; 32]), Some([0x61; 32])]
            .into_iter()
            .map(|secret| crate::j_batch::TransformerClause {
                transformer_address: [0x44; 20],
                allowances: Vec::new(),
                encoded_batch: ethabi::encode(&[Token::Tuple(vec![
                    Token::Array(
                        secret
                            .into_iter()
                            .map(|secret| {
                                Token::Tuple(vec![
                                    Token::Uint(U256::zero()),
                                    Token::Tuple(vec![
                                        Token::Bool(false),
                                        Token::Uint(U256::from(10)),
                                    ]),
                                    Token::Uint(U256::from(1000)),
                                    Token::FixedBytes(Keccak256::digest(secret).to_vec()),
                                ])
                            })
                            .collect(),
                    ),
                    Token::Array(Vec::new()),
                    Token::Array(Vec::new()),
                    Token::Array(Vec::new()),
                ])]),
            })
            .collect(),
    }
}

#[test]
fn exact_body_secrets_match_typescript_and_refresh_from_frame_overlay() {
    let state = EntityStateSlice::empty(hex(&[0x11; 32]), 130_000);
    let mut paybook = PaybookChanges::default();
    // The secrets arrive after the retained draft, in this same Entity frame.
    for byte in [0x61, 0x62, 0x63] {
        paybook.put(entry([byte; 32])).unwrap();
    }
    let body = payment_proof_body();
    let existing = ethabi::encode(&[Token::Array(vec![
        Token::Bytes(argument_tuple(&[(123.into(), 456.into())], &[])),
        Token::Bytes(Vec::new()),
        Token::Bytes(Vec::new()),
    ])]);
    let peer = hex(&[0x22; 32]);
    let refreshed =
        refresh_dispute_secret_arguments(&body, &existing, &state, &paybook, &peer, [0x44; 20])
            .unwrap();
    assert_eq!(
        hex(&Keccak256::digest(&refreshed)),
        "0x3d5b18189c6bdb292146bb5d4ab3c545bfc0916841c5e1a8a0475e99f2d80cbb"
    );
    assert_eq!(
        refresh_dispute_secret_arguments(&body, &refreshed, &state, &paybook, &peer, [0x44; 20])
            .unwrap(),
        refreshed
    );
    assert_eq!(
        refresh_dispute_secret_arguments(
            &body,
            &existing,
            &state,
            &paybook,
            &hex(&[0x55; 32]),
            [0x44; 20]
        )
        .unwrap(),
        existing
    );
    assert_eq!(
        refresh_dispute_secret_arguments(&body, &existing, &state, &paybook, &peer, [0x55; 20])
            .unwrap(),
        existing
    );

    let view = LocalAccountFinancialView {
        active: false,
        settlement_execution: Err("unused".into()),
        dispute: Some(xln_rscore_batch::ResidentAccountDisputeView {
            status: "disputed".into(),
            proof_body: Err("N7 must never be consulted".into()),
            clause_evaluator: Some([0x44; 20]),
            ..dispute_view()
        }),
        ..account_view()
    };
    let views = BTreeMap::from([(peer, view)]);
    let proof = crate::j_batch::FinalDisputeProof {
        counterentity: [0x22; 32],
        initial_nonce: U256::from(8),
        final_nonce: U256::from(8),
        proposer_is_left: true,
        initial_proofbody_hash: crate::proof_body_hash(&body).unwrap(),
        final_proofbody: body,
        starter_arguments: Vec::new(),
        other_arguments: existing,
        sig: Vec::new(),
        started_by_left: false,
        cooperative: false,
        submit_not_before_timestamp: Some(130),
    };
    let mut selected = crate::JBatch {
        dispute_finalizations: vec![proof],
        ..crate::JBatch::default()
    };
    refresh_broadcast_dispute_arguments(&mut selected, &state, &paybook, &views).unwrap();
    let exit = &selected.dispute_finalizations[0];
    assert_eq!(exit.other_arguments, refreshed);
    assert!(exit.starter_arguments.is_empty());
}

#[test]
fn every_signed_swap_clause_gets_its_own_exact_fills() {
    use xln_rscore_engine::{DisputeProofBody, DisputeTransformerClause, SwapOfferSnapshot};
    let offer_id = |index: u32| format!("offer-{index:02}");
    let fill = |index: u32| (BigInt::from(index + 1), BigInt::from(index + 101));
    let (owner, peer) = (hex(&[0x11; 32]), hex(&[0x22; 32]));
    let clause = |start: u32, end: u32| DisputeTransformerClause {
        transformer_address: [0x44; 20],
        allowances: Vec::new(),
        encoded_batch: ethabi::encode(&[Token::Tuple(vec![
            Token::Array(Vec::new()),
            Token::Array(
                (start..end)
                    .map(|index| {
                        Token::Tuple(vec![
                            Token::Bool(index % 2 == 0),
                            Token::Uint(0.into()),
                            Token::Uint(100.into()),
                            Token::Uint(1.into()),
                            Token::Uint(200.into()),
                        ])
                    })
                    .collect(),
            ),
            Token::Array(Vec::new()),
            Token::Array(Vec::new()),
        ])]),
    };
    let mut view = xln_rscore_batch::ResidentAccountDisputeView {
        clause_evaluator: Some([0x44; 20]),
        proof_body: Ok(DisputeProofBody {
            watch_seed: [0x33; 32],
            left_response_seconds: 10,
            right_response_seconds: 20,
            offdeltas: vec![BigInt::from(0), BigInt::from(0)],
            token_ids: vec![1, 2],
            transformers: vec![clause(0, 29), clause(29, 34)],
        }),
        swap_offers: (0..34)
            .rev()
            .map(|index| SwapOfferSnapshot {
                offer_id: offer_id(index),
                left_entity: owner.clone(),
                right_entity: peer.clone(),
                give_token_id: 1,
                give_token_decimals: 6,
                give_amount: 100.into(),
                want_token_id: 2,
                want_token_decimals: 6,
                want_amount: 200.into(),
                max_fee: 0.into(),
                min_net_receive: 0.into(),
                price_ticks: 0.into(),
                time_in_force: None,
                maker_is_left: index % 2 == 0,
                created_height: 1,
                quantized_give: 100.into(),
                quantized_want: 200.into(),
                cross_jurisdiction: None,
            })
            .collect(),
        pending_swap_fills: (0..34)
            .map(|index| (offer_id(index), fill(index)))
            .collect(),
        ..dispute_view()
    };
    let state = EntityStateSlice::empty(owner, 1_000);
    let mut arguments = |owner_is_left, transformers: Option<Vec<_>>| {
        view.owner_is_left = owner_is_left;
        if let Some(transformers) = transformers {
            view.proof_body.as_mut().unwrap().transformers = transformers;
        }
        own_arguments(&state, &view, &peer)
    };
    // TS `buildDisputeArgumentsFromState` for the same 34 offers and fills.
    for (owner_is_left, golden) in [
        (
            true,
            "0xb55b11aaee62ea6a770e917aaef5816adddeaf1f7660f415a2881a795dd48649",
        ),
        (
            false,
            "0xd890e744f3bb1c21fb17a64fa396c47d4918b287d86bc6c9c187656b8b58b9b9",
        ),
    ] {
        let encoded = arguments(owner_is_left, None).unwrap();
        assert_eq!(hex(&Keccak256::digest(&encoded)), golden);
    }
    let three = Some(vec![clause(0, 10), clause(10, 29), clause(29, 34)]);
    let clauses = decode_list(&arguments(true, three).unwrap(), clause_list_param()).unwrap();
    let counts = clauses.iter().map(|clause| match clause {
        Token::Bytes(bytes) => decode_arguments(bytes).unwrap().0.len(),
        _ => panic!("clause bytes"),
    });
    assert_eq!(counts.collect::<Vec<_>>(), [5, 9, 3]);
    let error = arguments(true, Some(vec![clause(0, 29)])).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("DISPUTE_ARGUMENT_SWAP_COUNT_MISMATCH")
    );
    view.pending_swap_fills.clear();
    assert!(own_arguments(&state, &view, &peer).unwrap().is_empty());
}

#[test]
fn zero_quantized_swap_offers_never_match_raw_amounts() {
    use xln_rscore_engine::{DisputeProofBody, DisputeTransformerClause, SwapOfferSnapshot};
    let (owner, peer) = (hex(&[0x11; 32]), hex(&[0x22; 32]));
    let clause = DisputeTransformerClause {
        transformer_address: [0x44; 20],
        allowances: Vec::new(),
        encoded_batch: ethabi::encode(&[Token::Tuple(vec![
            Token::Array(Vec::new()),
            Token::Array(vec![Token::Tuple(vec![
                Token::Uint(0.into()),
                Token::Uint(0.into()),
                Token::Uint(0.into()),
                Token::Uint(1.into()),
                Token::Uint(200.into()),
            ])]),
            Token::Array(Vec::new()),
            Token::Array(Vec::new()),
        ])]),
    };
    let view = xln_rscore_batch::ResidentAccountDisputeView {
        owner_is_left: true,
        clause_evaluator: Some([0x44; 20]),
        proof_body: Ok(DisputeProofBody {
            watch_seed: [0x33; 32],
            left_response_seconds: 10,
            right_response_seconds: 20,
            offdeltas: vec![BigInt::from(0), BigInt::from(0)],
            token_ids: vec![1, 2],
            transformers: vec![clause.clone()],
        }),
        swap_offers: vec![SwapOfferSnapshot {
            offer_id: "offer-zero".into(),
            left_entity: owner.clone(),
            right_entity: peer.clone(),
            give_token_id: 1,
            give_token_decimals: 6,
            give_amount: 100.into(),
            want_token_id: 2,
            want_token_decimals: 6,
            want_amount: 200.into(),
            max_fee: 0.into(),
            min_net_receive: 0.into(),
            price_ticks: 0.into(),
            time_in_force: None,
            maker_is_left: false,
            created_height: 1,
            quantized_give: 0.into(),
            quantized_want: 200.into(),
            cross_jurisdiction: None,
        }],
        pending_swap_fills: BTreeMap::from([("offer-zero".into(), (50.into(), 100.into()))]),
        post_pending: None,
        ..dispute_view()
    };
    let encoded_body = ethabi::encode(&[Token::Tuple(vec![
        Token::FixedBytes(vec![0x33; 32]),
        Token::Uint(10.into()),
        Token::Uint(20.into()),
        Token::Array(vec![
            Token::Tuple(vec![Token::Int(0.into()), Token::Uint(0.into())]),
            Token::Tuple(vec![Token::Int(0.into()), Token::Uint(0.into())]),
        ]),
        Token::Array(vec![Token::Uint(1.into()), Token::Uint(2.into())]),
        Token::Array(vec![Token::Tuple(vec![
            Token::Address([0x44; 20].into()),
            Token::Bytes(clause.encoded_batch.clone()),
            Token::Array(Vec::new()),
        ])]),
    ])]);
    let body = crate::j_batch::decode_proof_body(&encoded_body).unwrap();
    let result = started_exit_swap_arguments(&body, &view, [0x44; 20], false).unwrap();
    assert!(result.is_empty());

    // Positive control: flags = 4 (giveIsBase, ownerIsLeft = false) decodes as Uint(8)
    // and matches when quantized_give / quantized_want are positive and exact.
    let positive_batch = ethabi::encode(&[Token::Tuple(vec![
        Token::Array(Vec::new()),
        Token::Array(vec![Token::Tuple(vec![
            Token::Uint(4.into()),
            Token::Uint(0.into()),
            Token::Uint(100.into()),
            Token::Uint(1.into()),
            Token::Uint(200.into()),
        ])]),
        Token::Array(Vec::new()),
        Token::Array(Vec::new()),
    ])]);
    let mut positive_body = body.clone();
    positive_body.transformers[0].encoded_batch = positive_batch;
    let mut positive_view = view;
    positive_view.swap_offers[0].quantized_give = 100.into();
    let matched =
        started_exit_swap_arguments(&positive_body, &positive_view, [0x44; 20], false).unwrap();
    assert!(!matched.is_empty());
}

#[test]
fn refresh_dispute_secret_arguments_sanitizes_oversized_existing_output() {
    let state = EntityStateSlice::empty(hex(&[0x11; 32]), 130_000);
    let body = payment_proof_body();
    let peer = hex(&[0x22; 32]);
    let fills = vec![(U256::one(), U256::one()); 1_100];
    let existing = ethabi::encode(&[Token::Array(vec![
        Token::Bytes(argument_tuple(&fills, &[])),
        Token::Bytes(Vec::new()),
        Token::Bytes(Vec::new()),
    ])]);
    assert!(existing.len() > MAX_ARGUMENT_BYTES);
    let mut paybook = PaybookChanges::default();
    // Neither retaining the draft nor trying to append a secret may leak an oversized argument.
    for known in [false, true] {
        if known {
            paybook.put(entry([0x62; 32])).unwrap();
        }
        let refreshed =
            refresh_dispute_secret_arguments(&body, &existing, &state, &paybook, &peer, [0x44; 20])
                .unwrap();
        assert!(refreshed.is_empty());
    }
}
