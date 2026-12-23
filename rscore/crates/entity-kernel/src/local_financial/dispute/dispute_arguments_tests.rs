use super::*;
use crate::local_financial::test_fixtures::dispute_view;
use sha3::{Digest, Keccak256};
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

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
            })
            .collect(),
        pending_swap_fills: (0..34)
            .map(|index| (offer_id(index), fill(index)))
            .collect(),
        ..dispute_view()
    };
    let mut arguments = |owner_is_left, transformers: Option<Vec<_>>| {
        view.owner_is_left = owner_is_left;
        if let Some(transformers) = transformers {
            view.proof_body.as_mut().unwrap().transformers = transformers;
        }
        own_arguments(&view)
    };
    // TS `buildDisputeArgumentsFromState` for the same 34 offers and fills.
    for (owner_is_left, golden) in [
        (
            true,
            "0x313e58941d3f10054fcd759948028e4a7f59e8ec2388340a748688ece4d0105a",
        ),
        (
            false,
            "0x561a343284bdf0f0a368a8fbec2e4e04da7eea9bddf243b2e2c7f4c0ac0a9ab6",
        ),
    ] {
        let encoded = arguments(owner_is_left, None).unwrap();
        assert_eq!(hex(&Keccak256::digest(&encoded)), golden);
    }
    let three = Some(vec![clause(0, 10), clause(10, 29), clause(29, 34)]);
    let clauses = decode_list(&arguments(true, three).unwrap(), clause_list_param()).unwrap();
    let fills = ParamType::Array(Box::new(ParamType::Tuple(vec![
        ParamType::Uint(256),
        ParamType::Uint(256),
    ])));
    let counts = clauses.iter().map(|clause| {
        let Token::Bytes(bytes) = clause else {
            panic!("clause bytes")
        };
        let arguments = decode_list(bytes, ParamType::Tuple(vec![fills.clone()])).unwrap();
        let [Token::Array(fills)] = arguments.as_slice() else {
            panic!("only swap fills")
        };
        fills.len()
    });
    assert_eq!(counts.collect::<Vec<_>>(), [5, 9, 3]);
    let error = arguments(true, Some(vec![clause(0, 29)])).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("DISPUTE_ARGUMENT_SWAP_COUNT_MISMATCH")
    );
    view.pending_swap_fills.clear();
    assert!(own_arguments(&view).unwrap().is_empty());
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
            give_amount: 0.into(),
            want_token_id: 2,
            want_token_decimals: 6,
            want_amount: 200.into(),
            max_fee: 0.into(),
            min_net_receive: 0.into(),
            price_ticks: 0.into(),
            time_in_force: None,
            maker_is_left: false,
            created_height: 1,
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
    // and matches when both offer amounts are positive and exact.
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
    positive_view.swap_offers[0].give_amount = 100.into();
    let matched =
        started_exit_swap_arguments(&positive_body, &positive_view, [0x44; 20], false).unwrap();
    assert!(!matched.is_empty());
}
