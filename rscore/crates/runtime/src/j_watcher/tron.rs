//! Native TRON receipts are RPC-attested, never Ethereum receipt-trie proofs.
//! The committed JReplica policy selects this path; the solidified block range,
//! complete ordered receipts and the node's list of logs bind the event set.
use super::abi::hex;
use super::receipt::{fixed_hex, parse_hex, safe_u64, validate_receipt_set, validate_receipts};
use super::types::{JWatcherConfig, JWatcherError, JsonRpc, RpcBlock, RpcLog, RpcReceipt};
use serde_json::json;
use std::collections::BTreeSet;

pub(super) fn log_key(log: &RpcLog) -> Result<String, JWatcherError> {
    if log.removed == Some(true) {
        return Err(JWatcherError::RemovedLog);
    }
    let index = log
        .log_index
        .as_ref()
        .or(log.index.as_ref())
        .ok_or(JWatcherError::Quantity("logIndex"))?;
    let topics = log
        .topics
        .iter()
        .map(|value| fixed_hex::<32>(value, "topic").map(|v| hex(&v)))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(format!(
        "{}|{}|{}|{}|{}|{}|{}|{}",
        hex(&fixed_hex::<20>(&log.address, "address")?),
        topics.join(","),
        hex(&parse_hex(&log.data, None, "data")?),
        safe_u64(&log.block_number, "blockNumber")?,
        hex(&fixed_hex::<32>(&log.block_hash, "blockHash")?),
        hex(&fixed_hex::<32>(&log.transaction_hash, "transactionHash")?),
        safe_u64(&log.transaction_index, "transactionIndex")?,
        safe_u64(index, "logIndex")?
    ))
}

fn authenticate_receipts(
    block: &RpcBlock,
    receipts: &mut [RpcReceipt],
) -> Result<(), JWatcherError> {
    validate_receipt_set(block, receipts)?;
    // A real nonzero root must still verify, as in the TS native adapter.
    if fixed_hex::<32>(&block.receipts_root, "receiptsRoot")? != [0; 32] {
        validate_receipts(block, receipts)?;
    }
    Ok(())
}

fn check_logs(
    receipts: &[RpcReceipt],
    logs: &[RpcLog],
    addresses: &BTreeSet<[u8; 20]>,
) -> Result<(), JWatcherError> {
    let mut expected = Vec::new();
    for receipt in receipts.iter() {
        for log in &receipt.logs {
            if addresses.contains(&fixed_hex::<20>(&log.address, "address")?) {
                expected.push(log_key(log)?);
            }
        }
    }
    let mut actual = Vec::new();
    for log in logs {
        if !addresses.contains(&fixed_hex::<20>(&log.address, "address")?) {
            return Err(JWatcherError::RpcResponse("TRON_UNWATCHED_LOG".into()));
        }
        actual.push(log_key(log)?);
    }
    expected.sort();
    actual.sort();
    if expected != actual {
        return Err(JWatcherError::RpcResponse(
            "TRON_LOG_CROSSCHECK_MISMATCH".into(),
        ));
    }
    Ok(())
}

pub(super) fn read_receipts(
    rpc: &impl JsonRpc,
    block: &RpcBlock,
) -> Result<Vec<RpcReceipt>, JWatcherError> {
    let height = safe_u64(&block.number, "blockNumber")?;
    let mut receipts: Vec<RpcReceipt> =
        serde_json::from_value(rpc.call("eth_getBlockReceipts", json!([format!("0x{height:x}")]))?)
            .map_err(|e| JWatcherError::RpcResponse(e.to_string()))?;
    authenticate_receipts(block, &mut receipts)?;
    Ok(receipts)
}

/// A block that is read without the list of the whole range is compared with a list of its own.
pub(super) fn check_block_logs(
    rpc: &impl JsonRpc,
    config: &JWatcherConfig,
    height: u64,
    receipts: &[RpcReceipt],
) -> Result<(), JWatcherError> {
    let addresses = config
        .erc20_tokens
        .keys()
        .copied()
        .chain([config.depository_address, config.entity_registry_address])
        .collect::<BTreeSet<_>>();
    let logs: Vec<RpcLog> = serde_json::from_value(rpc.call(
        "eth_getLogs",
        json!([{
            "fromBlock":format!("0x{height:x}"),"toBlock":format!("0x{height:x}"),
            "address":addresses.iter().map(|v|hex(v)).collect::<Vec<_>>()
        }]),
    )?)
    .map_err(|e| JWatcherError::RpcResponse(e.to_string()))?;
    check_logs(receipts, &logs, &addresses)
}

/// How TRON names a block in a transaction: the last two bytes of its height and eight bytes of its hash.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct NamedBlock {
    height: [u8; 2],
    hash: [u8; 8],
}

impl NamedBlock {
    fn read(raw: &serde_json::Value) -> Option<Self> {
        let bytes = |name: &str| hex::decode(raw[name].as_str()?).ok();
        Some(Self {
            height: bytes("ref_block_bytes")?.try_into().ok()?,
            hash: bytes("ref_block_hash")?.try_into().ok()?,
        })
    }

    pub(crate) fn height(self, near: u64) -> u64 {
        let near_end = near.to_be_bytes();
        let ahead = u16::from_be_bytes(self.height)
            .wrapping_sub(u16::from_be_bytes([near_end[6], near_end[7]]));
        near.saturating_add_signed(i16::from_be_bytes(ahead.to_be_bytes()).into())
    }

    pub(crate) fn is_hash(self, block_hash: &serde_json::Value) -> bool {
        let hash = block_hash.as_str().and_then(|text| text.get(18..34));
        hash.is_some_and(|hash| hash == hex::encode(self.hash))
    }
}

/// One word that a view function returns in the solidified state, and the block of that state: the node builds the call
/// as a transaction, and the block that this transaction refers to was measured to be the one whose state it read. The addresses are "0x" text, the parameter is not.
pub(crate) fn solid_word(
    rpc: &impl super::JsonRpc,
    owner: &str,
    to: &str,
    selector: &str,
    parameter: &str,
) -> Result<(serde_json::Value, Option<NamedBlock>), JWatcherError> {
    let result = rpc.tron_solidity_call(
        "triggerconstantcontract",
        serde_json::json!({
            "owner_address":format!("41{}", &owner[2..]),
            "contract_address":format!("41{}", &to[2..]),
            "function_selector":selector, "parameter":parameter, "visible":false
        }),
    )?;
    let rows = result["constant_result"].as_array();
    if result["result"]["result"] != true || rows.is_none_or(|rows| rows.len() != 1) {
        return Err(JWatcherError::RpcResponse("TRON_SOLIDITY_CALL".into()));
    }
    let word = result["constant_result"][0].as_str();
    word.filter(|word| word.len() == 64 && word.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .map(|word| {
            let block = NamedBlock::read(&result["transaction"]["raw_data"]);
            (serde_json::json!(format!("0x{word}")), block)
        })
        .ok_or_else(|| JWatcherError::RpcResponse("TRON_SOLIDITY_WORD".into()))
}

pub(super) fn transport_endpoints(
    row: &serde_json::Map<String, serde_json::Value>,
    rpc: &str,
) -> Result<(String, String), JWatcherError> {
    let path = std::env::var("XLN_JURISDICTIONS_PATH")
        .unwrap_or_else(|_| "jurisdictions/jurisdictions.json".into());
    let bytes =
        std::fs::read(&path).map_err(|e| JWatcherError::Rpc(format!("TRON_CONFIG:{path}:{e}")))?;
    let config: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|e| JWatcherError::RpcResponse(e.to_string()))?;
    let entries = config
        .get("jurisdictions")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(|| JWatcherError::RpcResponse("TRON_JURISDICTIONS_CONFIG".into()))?;
    let address = row
        .get("contracts")
        .and_then(|v| v.get("depository"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| JWatcherError::RpcResponse("TRON_DEPOSITORY".into()))?;
    let matches = entries
        .values()
        .filter(|v| {
            v.get("chainId") == row.get("chainId")
                && v.get("contracts")
                    .and_then(|v| v.get("depository"))
                    .and_then(|v| v.as_str())
                    .is_some_and(|v| v.eq_ignore_ascii_case(address))
        })
        .collect::<Vec<_>>();
    if matches.len() > 1 {
        return Err(JWatcherError::RpcResponse(
            "TRON_TRANSPORT_AMBIGUOUS".into(),
        ));
    }
    let default_host = rpc
        .trim_end_matches('/')
        .strip_suffix("/jsonrpc")
        .unwrap_or(rpc);
    let (full, solid) = if let Some(entry) = matches.first() {
        match entry.get("mode").and_then(|v| v.as_str()) {
            None => (default_host, default_host),
            Some("tron") => {
                let full = entry
                    .get("tronFullHost")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| JWatcherError::RpcResponse("TRON_FULL_HOST".into()))?;
                let solid = entry
                    .get("tronSolidityHost")
                    .and_then(|v| v.as_str())
                    .unwrap_or(full);
                (full, solid)
            }
            Some(_) => {
                return Err(JWatcherError::RpcResponse(
                    "TRON_TRANSPORT_MODE_CONFLICT".into(),
                ));
            }
        }
    } else {
        (default_host, default_host)
    };
    for host in [full, solid] {
        let url = url::Url::parse(host).map_err(|e| JWatcherError::RpcResponse(e.to_string()))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(JWatcherError::RpcResponse("TRON_HOST_SCHEME".into()));
        }
    }
    Ok((
        full.trim_end_matches('/').to_owned(),
        format!("{}/walletsolidity/getnowblock", solid.trim_end_matches('/')),
    ))
}

pub(super) fn validate_solidified_block(
    native: &serde_json::Value,
    block: &serde_json::Value,
) -> Result<(), JWatcherError> {
    let number = native
        .pointer("/block_header/raw_data/number")
        .ok_or_else(|| JWatcherError::RpcResponse("TRON_SOLIDIFIED_HEIGHT".into()))?;
    let height = safe_u64(number, "solidifiedHeight")?;
    let id = native
        .get("blockID")
        .and_then(|v| v.as_str())
        .ok_or_else(|| JWatcherError::RpcResponse("TRON_SOLIDIFIED_HASH".into()))?;
    let expected = fixed_hex::<32>(&format!("0x{id}"), "solidifiedHash")?;
    let actual = block
        .get("hash")
        .and_then(|v| v.as_str())
        .ok_or_else(|| JWatcherError::RpcResponse("TRON_SOLIDIFIED_RPC_BLOCK".into()))?;
    let number = block
        .get("number")
        .ok_or_else(|| JWatcherError::RpcResponse("TRON_RPC_HEIGHT".into()))?;
    if fixed_hex::<32>(actual, "blockHash")? != expected
        || safe_u64(number, "blockNumber")? != height
    {
        return Err(JWatcherError::RpcResponse(
            "TRON_SOLIDIFIED_HASH_MISMATCH".into(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn captured() -> (RpcBlock, Vec<RpcReceipt>, Vec<RpcLog>, BTreeSet<[u8; 20]>) {
        let raw: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../fixtures/native-tron-receipts-v1.json"
        ))
        .unwrap();
        let block = serde_json::from_value(raw["block"]["result"].clone()).unwrap();
        let receipts = serde_json::from_value(raw["receipts"]["result"].clone()).unwrap();
        let logs: Vec<RpcLog> = serde_json::from_value(raw["logs"]["result"].clone()).unwrap();
        let addresses = logs
            .iter()
            .map(|log| fixed_hex::<20>(&log.address, "address").unwrap())
            .collect();
        (block, receipts, logs, addresses)
    }
    #[test]
    fn actual_tvm_solidified_head_binds_rpc_hash_and_height() {
        let raw: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../fixtures/native-tron-receipts-v1.json"
        ))
        .unwrap();
        let native = &raw["solid"];
        let mut block = raw["solidBlock"]["result"].clone();
        validate_solidified_block(native, &block).unwrap();
        block["number"] = json!("0x11");
        assert!(validate_solidified_block(native, &block).is_err());
        block = raw["solidBlock"]["result"].clone();
        block["hash"] = json!(format!("0x{}", "11".repeat(32)));
        assert!(validate_solidified_block(native, &block).is_err());
    }
    #[test]
    fn actual_tvm_complete_receipts_require_native_policy_and_exact_logs() {
        let (block, mut receipts, logs, addresses) = captured();
        assert_eq!(receipts.len(), 1);
        assert_eq!(logs.len(), 4);
        assert!(matches!(
            validate_receipts(&block, &mut receipts),
            Err(JWatcherError::ReceiptRootMismatch)
        ));
        authenticate_receipts(&block, &mut receipts).unwrap();
        check_logs(&receipts, &logs, &addresses).unwrap();
        assert!(check_logs(&receipts, &logs[..3], &addresses).is_err());
        let mut doubled = logs.clone();
        doubled.push(logs[0].clone());
        assert!(check_logs(&receipts, &doubled, &addresses).is_err());
        let mut altered = logs.clone();
        altered[0].data.push_str("00");
        assert!(check_logs(&receipts, &altered, &addresses).is_err());
        assert!(authenticate_receipts(&block, &mut []).is_err());
        receipts[0].transaction_hash = format!("0x{}", "11".repeat(32));
        assert!(authenticate_receipts(&block, &mut receipts).is_err());
    }
}
