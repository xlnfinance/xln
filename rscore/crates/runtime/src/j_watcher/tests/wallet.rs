//! Token contracts are strangers: their logs are evidence only in the exact ERC-20 shape.
use super::super::abi::{ERC20_APPROVAL_TOPIC, ERC20_TRANSFER_TOPIC};
use super::super::types::WatchedExternalWallet;
use super::super::watcher::build_block_batch;
use super::dispute::{block_with, log};
use super::{config, hex_repeat, merge};
use serde_json::json;
use xln_rscore_engine::JurisdictionEvent;

const TOKEN: [u8; 20] = [0x22; 20];
const OWNER: u8 = 0x55;
const PEER: u8 = 0x66;

fn address(byte: u8) -> String {
    format!("0x{}{}", "00".repeat(12), hex::encode([byte; 20]))
}

#[test]
fn a_token_log_that_only_shares_the_topic_is_skipped() {
    let mut config = config();
    config.erc20_tokens.insert(TOKEN, 1);
    config.external_wallets = vec![WatchedExternalWallet {
        entity_id: config.entity_id.clone(),
        owner: [OWNER; 20],
        watch_after_block: 0,
        balances: [(TOKEN, (1, 0))].into(),
        allowances: [((TOKEN, [PEER; 20]), 0)].into(),
    }];
    let amount = |value: u8| {
        let mut word = vec![0; 32];
        word[31] = value;
        word
    };
    let (owner, peer) = (address(OWNER), address(PEER));
    let mut dirty = peer.clone();
    dirty.replace_range(2..4, "01");
    let hash = hex_repeat(0x99, 32);
    let topics = |topic: &str, rest: &[&String]| {
        let rest = rest.iter().map(|word| (*word).clone());
        std::iter::once(topic.to_string())
            .chain(rest)
            .collect::<Vec<_>>()
    };
    let rows = [
        // ERC-721 indexes the token id, old tokens index nothing, bridges pad addresses.
        (
            topics(ERC20_TRANSFER_TOPIC, &[&owner, &peer, &peer]),
            vec![],
        ),
        (topics(ERC20_TRANSFER_TOPIC, &[]), vec![0; 96]),
        (topics(ERC20_TRANSFER_TOPIC, &[&owner, &dirty]), amount(9)),
        (topics(ERC20_APPROVAL_TOPIC, &[&owner, &peer]), vec![0; 64]),
        (topics(ERC20_TRANSFER_TOPIC, &[&owner, &peer]), amount(7)),
        (topics(ERC20_APPROVAL_TOPIC, &[&owner, &peer]), amount(5)),
    ];
    let logs = rows
        .into_iter()
        .zip(0..)
        .map(|((topics, data), index)| {
            let mut log = log(&hash, index, topics, data);
            merge(&mut log, json!({ "address": hex_repeat(0x22, 20) }));
            log
        })
        .collect();
    let (block, receipts) = block_with(&hash, logs);
    let batch = build_block_batch(&config, &block, &receipts)
        .expect("a token cannot stop the watcher")
        .expect("wallet batch");
    let seen = batch
        .events
        .iter()
        .map(|event| match event {
            JurisdictionEvent::ExternalWalletDelta(delta) => {
                (delta.balance_delta.clone(), delta.allowance.clone())
            }
            other => panic!("unexpected {other:?}"),
        })
        .collect::<Vec<_>>();
    assert_eq!(seen, [(Some((-7).into()), None), (None, Some(5.into()))]);
}
