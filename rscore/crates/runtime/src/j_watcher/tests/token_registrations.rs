use std::sync::atomic::{AtomicUsize, Ordering};

use ethabi::ethereum_types::{H160, U256};
use ethabi::{ParamType, Token};
use serde_json::{Value, json};

use super::super::{JWatcherError, JsonRpc, poll_finalized_j_events, receipt};
use super::{
    FakeChain, config, cursor_42, fixture_chain, hex_repeat, merge, rpc_result, token_entry_value,
};

struct RegistryRpc {
    chain: FakeChain,
    reads: AtomicUsize,
}

fn encoded(tokens: &[Token]) -> Value {
    token_entry_value(&ethabi::encode(tokens))
}

impl JsonRpc for RegistryRpc {
    fn call(&self, method: &str, params: Value) -> Result<Value, JWatcherError> {
        if method == "eth_call" {
            let selector = |name| token_entry_value(&ethabi::short_signature(name, &[]));
            let data = &params[0]["data"];
            if params[0]["to"] == hex_repeat(0x22, 20) {
                for (name, value) in [
                    ("symbol", Token::String("USDC".into())),
                    ("name", Token::String("USD Coin".into())),
                    ("decimals", Token::Uint(6.into())),
                ] {
                    if data == &selector(name) {
                        return Ok(encoded(&[value]));
                    }
                }
                panic!("unexpected token call");
            }
            if data == &selector("getTokensLength") {
                self.reads.fetch_add(1, Ordering::Relaxed);
            }
        }
        Ok(rpc_result(
            &mut self.chain.clone(),
            &json!({"method":method,"params":params}),
        ))
    }
}

fn registration(id: u64, kind: u64, address: u8, external: U256) -> Value {
    let signature = ethabi::long_signature(
        "TokenRegistered",
        &[
            ParamType::Uint(256),
            ParamType::Uint(8),
            ParamType::Address,
            ParamType::Uint(256),
        ],
    );
    json!({
        "address":hex_repeat(0x11,20),
        "topics":[token_entry_value(signature.as_bytes()), encoded(&[Token::Uint(id.into())]),
            encoded(&[Token::Address(H160::from([address; 20]))])],
        "data":encoded(&[Token::Uint(kind.into()),Token::Uint(external)]),
    })
}

fn dividend() -> U256 {
    (U256::one() << 255) + 9
}

fn registry_rpc(logs: Vec<Value>) -> RegistryRpc {
    let mut chain = fixture_chain();
    chain.token_registry.truncate(1);
    for (address, external, kind) in [
        (0x12, U256::from(9), 2_u64),
        (0x12, dividend(), 2),
        (0x22, U256::zero(), 0),
        (0x44, U256::from(42), 1),
    ] {
        chain.token_registry.push(encoded(&[
            Token::Address(H160::from([address; 20])),
            Token::Uint(external),
            Token::Uint(kind.into()),
        ]));
    }
    let receipt = chain.receipts.values_mut().next().unwrap();
    let template = receipt["logs"][0].clone();
    receipt["logs"] = Value::Array(
        logs.into_iter()
            .enumerate()
            .map(|(index, fields)| {
                let mut log = template.clone();
                merge(&mut log, fields);
                log["logIndex"] = json!(index);
                log
            })
            .collect(),
    );
    let bytes = receipt::encode_receipt(&serde_json::from_value(receipt.clone()).unwrap()).unwrap();
    let root = triehash::ordered_trie_root::<keccak_hasher::KeccakHasher, _>([bytes]);
    chain.blocks.get_mut(&43).unwrap()["receiptsRoot"] = token_entry_value(root.as_ref());
    RegistryRpc {
        chain,
        reads: AtomicUsize::new(0),
    }
}

#[test]
fn one_authenticated_poll_projects_only_registered_rows_and_preserves_full_width_ids() {
    let rpc = registry_rpc(vec![
        registration(1, 2, 0x12, 9.into()),
        registration(2, 2, 0x12, dividend()),
        registration(3, 0, 0x22, U256::zero()),
    ]);
    let poll = poll_finalized_j_events(&rpc, &config(), &cursor_42()).unwrap();
    assert_eq!(
        rpc.reads.load(Ordering::Relaxed),
        2,
        "one filter and one metadata snapshot"
    );
    assert_eq!(poll.cursor.scanned_through, 43);
    assert!(poll.batches.is_empty());
    let rows = &poll.registered_tokens;
    assert_eq!(rows.len(), 3, "unobserved ERC721 must not enter the WAL");
    assert_eq!(rows[0].symbol, "CONTROL-9");
    assert_eq!(rows[1].symbol, "DIVIDEND-9");
    assert_eq!(
        rows[1].external_token_id.to_string(),
        dividend().to_string()
    );
    assert_eq!(rows[2].token_id, 3);
    assert_eq!(rows[2].decimals, 6);
    assert_eq!(rows[2].name, "USD Coin");
    let next = poll_finalized_j_events(&rpc, &config(), &poll.cursor).unwrap();
    assert!(next.registered_tokens.is_empty());
    assert_eq!(rpc.reads.load(Ordering::Relaxed), 2);
}

#[test]
fn runtime_keeps_authenticated_log_order_and_multiplicity() {
    let rpc = registry_rpc(vec![
        registration(2, 2, 0x12, dividend()),
        registration(1, 2, 0x12, 9.into()),
        registration(2, 2, 0x12, dividend()),
    ]);
    let poll = poll_finalized_j_events(&rpc, &config(), &cursor_42()).unwrap();
    let ids: Vec<_> = poll
        .registered_tokens
        .iter()
        .map(|row| row.token_id)
        .collect();
    assert_eq!(ids, [2, 1, 2]);
    assert_eq!(rpc.reads.load(Ordering::Relaxed), 2);
}

#[test]
fn entity_delivery_fence_does_not_hide_runtime_registration() {
    let rpc = registry_rpc(vec![registration(4, 1, 0x44, 42.into())]);
    let mut cfg = config();
    cfg.last_finalized_j_height = 43;
    let poll = poll_finalized_j_events(&rpc, &cfg, &cursor_42()).unwrap();
    assert!(poll.batches.is_empty());
    assert_eq!(poll.registered_tokens.len(), 1);
    assert_eq!(poll.registered_tokens[0].token_id, 4);
}

#[test]
fn foreign_or_unauthenticated_logs_cannot_trigger_catalog_reads() {
    let mut foreign = registration(1, 2, 0x12, 9.into());
    foreign["address"] = json!(hex_repeat(0x22, 20));
    let rpc = registry_rpc(vec![foreign]);
    let poll = poll_finalized_j_events(&rpc, &config(), &cursor_42()).unwrap();
    assert!(poll.registered_tokens.is_empty());
    assert_eq!(rpc.reads.load(Ordering::Relaxed), 1);

    let mut rpc = registry_rpc(vec![registration(1, 2, 0x12, 9.into())]);
    rpc.chain.blocks.get_mut(&43).unwrap()["receiptsRoot"] = json!(hex_repeat(0x55, 32));
    assert!(matches!(
        poll_finalized_j_events(&rpc, &config(), &cursor_42()),
        Err(JWatcherError::ReceiptRootMismatch)
    ));
    assert_eq!(rpc.reads.load(Ordering::Relaxed), 1);
}

#[test]
fn any_mismatched_registration_rejects_the_entire_poll() {
    for invalid in [
        registration(5, 2, 0x12, 9.into()),
        registration(1, 1, 0x12, 9.into()),
        registration(1, 2, 0x13, 9.into()),
        registration(1, 2, 0x12, dividend()),
    ] {
        let rpc = registry_rpc(vec![registration(1, 2, 0x12, 9.into()), invalid]);
        assert!(matches!(
            poll_finalized_j_events(&rpc, &config(), &cursor_42()),
            Err(JWatcherError::TokenRegistrationMismatch { .. })
        ));
    }
}

#[test]
fn malformed_authenticated_registration_fails_before_metadata_read() {
    let mut malformed = registration(1, 2, 0x12, 9.into());
    malformed["data"] = json!("0x");
    let rpc = registry_rpc(vec![malformed]);
    assert!(matches!(
        poll_finalized_j_events(&rpc, &config(), &cursor_42()),
        Err(JWatcherError::Hex("eventData"))
    ));
    assert_eq!(rpc.reads.load(Ordering::Relaxed), 1);
}
