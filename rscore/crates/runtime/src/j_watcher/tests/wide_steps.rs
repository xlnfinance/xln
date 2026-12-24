//! Quiet blocks cost nothing: one poll reads the whole gap, in pages as wide as the node allows.
use std::collections::BTreeSet;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use serde_json::{Value, json};

use super::super::log_pages::MAX_LOG_PAGES;
use super::super::types::*;
use super::super::watcher::{poll_j_range, recover_dispute_references, select_index};
use super::super::{HttpJsonRpc, poll_finalized_j_events, receipt};
use super::{EVENT_DATA, FakeRpcServer, config, hex_repeat, merge};

const EMPTY_ROOT: &str = "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421";

/// A chain of any length that makes its blocks on demand and answers no range of logs wider than its limit.
struct WideChain {
    head: u64,
    events: BTreeSet<u64>,
    limit: u64,
    page_blocks: AtomicU64,
    calls: AtomicUsize,
    refused: AtomicUsize,
    pages: Mutex<Vec<(u64, u64)>>,
    receipt_sets: AtomicUsize,
    listed: AtomicUsize,
    every_block: bool,
    tron: bool,
}

fn hash(height: u64) -> String {
    format!("0x{:064x}", u128::from(height) + 1)
}

fn transaction(height: u64) -> String {
    format!("0x{:064x}", (1_u128 << 100) + u128::from(height))
}

fn mined(height: u64) -> Value {
    let place = json!({"blockNumber":format!("0x{height:x}"), "blockHash":hash(height),
        "transactionHash":transaction(height), "transactionIndex":"0x0"});
    let topic = format!("0x{}", hex::encode(ACCOUNT_SETTLED_TOPIC));
    let mut log = place.clone();
    merge(
        &mut log,
        json!({"address":hex_repeat(0x11, 20), "topics":[topic], "data":EVENT_DATA, "logIndex":"0x0"}),
    );
    let mut receipt = place;
    merge(
        &mut receipt,
        json!({"type":"0x2", "status":"0x1", "cumulativeGasUsed":"0x5208",
            "logsBloom":hex_repeat(0, 256), "logs":[log]}),
    );
    receipt
}

impl WideChain {
    fn new(blocks: u64, events: impl IntoIterator<Item = u64>, limit: u64) -> Self {
        Self {
            head: start().scanned_through + blocks,
            events: events.into_iter().collect(),
            limit,
            page_blocks: AtomicU64::new(MAX_SAFE_INTEGER),
            calls: AtomicUsize::new(0),
            refused: AtomicUsize::new(0),
            pages: Mutex::default(),
            receipt_sets: AtomicUsize::new(0),
            listed: AtomicUsize::new(0),
            every_block: false,
            tron: false,
        }
    }

    fn block(&self, height: u64) -> Value {
        let (transactions, root) = if self.events.contains(&height) {
            let receipt = serde_json::from_value(mined(height)).expect("receipt");
            let encoded = receipt::encode_receipt(&receipt).expect("receipt wire");
            let root = triehash::ordered_trie_root::<keccak_hasher::KeccakHasher, _>([encoded]);
            (
                vec![transaction(height)],
                format!("0x{}", hex::encode(root)),
            )
        } else {
            (vec![], EMPTY_ROOT.to_string())
        };
        // TRON publishes no receipt root.
        let root = if self.tron { hex_repeat(0, 32) } else { root };
        json!({"number":format!("0x{height:x}"), "hash":hash(height), "parentHash":hash(height - 1),
            "receiptsRoot":root, "transactions":transactions})
    }

    /// Polls until the head is covered and returns the heights with events of each poll.
    fn catch_up(&self) -> Vec<Vec<u64>> {
        let mut cursor = start();
        let mut steps = Vec::new();
        // As in the live watcher.
        let step = if self.every_block {
            256
        } else {
            MAX_SAFE_INTEGER
        };
        while cursor.scanned_through < self.head {
            let mut config = JWatcherConfig {
                max_blocks_per_poll: step,
                ..config()
            };
            let poll = poll_j_range(self, &mut config, &cursor).expect("poll");
            assert!(poll.cursor.scanned_through > cursor.scanned_through);
            steps.push(poll.batches.iter().map(|batch| batch.j_height).collect());
            cursor = poll.cursor;
        }
        steps
    }
}

impl JsonRpc for WideChain {
    fn log_page_blocks(&self) -> Option<&AtomicU64> {
        Some(&self.page_blocks)
    }
    fn reads_every_block(&self) -> bool {
        self.every_block
    }
    fn tron_rpc_attested(&self) -> bool {
        self.tron
    }
    fn call(&self, method: &str, params: Value) -> Result<Value, JWatcherError> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        let height = |value: &Value| receipt::safe_u64(value, "height");
        match method {
            "eth_chainId" => Ok(json!("0x7a69")),
            "eth_blockNumber" => Ok(json!(format!("0x{:x}", self.head))),
            "eth_call" => Ok(json!(format!("0x{:064x}", 0))),
            "eth_getBlockByNumber" => Ok(self.block(height(&params[0])?)),
            "eth_getTransactionReceipt" => {
                let hash = params[0].as_str().expect("transaction hash");
                let low = u64::from_str_radix(&hash[hash.len() - 16..], 16).expect("height");
                Ok(mined(low))
            }
            "eth_getBlockReceipts" => {
                self.receipt_sets.fetch_add(1, Ordering::Relaxed);
                let height = height(&params[0])?;
                let receipts = self.events.range(height..=height);
                Ok(receipts.map(|at| mined(*at)).collect())
            }
            "eth_getLogs" => {
                let filter = &params[0];
                let (from, to) = (height(&filter["fromBlock"])?, height(&filter["toBlock"])?);
                if to - from >= self.limit {
                    self.refused.fetch_add(1, Ordering::Relaxed);
                    let reason = format!("limited to a {} range", self.limit);
                    return Err(JWatcherError::RpcRefused(reason));
                }
                self.pages.lock().unwrap().push((from, to));
                let logs = self.events.range(from..=to);
                self.listed
                    .fetch_add(logs.clone().count(), Ordering::Relaxed);
                Ok(logs.map(|at| mined(*at)["logs"][0].clone()).collect())
            }
            _ => panic!("unexpected {method}"),
        }
    }
}

fn wide() -> JWatcherConfig {
    JWatcherConfig {
        max_blocks_per_poll: MAX_SAFE_INTEGER,
        ..config()
    }
}

fn start() -> FinalizedWatcherCursor {
    let mut block_hash = [0; 32];
    block_hash[31] = 43;
    FinalizedWatcherCursor {
        dispute_references: Default::default(),
        scanned_through: 42,
        block_hash: Some(block_hash),
    }
}

#[test]
fn a_million_quiet_blocks_are_one_poll() {
    let events = [1_000, 2_000, 500_000, 999_000, 1_000_000];
    let chain = WideChain::new(1_000_000, events, u64::MAX);
    assert_eq!(chain.catch_up(), [events.to_vec()]);
    assert_eq!(*chain.pages.lock().unwrap(), [(43, 1_000_042)]);
    // Chain, head, token registry, tip and logs, then 6 headers, 5 receipts and 7 headers again.
    assert_eq!(chain.calls.load(Ordering::Relaxed), 23);
}

#[test]
fn a_tron_gap_costs_its_pages_and_its_blocks_with_events() {
    let events = [150, 80_000, 80_001, 150_000, 200_042];
    // The public nodes answer up to 5000 blocks.
    let mut chain = WideChain::new(200_000, events, 5_000);
    chain.tron = true;
    assert_eq!(chain.catch_up().concat(), events);
    assert_eq!(chain.receipt_sets.load(Ordering::Relaxed), 5);
    assert!(chain.calls.load(Ordering::Relaxed) < 120);
    let mut pages = chain.pages.lock().unwrap().clone();
    pages.sort_unstable();
    assert_eq!((pages[0].0, pages[pages.len() - 1].1), (43, 200_042));
    assert!(pages.windows(2).all(|pair| pair[0].1 + 1 == pair[1].0));
}

#[test]
fn tron_receipts_that_are_short_or_of_another_branch_are_read_again() {
    struct Receipts(WideChain, fn(&mut Value));
    impl JsonRpc for Receipts {
        fn tron_rpc_attested(&self) -> bool {
            true
        }
        fn call(&self, method: &str, params: Value) -> Result<Value, JWatcherError> {
            let mut answer = self.0.call(method, params)?;
            if method == "eth_getBlockReceipts" {
                self.1(&mut answer);
            }
            Ok(answer)
        }
    }
    let spoil: [fn(&mut Value); 3] = [
        |answer| *answer = json!([]),
        |answer| answer[0]["blockHash"] = json!(hash(7)),
        |answer| answer[0]["logs"] = json!([]),
    ];
    for spoil in spoil {
        let mut chain = Receipts(WideChain::new(1_000, [500], u64::MAX), spoil);
        chain.0.tron = true;
        let error = poll_finalized_j_events(&chain, &wide(), &start()).expect_err("poll");
        assert!(error.is_transient(), "{error}");
    }
}

#[test]
fn a_watcher_that_reads_every_block_finds_the_same_events() {
    let events = [43, 300, 301, 1_000];
    for tron in [false, true] {
        let mut chain = WideChain::new(1_000, events, u64::MAX);
        (chain.every_block, chain.tron) = (true, tron);
        let steps = chain.catch_up();
        assert_eq!(steps.len(), 4);
        assert_eq!(steps.concat(), events);
        // Each header is read before and after the receipts. EVM asks for no list, TRON checks each block against one.
        assert!(chain.calls.load(Ordering::Relaxed) > 2_000);
        let lists = chain.pages.lock().unwrap().len();
        assert_eq!(lists, if tron { 1_000 } else { 0 });
    }
}

#[test]
fn a_narrow_limit_is_found_once_and_no_block_is_left_out() {
    let events = [43, 5_000, 10_042];
    let chain = WideChain::new(10_000, events, 50);
    let steps = chain.catch_up();
    assert_eq!(steps.concat(), events);
    // 10,000 halved eight times is 39, the first width below the limit.
    assert_eq!(chain.page_blocks.load(Ordering::Relaxed), 39);
    assert_eq!(steps.len(), 10_000_usize.div_ceil(39 * MAX_LOG_PAGES));
    // Besides these, only the last page of a step tries a wider one.
    assert!(chain.refused.load(Ordering::Relaxed) <= 8 + steps.len());
    let mut pages = chain.pages.lock().unwrap().clone();
    pages.sort_unstable();
    assert_eq!((pages[0].0, pages[pages.len() - 1].1), (43, 10_042));
    assert!(pages.windows(2).all(|pair| pair[0].1 + 1 == pair[1].0));
}

#[test]
fn a_crowded_gap_is_cut_into_bounded_polls_and_loses_none() {
    let events = (0..2_000).map(|event| 100 + event * 7).collect::<Vec<_>>();
    let chain = WideChain::new(20_000, events.clone(), u64::MAX);
    let steps = chain.catch_up();
    assert_eq!(steps.len(), 8);
    assert!(steps.iter().all(|step| step.len() <= 256));
    assert_eq!(steps.concat(), events);
}

#[test]
fn a_poll_stops_asking_for_logs_once_it_holds_what_it_can_deliver() {
    // Every block has events and a page has 100 blocks: 63 pages would hold 6,300 of them.
    let events = (43..8_043).collect::<Vec<_>>();
    let chain = WideChain::new(1_000_000, events.clone(), 100);
    chain.page_blocks.store(100, Ordering::Relaxed);
    let poll = poll_finalized_j_events(&chain, &wide(), &start()).expect("poll");
    let heights = poll.batches.iter().map(|batch| batch.j_height);
    assert_eq!(heights.collect::<Vec<_>>(), events[..256]);
    assert_eq!(poll.cursor.scanned_through, events[255]);
    // Three pages fill the poll, and at most seven more were already on their way.
    assert!(chain.pages.lock().unwrap().len() <= 10);
    assert_eq!(chain.page_blocks.load(Ordering::Relaxed), 100);
}

#[test]
fn a_node_that_refuses_one_block_fails_the_poll_and_leaves_no_width() {
    let chain = WideChain::new(1_000, [], 0);
    let mut config = wide();
    assert!(matches!(
        poll_j_range(&chain, &mut config, &start()),
        Err(JWatcherError::RpcRefused(_))
    ));
    assert_eq!(chain.refused.load(Ordering::Relaxed), 10);
    assert_eq!(chain.page_blocks.load(Ordering::Relaxed), MAX_SAFE_INTEGER);
    // The next failure halves what this one asked for.
    assert_eq!(config.max_blocks_per_poll, 1_000);
}

#[test]
fn an_index_that_disagrees_with_the_receipts_fails_the_poll() {
    struct OtherLogs(WideChain);
    impl JsonRpc for OtherLogs {
        fn call(&self, method: &str, params: Value) -> Result<Value, JWatcherError> {
            let mut answer = self.0.call(method, params)?;
            if method == "eth_getLogs" {
                answer[0]["logIndex"] = json!("0x1");
            }
            Ok(answer)
        }
    }
    let chain = OtherLogs(WideChain::new(1_000, [500], u64::MAX));
    let poll = poll_finalized_j_events(&chain, &wide(), &start());
    assert!(matches!(poll, Err(JWatcherError::Rpc(reason)) if reason == "LOG_INDEX_MISMATCH"));
}

#[test]
fn indexes_that_reach_differently_far_agree_as_far_as_enough_of_them_reach() {
    let vote = |through: u64, heights: &[u64]| {
        let logs = heights.iter().map(|height| {
            let log = serde_json::from_value(mined(*height)["logs"][0].clone()).expect("log");
            (*height, vec![log])
        });
        (through, logs.collect())
    };
    let far = || vote(1_000, &[7, 900]);
    // Two that reach far are not held back by a narrow one, whether it agrees or omits a log.
    for narrow in [vote(50, &[7]), vote(50, &[])] {
        assert_eq!(select_index(vec![far(), far(), narrow], 2).unwrap(), far());
    }
    // One that reaches far has its second vote only as far as the narrow one reaches.
    let narrow = || vote(50, &[7]);
    assert_eq!(select_index(vec![far(), narrow()], 2).unwrap(), narrow());
    assert_eq!(select_index(vec![far(), narrow()], 1).unwrap(), far());
    // A contradiction over shared blocks is a split and never a win for the wider index.
    for min in [1, 2] {
        assert!(select_index(vec![far(), vote(50, &[])], min).is_err());
    }
}

#[test]
fn a_refusal_under_http_400_is_an_answer_and_a_throttle_is_an_outage() {
    let server = FakeRpcServer::idle();
    let client = HttpJsonRpc::new(server.endpoint.as_str()).expect("client");
    let read = |status: u64| {
        // Observed at a public Arbitrum node for a range of 101 blocks.
        let error =
            json!({"code":35, "message":"ranges over 100 blocks are not supported on free plan"});
        server.mutate(|chain| {
            let answer = json!({"httpStatus":status, "error":error});
            chain.rpc_overrides.insert("eth_getLogs".into(), answer);
        });
        client.call("eth_getLogs", json!([{}]))
    };
    for status in [200, 400] {
        assert!(matches!(read(status), Err(JWatcherError::RpcRefused(_))));
    }
    for status in [429, 503] {
        assert!(matches!(read(status), Err(JWatcherError::Rpc(_))));
    }
}

#[test]
fn a_page_of_logs_that_is_too_large_is_a_refusal_and_a_single_block_is_read_whole() {
    let server = FakeRpcServer::idle();
    let client = HttpJsonRpc::new(server.endpoint.as_str()).expect("client");
    server.mutate(|chain| {
        let answer = json!("0".repeat(5 * 1024 * 1024));
        chain.rpc_overrides.insert("eth_getLogs".into(), answer);
    });
    let read = |to: &str| client.call("eth_getLogs", json!([{"fromBlock":"0x1", "toBlock":to}]));
    assert!(matches!(read("0x2"), Err(JWatcherError::RpcRefused(_))));
    assert!(read("0x1").is_ok());
}

#[test]
fn the_logs_listed_for_a_crowded_recovery_grow_with_the_gap_and_not_with_its_square() {
    let events = (0..3_000).map(|event| 100 + event * 7);
    let chain = WideChain::new(25_000, events, u64::MAX);
    let mut anchor = start();
    anchor.scanned_through = chain.head;
    let mut block_hash = [0; 32];
    block_hash[24..].copy_from_slice(&(chain.head + 1).to_be_bytes());
    anchor.block_hash = Some(block_hash);
    let recovered = recover_dispute_references(&chain, &wide(), &anchor, 42, Some(43));
    assert_eq!(recovered.expect("recovery"), anchor);
    // Listing the whole rest again in each step would be 19,000.
    assert!(chain.listed.load(Ordering::Relaxed) <= 9_000);
}
