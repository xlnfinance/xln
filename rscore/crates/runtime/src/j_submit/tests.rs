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
            counterparty_entity: word(0xcc),
            target_role: true,
            full_hash: word(0xdd),
            partial_root: word(0xee),
            witness: HashLadderWitness {
                fill_ratio: 123,
                full_secret: word(0xff),
                reveals: [word(1), word(2), word(3), word(4)],
            },
        });
    let encoded = encode_j_batch(&batch).expect("encode");
    assert_eq!(encoded.len(), 2_752);
    assert_eq!(
        hex::encode(Keccak256::digest(&encoded)),
        "5985a92f071964aaa5e7fbea1ff6548cf084173b69ec2cf6c496bfcb2d295033"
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

/// The rows of TS `jadapter-process-batch-gas.test.ts`.
#[test]
fn a_batch_asks_for_the_gas_limit_typescript_asks_for() {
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
    for (finalization, estimated, evm, tron) in [
        (Some(&clauses), 267_000, 5_000_000_u64, 5_000_000_u64),
        (Some(&clauses), 4_999_999, 5_000_000, 5_000_000),
        (Some(&clauses), 8_600_000, 8_600_000, 8_600_000),
        (Some(&clauses), 20_000_000, 1 << 24, 20_000_000),
        (Some(&plain), 267_000, 267_000, 267_000),
        (Some(&plain), 5_000_001, 5_000_001, 5_000_001),
        (Some(&plain), 20_000_000, 1 << 24, 20_000_000),
        (None, 20_000_000, 20_000_000, 20_000_000),
    ] {
        let batch = JBatch {
            dispute_finalizations: finalization.into_iter().cloned().collect(),
            ..Default::default()
        };
        let calldata =
            process_batch_calldata(&word(1), &encode_j_batch(&batch).unwrap(), &[2], 3.into());
        for (on_tron, expected) in [(false, evm), (true, tron)] {
            let limit =
                super::calldata::call_gas_limit(&calldata, U256::from(estimated), 10_000, on_tron);
            assert_eq!(limit, Ok(expected.into()), "{estimated}, tron={on_tron}");
        }
    }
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
