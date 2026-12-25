use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use sha3::{Digest, Keccak256};
use xln_rscore_abi::{AbiValue, BodyTuple, encode_value};
use xln_rscore_engine::{AccountTx, EntityId, JurisdictionEvent};

use super::types::ACCOUNT_SETTLED_TOPIC;
use super::*;

mod deployment_import;
mod dispute;
mod dispute_recovery;
mod hash_ladder;
mod reveal_chain;
mod token_registrations;
mod wallet;
mod wide_steps;

// Current Depository ABI: ondelta is Int512(high, low). Receipt root below
// is independently encoded by the TS canonical receipt codec, not Rust.
const EVENT_DATA: &str = concat!(
    "0x0000000000000000000000000000000000000000000000000000000000000020",
    "0000000000000000000000000000000000000000000000000000000000000001",
    "0000000000000000000000000000000000000000000000000000000000000020",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "0000000000000000000000000000000000000000000000000000000000000080",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000001",
    "0000000000000000000000000000000000000000000000000000000000000001",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "000000000000000000000000000000000000000000000000000001d1a93addc0",
    "00000000000000000000000000000000000000000000000000000000000f4240",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000000",
);
const TS_RECEIPT_ROOT: &str = "0x54d4b8f966cf56e854e9d65b828f5ab55a1f401ac461d2090583b9599d74c695";

fn token_count_abi(count: ethabi::ethereum_types::U256) -> Value {
    Value::String(format!(
        "0x{}",
        hex::encode(ethabi::encode(&[ethabi::Token::Uint(count)]))
    ))
}

fn token_entry_abi(address: [u8; 20], token_type: u64) -> Vec<u8> {
    use ethabi::ethereum_types::{H160, U256};
    // Depository._tokens returns (address,uint256,uint8). An external id may
    // use all 256 bits; only the address and uint8 words require zero padding.
    ethabi::encode(&[
        ethabi::Token::Address(H160::from(address)),
        ethabi::Token::Uint(U256::MAX),
        ethabi::Token::Uint(U256::from(token_type)),
    ])
}

fn token_entry_value(bytes: &[u8]) -> Value {
    Value::String(format!("0x{}", hex::encode(bytes)))
}

#[test]
fn token_registry_count_accepts_exact_abi_word_through_js_safe_boundary() {
    use super::token_registry::decode_token_count;
    for count in [1_u64, 9_007_199_254_740_991] {
        assert_eq!(
            decode_token_count(&token_count_abi(count.into())).expect("canonical token count"),
            count
        );
    }
}

#[test]
fn token_registry_count_rejects_unsafe_and_noncanonical_abi_words() {
    use super::token_registry::decode_token_count;
    use ethabi::ethereum_types::U256;
    for value in [
        token_count_abi(U256::from(9_007_199_254_740_992_u64)),
        token_count_abi(U256::MAX),
        Value::String(hex_repeat(0, 31)),
        Value::String(hex_repeat(0, 33)),
        Value::String("0x1".into()),
        Value::String(format!("0x{}gg", "00".repeat(31))),
        Value::Null,
    ] {
        assert!(decode_token_count(&value).is_err(), "accepted {value}");
    }
}

#[test]
fn token_registry_erc20_abi_retains_address_with_full_width_external_id() {
    use super::token_registry::decode_erc20_token;
    let address = [0x7b; 20];
    let bytes = token_entry_abi(address, 0);
    assert_eq!(bytes.len(), 96);
    assert_eq!(
        decode_erc20_token(&token_entry_value(&bytes)).expect("canonical ERC20 tuple"),
        Some(address)
    );
}

#[test]
fn token_registry_nft_and_zero_address_entries_are_not_erc20_filters() {
    use super::token_registry::decode_erc20_token;
    for (address, token_type) in [([0x7b; 20], 1), ([0x7b; 20], 2), ([0; 20], 0)] {
        assert_eq!(
            decode_erc20_token(&token_entry_value(&token_entry_abi(address, token_type)))
                .expect("canonical non-ERC20 entry"),
            None
        );
    }
}

#[test]
fn token_registry_entry_rejects_dirty_address_padding_and_wide_token_type() {
    use super::token_registry::decode_erc20_token;
    let mut dirty_address = token_entry_abi([0x7b; 20], 0);
    dirty_address[0] = 1;
    for bytes in [dirty_address, token_entry_abi([0x7b; 20], 256)] {
        assert!(
            decode_erc20_token(&token_entry_value(&bytes)).is_err(),
            "noncanonical address/uint8 word was accepted"
        );
    }
}

#[test]
fn token_registry_entry_rejects_truncated_trailing_and_malformed_abi() {
    use super::token_registry::decode_erc20_token;
    let bytes = token_entry_abi([0x7b; 20], 0);
    let mut trailing = bytes.clone();
    trailing.push(0);
    for value in [
        token_entry_value(&bytes[..95]),
        token_entry_value(&trailing),
        Value::String(format!("0x{}gg", "00".repeat(95))),
        Value::String("0x".into()),
        Value::Null,
    ] {
        assert!(decode_erc20_token(&value).is_err(), "accepted {value}");
    }
}

#[derive(Deserialize)]
struct WireVector {
    name: String,
    bytes: String,
}

pub(crate) struct FakeRpcServer {
    pub(crate) endpoint: String,
    state: Arc<Mutex<FakeChain>>,
    is_silent: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

#[derive(Clone)]
struct FakeChain {
    depository: String,
    chain_id: u64,
    head: u64,
    blocks: BTreeMap<u64, Value>,
    receipts: BTreeMap<String, Value>,
    token_registry: Vec<Value>,
    rpc_overrides: BTreeMap<String, Value>,
    reveals: reveal_chain::RevealChain,
}

impl FakeRpcServer {
    pub(crate) fn idle() -> Self {
        Self::start(FakeChain {
            depository: hex_repeat(0x88, 20),
            chain_id: 31337,
            head: 0,
            blocks: BTreeMap::from([(
                0,
                json!({
                    "number":"0x0", "hash":hex_repeat(1, 32),
                    "parentHash":hex_repeat(0, 32), "transactions":[],
                }),
            )]),
            receipts: BTreeMap::new(),
            token_registry: vec![token_count_abi(0.into())],
            rpc_overrides: BTreeMap::new(),
            reveals: Default::default(),
        })
    }

    pub(crate) fn submission_market() -> Self {
        let server = Self::idle();
        server.mutate(|chain| {
            chain.rpc_overrides = BTreeMap::from([
                (
                    "eth_getBlockByNumber".into(),
                    json!({"baseFeePerGas":"0x2f"}),
                ),
                ("eth_maxPriorityFeePerGas".into(), json!("0xb")),
            ])
        });
        server
    }

    pub(crate) fn register_erc721(&self, address: [u8; 20]) {
        self.mutate(|chain| {
            chain
                .token_registry
                .push(token_entry_value(&token_entry_abi(address, 1)));
        });
    }

    pub(crate) fn reject_underpriced(&self) {
        self.mutate(|chain| {
            chain.rpc_overrides.insert(
                "eth_sendRawTransaction".into(),
                json!({"error":{"code":-32000,"message":"replacement transaction underpriced"}}),
            );
        });
    }

    /// A silent chain takes connections and does not answer until it speaks again.
    pub(crate) fn silence(&self, is_silent: bool) {
        self.is_silent.store(is_silent, Ordering::Release);
    }

    /// A refusing chain answers each request with an error, like one that is over its quota.
    pub(crate) fn refuse(&self, is_refusing: bool) {
        self.mutate(|chain| {
            chain.rpc_overrides.clear();
            if is_refusing {
                let error =
                    json!({"error":{"code":-32005, "message":"daily request count exceeded"}});
                chain.rpc_overrides.insert("eth_chainId".into(), error);
            }
        });
    }

    /// Another branch from the first block on, with this many blocks.
    pub(crate) fn fork(&self, blocks: u8) {
        self.mutate(|chain| {
            chain.blocks.retain(|height, _| *height == 0);
            chain.head = 0;
            for block in 1..=blocks {
                mine(chain, [0xf0 | block; 32], &[]);
            }
        });
    }

    fn start(chain: FakeChain) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind fake rpc");
        listener
            .set_nonblocking(true)
            .expect("nonblocking fake rpc");
        let address = listener.local_addr().expect("fake rpc address");
        let state = Arc::new(Mutex::new(chain));
        let is_silent = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let worker_state = Arc::clone(&state);
        let worker_silence = Arc::clone(&is_silent);
        let worker_stop = Arc::clone(&stop);
        let worker =
            thread::spawn(move || serve(listener, worker_state, worker_silence, worker_stop));
        Self {
            endpoint: format!("http://{address}"),
            state,
            is_silent,
            stop,
            thread: Some(worker),
        }
    }

    fn mutate<T>(&self, update: impl FnOnce(&mut FakeChain) -> T) -> T {
        update(&mut self.state.lock().expect("fake chain lock"))
    }
}

impl Drop for FakeRpcServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = TcpStream::connect(self.endpoint.trim_start_matches("http://"));
        if let Some(worker) = self.thread.take() {
            worker.join().expect("fake rpc join");
        }
    }
}

fn serve(
    listener: TcpListener,
    state: Arc<Mutex<FakeChain>>,
    is_silent: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
) {
    while !stop.load(Ordering::Acquire) {
        if is_silent.load(Ordering::Acquire) {
            thread::sleep(Duration::from_millis(1));
            continue;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                let _ = handle_connection(stream, &state);
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(1));
            }
            Err(error) => panic!("fake rpc accept: {error}"),
        }
    }
}

fn handle_connection(mut stream: TcpStream, state: &Arc<Mutex<FakeChain>>) -> std::io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    let Some(request) = read_http_body(&mut stream)? else {
        return Ok(());
    };
    let payload: Value = serde_json::from_slice(&request).expect("fake rpc request json");
    let mut chain = state.lock().expect("fake chain lock");
    let is_native = payload.get("method").is_none();
    let result = match is_native {
        true => reveal_chain::solidity_answer(&mut chain, &payload),
        false => rpc_result(&mut chain, &payload),
    };
    drop(chain);
    let status = result
        .get("httpStatus")
        .and_then(Value::as_u64)
        .unwrap_or(200);
    let response = if is_native {
        result
    } else if let Some(error) = result.get("error") {
        json!({"jsonrpc":"2.0","id":1,"error":error})
    } else {
        json!({"jsonrpc":"2.0","id":1,"result":result})
    }
    .to_string();
    write!(
        stream,
        "HTTP/1.1 {status} Answer\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        response.len(),
        response,
    )?;
    Ok(())
}

fn read_http_body(stream: &mut TcpStream) -> std::io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    let mut chunk = [0_u8; 4096];
    let header_end = loop {
        let count = stream.read(&mut chunk)?;
        if count == 0 {
            return Ok(None);
        }
        bytes.extend_from_slice(&chunk[..count]);
        if let Some(index) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            break index + 4;
        }
    };
    let headers = String::from_utf8(bytes[..header_end].to_vec()).expect("fake headers");
    let length = headers
        .lines()
        .find_map(|line| {
            line.to_ascii_lowercase()
                .strip_prefix("content-length:")
                .map(str::trim)
                .map(str::to_string)
        })
        .expect("content length")
        .parse::<usize>()
        .expect("content length number");
    if headers
        .to_ascii_lowercase()
        .contains("expect: 100-continue")
        && bytes.len() - header_end < length
    {
        stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
    }
    while bytes.len() - header_end < length {
        let count = stream.read(&mut chunk)?;
        if count == 0 {
            return Ok(None);
        }
        bytes.extend_from_slice(&chunk[..count]);
    }
    Ok(Some(bytes[header_end..header_end + length].to_vec()))
}

/// The next block holds one transaction with these Depository logs.
fn mine(chain: &mut FakeChain, transaction: [u8; 32], logs: &[(Vec<String>, Vec<u8>)]) {
    let parent = chain.blocks[&chain.head]["hash"].clone();
    chain.head += 1;
    let place = [&chain.head.to_be_bytes()[..], &transaction].concat();
    let hash = token_entry_value(&Keccak256::digest(place));
    let number = json!(format!("0x{:x}", chain.head));
    let transaction = token_entry_value(&transaction);
    let place = json!({"blockNumber":number, "blockHash":hash,
        "transactionHash":transaction, "transactionIndex":"0x0"});
    let logs = logs.iter().enumerate().map(|(index, (topics, data))| {
        let mut log = place.clone();
        let fields = json!({"address":chain.depository, "topics":topics,
            "logIndex":format!("0x{index:x}"), "data":token_entry_value(data)});
        merge(&mut log, fields);
        log
    });
    let mut receipt = place.clone();
    merge(
        &mut receipt,
        json!({"type":"0x2", "status":"0x1", "cumulativeGasUsed":"0x1",
            "logsBloom":hex_repeat(0, 256), "logs":logs.collect::<Vec<_>>()}),
    );
    let encoded = serde_json::from_value(receipt.clone()).expect("mined receipt");
    let encoded = receipt::encode_receipt(&encoded).expect("receipt wire");
    let root = triehash::ordered_trie_root::<keccak_hasher::KeccakHasher, _>([encoded]);
    let block = json!({"number":number, "hash":hash, "parentHash":parent,
        "receiptsRoot":token_entry_value(root.as_ref()), "transactions":[transaction]});
    chain.blocks.insert(chain.head, block);
    let transaction = transaction.as_str().expect("transaction hash").to_string();
    chain.receipts.insert(transaction, receipt);
}

fn indexed_logs<'a>(receipts: impl Iterator<Item = &'a Value>, filter: &Value) -> Value {
    let height = |value| receipt::safe_u64(value, "height").expect("fixture height");
    let span = height(&filter["fromBlock"])..=height(&filter["toBlock"]);
    let addresses = filter["address"].as_array().expect("watch addresses");
    let logs = receipts.flat_map(|receipt| receipt["logs"].as_array().expect("receipt logs"));
    json!(
        logs.filter(|log| span.contains(&height(&log["blockNumber"]))
            && addresses.contains(&log["address"])
            && filter["topics"]
                .as_array()
                .is_none_or(|topics| topics.iter().enumerate().all(|(i, topic)| {
                    topic.is_null()
                        || topic
                            .as_array()
                            .is_some_and(|choices| choices.contains(&log["topics"][i]))
                })))
        .collect::<Vec<_>>()
    )
}

fn rpc_result(chain: &mut FakeChain, request: &Value) -> Value {
    let method = request["method"].as_str().expect("rpc method");
    if let Some(result) = chain.rpc_overrides.get(method) {
        return result.clone();
    }
    if method == "eth_getLogs" && request["params"][0]["address"].is_array() {
        return indexed_logs(chain.receipts.values(), &request["params"][0]);
    }
    if let Some(result) = reveal_chain::answer(chain, method, &request["params"]) {
        return result;
    }
    match method {
        "eth_sendRawTransaction" => {
            let raw = hex::decode(
                request["params"][0]
                    .as_str()
                    .unwrap()
                    .trim_start_matches("0x"),
            )
            .unwrap();
            json!(format!("0x{}", hex::encode(Keccak256::digest(raw))))
        }
        "eth_chainId" => Value::String(format!("0x{:x}", chain.chain_id)),
        "eth_blockNumber" => Value::String(format!("0x{:x}", chain.head)),
        "eth_call" => {
            assert_eq!(request["params"][0]["to"], chain.depository);
            assert_eq!(request["params"][1], "latest");
            let data = request["params"][0]["data"].as_str().expect("call data");
            let count_selector = hex::encode(ethabi::short_signature("getTokensLength", &[]));
            if data == format!("0x{count_selector}") {
                return token_count_abi(chain.token_registry.len().into());
            }
            let row_selector = hex::encode(ethabi::short_signature(
                "_tokens",
                &[ethabi::ParamType::Uint(256)],
            ));
            let (index, _) = chain
                .token_registry
                .iter()
                .enumerate()
                .skip(1)
                .find(|(index, _)| data == format!("0x{row_selector}{index:064x}"))
                .expect("exact _tokens(uint256) selector and existing nonzero token id");
            chain.token_registry[index].clone()
        }
        "eth_getBlockByNumber" => {
            let height = u64::from_str_radix(
                request["params"][0]
                    .as_str()
                    .expect("block parameter")
                    .trim_start_matches("0x"),
                16,
            )
            .expect("block height");
            chain.blocks.get(&height).cloned().unwrap_or(Value::Null)
        }
        "eth_getTransactionReceipt" => chain
            .receipts
            .get(request["params"][0].as_str().expect("receipt hash"))
            .cloned()
            .unwrap_or(Value::Null),
        method => panic!("unexpected rpc method {method}"),
    }
}

fn fixture_chain() -> FakeChain {
    let parent = hex_repeat(0xee, 32);
    let block = hex_repeat(0xcc, 32);
    let transaction = hex_repeat(0xdd, 32);
    let depository = hex_repeat(0x11, 20);
    let base = json!({
        "blockNumber":"0x2b", "blockHash":block,
        "transactionHash":transaction, "transactionIndex":"0x0",
    });
    let mut first_log = base.clone();
    merge(
        &mut first_log,
        json!({
            "address":hex_repeat(0x22,20), "topics":[hex_repeat(0x99,32)],
            "data":"0x", "logIndex":"0x0",
        }),
    );
    let mut settled_log = base;
    merge(
        &mut settled_log,
        json!({
            "address":depository, "topics":[format!("0x{}", hex::encode(ACCOUNT_SETTLED_TOPIC))],
            "data":EVENT_DATA, "logIndex":"0x1",
        }),
    );
    let receipt = json!({
        "transactionHash":transaction, "transactionIndex":"0x0",
        "blockNumber":"0x2b", "blockHash":block, "type":"0x2", "status":"0x1",
        "cumulativeGasUsed":"0x5208", "logsBloom":hex_repeat(0,256),
        "logs":[first_log,settled_log],
    });
    FakeChain {
        reveals: Default::default(),
        rpc_overrides: BTreeMap::new(),
        depository: hex_repeat(0x11, 20),
        chain_id: 31_337,
        head: 43,
        blocks: BTreeMap::from([
            (
                42,
                json!({
                    "number":"0x2a", "hash":parent, "parentHash":hex_repeat(0xaa,32),
                    "receiptsRoot":hex_repeat(0x56,32), "transactions":[],
                }),
            ),
            (
                43,
                json!({
                    "number":"0x2b", "hash":block, "parentHash":parent,
                    "receiptsRoot":TS_RECEIPT_ROOT, "transactions":[transaction],
                }),
            ),
        ]),
        receipts: BTreeMap::from([(transaction, receipt)]),
        token_registry: vec![
            token_entry_value(&token_entry_abi([0; 20], 0)),
            token_entry_value(&token_entry_abi([0x22; 20], 0)),
        ],
    }
}

fn merge(target: &mut Value, fields: Value) {
    target
        .as_object_mut()
        .expect("target object")
        .extend(fields.as_object().expect("fields object").clone());
}

fn hex_repeat(byte: u8, length: usize) -> String {
    format!("0x{}", hex::encode(vec![byte; length]))
}

fn config() -> JWatcherConfig {
    JWatcherConfig {
        chain_id: 31337,
        depository_address: [0x11; 20],
        entity_registry_address: [0x12; 20],
        entity_id: EntityId::parse(&hex_repeat(0xaa, 32)).expect("entity"),
        erc20_tokens: BTreeMap::new(),
        external_wallets: BTreeMap::new(),
        confirmation_depth: 0,
        max_blocks_per_poll: 16,
        last_finalized_j_height: 0,
        entity_registry_deployment_block: None,
    }
}

fn cursor_42() -> FinalizedWatcherCursor {
    FinalizedWatcherCursor {
        dispute_references: Default::default(),
        scanned_through: 42,
        block_hash: Some([0xee; 32]),
    }
}

#[test]
fn authenticated_http_range_matches_typescript_receipt_and_claim_goldens() {
    let server = FakeRpcServer::start(fixture_chain());
    let client = HttpJsonRpc::new(&server.endpoint).expect("http client");
    let result = poll_finalized_j_events(&client, &config(), &cursor_42()).expect("watcher poll");
    assert_eq!(result.cursor.scanned_through, 43);
    assert_eq!(result.cursor.block_hash, Some([0xcc; 32]));
    assert_eq!(result.batches.len(), 1);
    let batch = &result.batches[0];
    assert_eq!(batch.events.len(), 1);
    let JurisdictionEvent::AccountSettled(_) = &batch.events[0] else {
        panic!("expected AccountSettled");
    };
    assert!(batch.reserve_updates.is_empty());
    assert_eq!(batch.account_claims.len(), 1);
    assert_eq!(
        hex::encode(claim_wire(&batch.account_claims[0].tx)),
        typescript_claim_wire(),
    );
}

#[test]
fn committed_cursor_deduplicates_restart_and_only_a_certified_block_is_final() {
    let server = FakeRpcServer::start(fixture_chain());
    let client = HttpJsonRpc::new(&server.endpoint).expect("http client");
    let first = poll_finalized_j_events(&client, &config(), &cursor_42()).expect("first poll");
    let restored = first.cursor.clone();
    assert_eq!(restored, first.cursor);
    let restarted = poll_finalized_j_events(&client, &config(), &restored).expect("restart poll");
    assert!(restarted.batches.is_empty());
    assert_eq!(restarted.cursor, first.cursor);
    server.mutate(|chain| {
        chain.blocks.get_mut(&43).expect("tip")["hash"] = Value::String(hex_repeat(0xff, 32));
    });
    let mut config = config();
    config.last_finalized_j_height = 42;
    assert!(matches!(
        poll_finalized_j_events(&client, &config, &first.cursor),
        Err(JWatcherError::RangeChanged(43)),
    ));
    config.last_finalized_j_height = 43;
    assert!(matches!(
        poll_finalized_j_events(&client, &config, &first.cursor),
        Err(JWatcherError::FinalizedReorg(43)),
    ));
}

#[test]
fn hostile_receipt_root_rejects_only_the_poll_and_keeps_cursor_immutable() {
    let mut chain = fixture_chain();
    chain.blocks.get_mut(&43).expect("tip")["receiptsRoot"] = Value::String(hex_repeat(0x44, 32));
    let server = FakeRpcServer::start(chain);
    let client = HttpJsonRpc::new(&server.endpoint).expect("http client");
    let cursor = cursor_42();
    assert!(matches!(
        poll_finalized_j_events(&client, &config(), &cursor),
        Err(JWatcherError::ReceiptRootMismatch),
    ));
    assert_eq!(cursor, cursor_42());
}

#[test]
fn malformed_live_registry_row_rejects_before_receipts_and_keeps_cursor_immutable() {
    let mut chain = fixture_chain();
    chain.token_registry[1] = Value::String("0x".into());
    let server = FakeRpcServer::start(chain);
    let client = HttpJsonRpc::new(&server.endpoint).expect("http client");
    let cursor = cursor_42();
    assert!(matches!(
        poll_finalized_j_events(&client, &config(), &cursor),
        Err(JWatcherError::Hex("tokenRegistryRow")),
    ));
    assert_eq!(cursor, cursor_42());
}

#[test]
fn malformed_non_ascii_rpc_hex_is_rejected_without_panicking() {
    assert!(matches!(
        super::receipt::parse_hex("0xé", None, "hostileHex"),
        Err(JWatcherError::Hex("hostileHex")),
    ));
}

#[test]
fn endpoint_on_a_different_chain_is_rejected_before_any_range_is_consumed() {
    let mut chain = fixture_chain();
    chain.chain_id = 1;
    let server = FakeRpcServer::start(chain);
    let client = HttpJsonRpc::new(&server.endpoint).expect("http client");
    let cursor = cursor_42();
    assert!(matches!(
        poll_finalized_j_events(&client, &config(), &cursor),
        Err(JWatcherError::ChainIdMismatch {
            expected: 31_337,
            actual: 1,
        }),
    ));
    assert_eq!(cursor, cursor_42());
}

fn claim_wire(tx: &AccountTx) -> Vec<u8> {
    let AccountTx::JEventClaim(claim) = tx else {
        panic!("expected j event claim");
    };
    let events_hash = xln_rscore_engine::canonical_events_hash(&claim.events).expect("events hash");
    let events = claim.events.iter().map(event_wire).collect();
    encode_value(&AbiValue::Tuple(BodyTuple::from_vec(vec![
        AbiValue::Integer(9),
        AbiValue::Integer(claim.j_height.into()),
        AbiValue::Bytes(claim.j_block_hash.to_vec()),
        AbiValue::Bytes(events_hash.to_vec()),
        AbiValue::Tuple(BodyTuple::from_vec(events)),
    ])))
    .expect("claim wire")
}

fn event_wire(event: &JurisdictionEvent) -> AbiValue {
    let JurisdictionEvent::AccountSettled(event) = event else {
        panic!("fixture claim must contain AccountSettled");
    };
    let metadata = &event.metadata;
    AbiValue::Tuple(BodyTuple::from_vec(vec![
        AbiValue::Integer(0),
        AbiValue::Tuple(BodyTuple::from_vec(vec![
            optional_integer(metadata.block_number),
            optional_hash(metadata.block_hash),
            optional_hash(metadata.transaction_hash),
            optional_integer(metadata.log_index),
            optional_integer(metadata.event_index),
        ])),
        AbiValue::Bytes(event.left_entity.as_bytes().to_vec()),
        AbiValue::Bytes(event.right_entity.as_bytes().to_vec()),
        AbiValue::Integer(event.token_id.get().into()),
        AbiValue::Text(event.left_reserve.to_string()),
        AbiValue::Text(event.right_reserve.to_string()),
        AbiValue::Text(event.collateral.to_string()),
        AbiValue::Text(event.ondelta.to_string()),
        AbiValue::Integer(event.nonce.into()),
    ]))
}

fn optional_integer(value: Option<u64>) -> AbiValue {
    value.map_or(AbiValue::Nil, |value| AbiValue::Integer(value.into()))
}

fn optional_hash(value: Option<[u8; 32]>) -> AbiValue {
    value.map_or(AbiValue::Nil, |value| AbiValue::Bytes(value.to_vec()))
}

fn typescript_claim_wire() -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../core/__tests__/rscore/tx-wire-vectors.json");
    let bytes =
        std::fs::read(&path).unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
    let vectors: Vec<WireVector> = serde_json::from_slice(&bytes)
        .unwrap_or_else(|error| panic!("decode {}: {error}", path.display()));
    vectors
        .into_iter()
        .find(|vector| vector.name == "j_event_claim/minimal")
        .map(|vector| vector.bytes)
        .expect("TypeScript j_event_claim/minimal golden")
}
