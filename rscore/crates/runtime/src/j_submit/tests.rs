use ethabi::ethereum_types::U256;
use num_bigint::BigInt;
use sha3::{Digest, Keccak256};

use super::submission::{depository_batch_hash, process_batch_calldata};
use super::*;

fn word(byte: u8) -> Word {
    [byte; 32]
}
fn address(byte: u8) -> Address {
    [byte; 20]
}

#[test]
fn empty_batch_matches_typescript_and_roundtrips() {
    let encoded = encode_j_batch(&JBatch::default()).expect("encode");
    assert_eq!(encoded.len(), 736);
    assert_eq!(
        hex::encode(Keccak256::digest(&encoded)),
        "142f9752c591222cece787c2b1522d5ed2530f234d03a3104ca6f2cb9dccb488"
    );
    assert_eq!(decode_j_batch(&encoded).expect("decode"), JBatch::default());
}

#[test]
fn operation_sections_match_the_typescript_batch_vector() {
    let mut batch = JBatch::default();
    batch.reserve_to_reserve.push(ReserveToReserve {
        receiving_entity: word(0x11),
        token_id: 4.into(),
        amount: 5.into(),
    });
    batch.reserve_to_collateral.push(ReserveToCollateral {
        token_id: 6.into(),
        receiving_entity: word(0x22),
        pairs: vec![EntityAmount {
            entity: word(0x33),
            amount: 7.into(),
        }],
    });
    batch.collateral_to_reserve.push(CollateralToReserve {
        counterparty: word(0x44),
        token_id: 8.into(),
        amount: 9.into(),
        nonce: 10.into(),
        sig: vec![0xaa, 0xbb],
    });
    batch.settlements.push(Settlement {
        left_entity: word(0x55),
        right_entity: word(0x66),
        diffs: vec![SettlementDiff {
            token_id: 11.into(),
            left_diff: BigInt::from(-12),
            right_diff: BigInt::from(13),
            collateral_diff: BigInt::from(-14),
            ondelta_diff: BigInt::from(15),
        }],
        forgive_debts: vec![DebtForgiveness {
            left_is_debtor: true,
            token_id: 16.into(),
            debt_index: 0.into(),
            created_seq: 1.into(),
        }],
        sig: vec![0xcc],
        nonce: 17.into(),
    });
    batch
        .external_token_to_reserve
        .push(ExternalTokenToReserve {
            entity: word(0x77),
            contract_address: address(0x88),
            external_token_id: 18.into(),
            token_type: 1,
            internal_token_id: 19.into(),
            amount: 20.into(),
        });
    batch
        .reserve_to_external_token
        .push(ReserveToExternalToken {
            receiving_entity: word(0x99),
            token_id: 21.into(),
            amount: 22.into(),
        });
    batch.reveal_secrets.push(SecretReveal {
        transformer: address(0xaa),
        secret: word(0xbb),
    });
    batch
        .hash_ladder_registrations
        .push(HashLadderRegistration {
            full_hash: word(0xdd),
            partial_root: word(0xee),
            witness: HashLadderWitness {
                fill_ratio: 123,
                full_secret: word(0xff),
                reveals: [word(1), word(2), word(3), word(4)],
            },
        });
    let encoded = encode_j_batch(&batch).expect("encode");
    assert_eq!(encoded.len(), 2_688);
    assert_eq!(
        hex::encode(Keccak256::digest(&encoded)),
        "ba7ed61f4c894ae7e938eceb1163a5652d2ded309b74bc737f2ee01ecee8248c"
    );
    assert_eq!(decode_j_batch(&encoded).expect("decode"), batch);
}

#[test]
fn domain_calldata_and_eip1559_signing_match_ethers() {
    let encoded = encode_j_batch(&JBatch::default()).expect("encode");
    let depository = address(0x12);
    let entity_id = word(0x34);
    let batch_hash = depository_batch_hash(31_337, &depository, &entity_id, &encoded, 23.into());
    assert_eq!(
        hex::encode(batch_hash),
        "b48023e5b44082f0a19f9a28dc034ad5867d59cd3eafcdeadaa56995b5b51952"
    );
    let calldata = process_batch_calldata(&entity_id, &encoded, &[0xaa, 0xbb], 23.into());
    assert_eq!(calldata.len(), 964);
    assert_eq!(
        hex::encode(Keccak256::digest(&calldata)),
        "f6eb84312483cd017d067446c84c3714120b323f06280d271eb79999f43b6a7f"
    );
    assert_eq!(
        decode_process_batch_calldata(&calldata).expect("decode").0,
        encoded
    );
    let signed = Eip1559Transaction {
        chain_id: 31_337,
        nonce: 7,
        max_priority_fee_per_gas: U256::from(1_000_000_000_u64),
        max_fee_per_gas: U256::from(3_000_000_000_u64),
        gas_limit: U256::from(500_000_u64),
        to: depository,
        value: U256::zero(),
        data: calldata,
    }
    .sign(&word(1))
    .expect("sign");
    assert_eq!(
        hex::encode(signed.hash),
        "c52533affd9d99fc0574d9e84fe577ca9ff65227e5c5cdebfd6add544afba25a"
    );
}

fn finalization() -> FinalDisputeProof {
    FinalDisputeProof {
        counterentity: word(2),
        initial_nonce: 1.into(),
        final_nonce: 3.into(),
        proposer_is_left: true,
        initial_proofbody_hash: word(3),
        final_proofbody: ProofBody {
            watch_seed: word(4),
            left_response_seconds: 10,
            right_response_seconds: 10,
            offdeltas: vec![0.into()],
            token_ids: vec![1.into()],
            transformers: vec![],
        },
        starter_arguments: vec![],
        other_arguments: vec![],
        sig: vec![],
        started_by_left: false,
        cooperative: false,
        submit_not_before_timestamp: Some(100),
    }
}

#[test]
fn a_step_without_gas_waits_for_a_top_up_like_one_without_a_connection() {
    assert!(JSubmitError::Transaction("operator-unfunded").is_transient());
    assert!(JSubmitError::Rpc("timeout".into()).is_transient());
    assert!(!JSubmitError::Transaction("receipt-reverted").is_transient());
}

#[test]
fn finalization_checks_chain_deadline_and_exact_account_identity() {
    use ethabi::Token;
    let finalization = finalization();
    let mut account = vec![Token::Uint(U256::zero()); 15];
    account[0] = Token::Uint(1.into());
    account[1] = Token::FixedBytes(word(4).to_vec());
    account[2] = Token::Uint(100.into());
    account[6] = Token::FixedBytes(word(3).to_vec());
    account[14] = Token::Bool(false);
    let gate = super::submission::classify_finalization_chain_time;
    assert!(
        matches!(gate(&finalization, &account, 99), Err(JSubmitError::Rpc(message)) if message.starts_with("DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME"))
    );
    assert_eq!(gate(&finalization, &account, 100), Ok(()));
    for (index, forged) in [
        (0, Token::Uint(2.into())),
        (2, Token::Uint(101.into())),
        (6, Token::FixedBytes(word(5).to_vec())),
        (14, Token::Bool(true)),
    ] {
        let mut altered = account.clone();
        altered[index] = forged;
        assert_eq!(
            gate(&finalization, &altered, 101),
            Err(JSubmitError::Transaction(
                "finalization-chain-identity-mismatch"
            ))
        );
    }
    account[1] = Token::FixedBytes(word(0).to_vec());
    assert_eq!(gate(&finalization, &account, 99), Ok(()));
}

/// The rows of TS `jadapter-process-batch-gas.test.ts` and `rpc-gas-estimation.test.ts`.
#[test]
fn the_transaction_gas_cap_is_the_typescript_table() {
    use super::calldata::transaction_gas_cap;
    for (chain_id, block, cap) in [
        (1_u64, 60_000_000_u64, 16_777_216_u64),
        (11_155_111, 60_000_000, 16_777_216),
        (8_453, 60_000_000, 16_777_216),
        (84_532, 60_000_000, 16_777_216),
        (56, 60_000_000, 16_777_216),
        (4_217, 500_000_000, 30_000_000),
        (42_431, 500_000_000, 30_000_000),
        (391_337, 6_000_000, 6_000_000),
        (391_337, 10_000_000, 10_000_000),
        (391_337, 30_000_000, 10_000_000),
        // An unlisted chain is held to its block and to nothing lower.
        (31_337, 60_000_000, 60_000_000),
        (31_337, 8_000_000, 8_000_000),
        (137, 30_000_000, 30_000_000),
        (1, 5_000_000, 5_000_000),
    ] {
        assert_eq!(
            transaction_gas_cap(chain_id, block.into()),
            Ok(cap.into()),
            "{chain_id}, block={block}"
        );
    }
    assert_eq!(
        transaction_gas_cap(31_337, U256::zero()),
        Err(JSubmitError::Transaction("block-gas-limit"))
    );
}

#[test]
fn a_call_asks_for_the_gas_limit_typescript_asks_for() {
    use super::calldata::{call_gas_limit, transaction_gas_cap};
    let over_cap = || Err(JSubmitError::Transaction("gas-estimate-over-cap"));
    let plain = finalization();
    let mut clauses = finalization();
    clauses
        .final_proofbody
        .transformers
        .push(TransformerClause {
            transformer_address: address(9),
            encoded_batch: vec![1],
            allowances: vec![],
        });
    let ethereum = (1_u64, 60_000_000_u64);
    let tempo = (42_431, 500_000_000);
    let xlnc = (391_337, 10_000_000);
    let smaller_xlnc = (391_337, 6_000_000);
    let small_block = (31_337, 8_000_000);
    let polygon = (137, 30_000_000);
    // (finalization, chain, estimate, EVM limit at 20% headroom, TRON limit)
    for (finalization, (chain_id, block), estimated, evm, tron) in [
        (
            Some(&clauses),
            ethereum,
            267_000_u64,
            Ok(5_000_000_u64),
            5_000_000_u64,
        ),
        (
            Some(&clauses),
            ethereum,
            8_600_000,
            Ok(10_320_000),
            10_320_000,
        ),
        (Some(&plain), ethereum, 267_000, Ok(320_400), 320_400),
        // Headroom is cut to the cap; the estimate still fits.
        (Some(&plain), ethereum, 15_000_000, Ok(1 << 24), 18_000_000),
        (Some(&plain), ethereum, 1 << 24, Ok(1 << 24), 20_132_660),
        // An estimate over the cap is refused, never cut.
        (
            Some(&plain),
            ethereum,
            (1 << 24) + 1,
            over_cap(),
            20_132_661,
        ),
        (Some(&clauses), ethereum, 20_000_000, over_cap(), 24_000_000),
        (Some(&plain), tempo, 20_000_000, Ok(24_000_000), 24_000_000),
        (Some(&plain), tempo, 26_000_000, Ok(30_000_000), 31_200_000),
        (Some(&plain), tempo, 31_000_000, over_cap(), 37_200_000),
        // No rule is assumed for an unlisted chain: a 20M dispute fits a 30M block.
        (
            Some(&plain),
            polygon,
            20_000_000,
            Ok(24_000_000),
            24_000_000,
        ),
        (
            Some(&plain),
            polygon,
            26_000_000,
            Ok(30_000_000),
            31_200_000,
        ),
        (Some(&plain), polygon, 30_000_001, over_cap(), 36_000_002),
        // The current XLNC profile allows estimates above the former 6M limit.
        (None, xlnc, 7_000_000, Ok(8_400_000), 8_400_000),
        (None, xlnc, 9_000_000, Ok(10_000_000), 10_800_000),
        (None, xlnc, 10_000_000, Ok(10_000_000), 12_000_000),
        (None, xlnc, 10_000_001, over_cap(), 12_000_002),
        // A smaller observed block still limits both ordinary and dispute batches.
        (None, smaller_xlnc, 5_200_000, Ok(6_000_000), 6_240_000),
        (None, smaller_xlnc, 4_000_000, Ok(4_800_000), 4_800_000),
        (None, smaller_xlnc, 6_000_001, over_cap(), 7_200_002),
        (Some(&plain), smaller_xlnc, 7_000_000, over_cap(), 8_400_000),
        (
            Some(&clauses),
            small_block,
            267_000,
            Ok(5_000_000),
            5_000_000,
        ),
        (
            Some(&clauses),
            small_block,
            7_000_000,
            Ok(8_000_000),
            8_400_000,
        ),
        (
            Some(&clauses),
            small_block,
            8_600_000,
            over_cap(),
            10_320_000,
        ),
    ] {
        let batch = JBatch {
            dispute_finalizations: finalization.into_iter().cloned().collect(),
            ..Default::default()
        };
        let calldata =
            process_batch_calldata(&word(1), &encode_j_batch(&batch).unwrap(), &[2], 3.into());
        let cap = transaction_gas_cap(chain_id, block.into()).unwrap();
        let note = format!("chain={chain_id}, estimate={estimated}");
        let limit = call_gas_limit(&calldata, estimated.into(), 12_000, Some(cap));
        assert_eq!(limit, evm.map(U256::from), "{note}");
        let energy = call_gas_limit(&calldata, estimated.into(), 12_000, None);
        assert_eq!(energy, Ok(tron.into()), "tron, {note}");
    }
    // A call that is not a processBatch has no floor and the same cap.
    let cap = transaction_gas_cap(391_337, 6_000_000.into()).unwrap();
    assert_eq!(
        call_gas_limit(&[1], 5_200_000.into(), 12_000, Some(cap)),
        Ok(6_000_000.into())
    );
    assert_eq!(
        call_gas_limit(&[1], 6_000_001.into(), 12_000, Some(cap)),
        over_cap().map(U256::from)
    );
    assert_eq!(
        call_gas_limit(&[1], U256::zero(), 12_000, Some(cap)),
        Err(JSubmitError::Transaction("gas-estimate"))
    );
}

#[test]
fn watchtower_transformer_counter_dispute_uses_capped_protocol_budget() {
    use super::calldata::{call_gas_limit, dispute_call_selectors, transaction_gas_cap};
    use ethabi::{Token, ethereum_types::H160};
    let build = |has_transformer: bool| {
        let transformers = if has_transformer {
            vec![Token::Tuple(vec![
                Token::Address(H160::from(address(9))),
                Token::Bytes(vec![1]),
                Token::Array(vec![]),
            ])]
        } else {
            vec![]
        };
        let proof = Token::Tuple(vec![
            Token::FixedBytes(word(2).to_vec()),
            Token::Uint(1.into()),
            Token::Uint(3.into()),
            Token::Bool(true),
            Token::FixedBytes(word(3).to_vec()),
            Token::Tuple(vec![
                Token::FixedBytes(word(4).to_vec()),
                Token::Uint(10.into()),
                Token::Uint(10.into()),
                Token::Array(vec![Token::Tuple(vec![
                    Token::Int(0.into()),
                    Token::Uint(0.into()),
                ])]),
                Token::Array(vec![Token::Uint(1.into())]),
                Token::Array(transformers),
            ]),
            Token::Bytes(vec![]),
            Token::Bytes(vec![]),
            Token::Bytes(vec![]),
            Token::Bool(false),
            Token::Bool(false),
        ]);
        let mut calldata = dispute_call_selectors()[1].to_vec();
        calldata.extend_from_slice(&ethabi::encode(&[
            Token::FixedBytes(word(1).to_vec()),
            proof,
            Token::Uint(60.into()),
            Token::Uint(1.into()),
            Token::Bytes(vec![]),
        ]));
        calldata
    };
    let transformer = build(true);
    let plain = build(false);
    let xlnc_cap = transaction_gas_cap(391_337, 6_000_000.into()).unwrap();
    let polygon_cap = transaction_gas_cap(137, 30_000_000.into()).unwrap();
    let tempo_cap = transaction_gas_cap(42_431, 500_000_000.into()).unwrap();
    // Native TRON (cap = None) uses the full protocol dispute ceiling.
    assert_eq!(
        call_gas_limit(&transformer, U256::zero(), 12_000, None),
        Ok((1_u64 << 24).into())
    );
    let profile_cap = transaction_gas_cap(391_337, 10_000_000.into()).unwrap();
    assert_eq!(
        call_gas_limit(&transformer, 7_000_000.into(), 12_000, Some(profile_cap)),
        Ok(10_000_000.into())
    );
    assert_eq!(
        call_gas_limit(&plain, 7_000_000.into(), 12_000, Some(profile_cap)),
        Ok(8_400_000.into())
    );
    // XLNC caps even when eth_estimateGas exceeds the block gas limit.
    assert_eq!(
        call_gas_limit(&transformer, 7_000_000.into(), 12_000, Some(xlnc_cap)),
        Ok(6_000_000.into())
    );
    // Tempo and Polygon cap to the 16,777,216 protocol dispute ceiling.
    assert_eq!(
        call_gas_limit(&transformer, 20_000_000.into(), 12_000, Some(tempo_cap)),
        Ok((1_u64 << 24).into())
    );
    assert_eq!(
        call_gas_limit(&transformer, 20_000_000.into(), 12_000, Some(polygon_cap)),
        Ok((1_u64 << 24).into())
    );
    // Plain watchtower counter-disputes still refuse an estimate over cap.
    assert_eq!(
        call_gas_limit(&plain, 7_000_000.into(), 12_000, Some(xlnc_cap)),
        Err(JSubmitError::Transaction("gas-estimate-over-cap"))
    );
}

/// A node may estimate a reveal against one that only waits in its pool, and the cap of the chain still holds.
#[test]
fn a_reveal_asks_for_the_gas_of_a_slot_that_nobody_has_raised() {
    let shared: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../fixtures/dispute-end-awaits-reveal-v1.json"
    ))
    .unwrap();
    let floor = U256::from(shared["revealGasFloor"].as_u64().unwrap());
    let data = xln_rscore_entity_kernel::j_batch::register_hash_ladder_reveal_calldata(
        &HashLadderRegistration {
            full_hash: [1; 32],
            partial_root: [2; 32],
            witness: HashLadderWitness {
                fill_ratio: 0xfffe,
                full_secret: [0; 32],
                reveals: [[3; 32]; 4],
            },
        },
    );
    let limit = |estimate: u32, cap: Option<U256>| {
        super::calldata::call_gas_limit(&data, estimate.into(), 10_000, cap).unwrap()
    };
    assert_eq!(limit(47_261, None), floor);
    assert_eq!(limit(90_000, None), 90_000.into());
    assert_eq!(limit(47_261, Some(60_000.into())), 60_000.into());
}

/// TS: "rejects multiple transformer finalizations that cannot fit the tx gas cap".
/// Counterexample: looking at the first finalization only gave a batch whose
/// second finalization runs a transformer no floor at all.
#[test]
fn every_transformer_finalization_counts_toward_the_batch_limit() {
    use super::calldata::process_batch_gas_floor;
    let plain = finalization();
    let mut clauses = finalization();
    clauses
        .final_proofbody
        .transformers
        .push(TransformerClause {
            transformer_address: address(9),
            encoded_batch: vec![1],
            allowances: vec![],
        });
    let batch_of = |rows: &[&FinalDisputeProof]| JBatch {
        dispute_finalizations: rows.iter().map(|row| (*row).clone()).collect(),
        ..Default::default()
    };
    let padded = U256::from(320_400_u64);
    let too_many = || {
        Err(JSubmitError::Transaction(
            "transformer-finalization-batch-limit",
        ))
    };
    // The transformer finalization is second: it still earns the floor.
    assert_eq!(
        process_batch_gas_floor(&batch_of(&[&plain, &clauses]), padded),
        Ok(5_000_000.into())
    );
    assert_eq!(
        process_batch_gas_floor(&batch_of(&[&clauses, &plain]), padded),
        Ok(5_000_000.into())
    );
    assert_eq!(
        process_batch_gas_floor(&batch_of(&[&plain, &plain]), padded),
        Ok(padded)
    );
    assert_eq!(
        process_batch_gas_floor(&batch_of(&[&clauses, &clauses]), padded),
        too_many()
    );
    // Encoding itself also enforces the one-finalization section limit.
    assert_eq!(
        encode_j_batch(&batch_of(&[&clauses, &clauses])),
        Err(xln_rscore_entity_kernel::JBatchError::Batch(
            "section-limit"
        ))
    );
}

#[test]
fn a_submitter_refuses_headroom_that_would_cut_the_estimate() {
    struct Silent;
    impl crate::j_watcher::JsonRpc for Silent {
        fn call(
            &self,
            method: &str,
            _: serde_json::Value,
        ) -> Result<serde_json::Value, crate::j_watcher::JWatcherError> {
            panic!("unexpected RPC {method}")
        }
    }
    let config = |gas_headroom_bps| JSubmitConfig {
        chain_id: 1,
        depository_address: address(2),
        operator_private_key: word(3),
        max_fee_per_gas: 1.into(),
        gas_headroom_bps,
    };
    assert!(JSubmitter::new(&Silent, config(10_000)).is_ok());
    assert!(matches!(
        JSubmitter::new(&Silent, config(9_999)),
        Err(JSubmitError::Transaction("config"))
    ));
}

#[test]
fn the_node_checks_the_call_with_the_gas_limit_the_transaction_asks_for() {
    struct Node(std::cell::RefCell<serde_json::Value>);
    impl crate::j_watcher::JsonRpc for Node {
        fn call(
            &self,
            method: &str,
            params: serde_json::Value,
        ) -> Result<serde_json::Value, crate::j_watcher::JWatcherError> {
            if method == "eth_estimateGas" {
                return Ok(serde_json::json!("0x186a0"));
            }
            if method == "eth_getBlockByNumber" {
                return Ok(serde_json::json!({ "gasLimit": "0x3938700" }));
            }
            *self.0.borrow_mut() = params[0]["gas"].clone();
            Ok(serde_json::json!("0x"))
        }
    }
    let node = Node(Default::default());
    let config = JSubmitConfig {
        chain_id: 1,
        depository_address: address(2),
        operator_private_key: word(3),
        max_fee_per_gas: 1.into(),
        gas_headroom_bps: 12_000,
    };
    let submitter = JSubmitter::new(&node, config).unwrap();
    let limit = submitter.gas_limit_to(&address(4), &address(2), &[1]);
    assert_eq!(limit, Ok(120_000.into()));
    assert_eq!(*node.0.borrow(), "0x1d4c0");
}
