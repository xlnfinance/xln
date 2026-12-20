//! Zero-JS resident xln Runtime process.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};
use xln_rscore_crypto::{address_of_private_key, derive_signer_key};
use xln_rscore_engine::{Side, TokenId};
use xln_rscore_entity_kernel::{BookSideLevel, ORDERBOOK_PRICE_SCALE, Side as OrderbookSide};
use xln_rscore_process::native_genesis::{
    NativeGenesisConfig, create_native_genesis_runtime_processor, native_store_is_pristine,
    validate_native_owner_inventory,
};
use xln_rscore_process::native_runtime::restore_native_runtime_processor;
use xln_rscore_process::runtime_http::{
    NativeOffchainFaucetRequest, RuntimeHttpCommand, RuntimeHttpServer, RuntimeHttpState,
    runtime_http_command_channel,
};
use xln_rscore_protocol::CanonicalValue;
use xln_rscore_runtime::processor::{EntityRoute, EntityRouteTable};
use xln_rscore_runtime::transport::{DirectRuntimeIngress, DirectRuntimeIngressConfig};
use xln_rscore_runtime::{
    CanonicalEntityInfraMaterializer, ResidentRuntimeService, RuntimeEntityInput, RuntimeEntityKey,
    RuntimeEntityReplica, RuntimeEntityState, RuntimeReplica,
};

#[path = "live_account_heads.rs"]
mod account_heads;
#[path = "live_cross_state.rs"]
mod cross_state;
#[path = "live_secrets.rs"]
mod secrets;

fn argument(args: &[String], name: &str) -> Result<String, String> {
    let index = args
        .iter()
        .position(|value| value == name)
        .ok_or_else(|| format!("RRS_RUNTIME_ARG_MISSING:{name}"))?;
    args.get(index + 1)
        .filter(|value| !value.is_empty())
        .cloned()
        .ok_or_else(|| format!("RRS_RUNTIME_ARG_MISSING:{name}"))
}

fn optional_usize(args: &[String], name: &str, default: usize) -> Result<usize, String> {
    let Some(index) = args.iter().position(|value| value == name) else {
        return Ok(default);
    };
    args.get(index + 1)
        .and_then(|value| value.parse::<usize>().ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| format!("RRS_RUNTIME_ARG_INVALID:{name}"))
}

fn digest_hex(value: &[u8; 32]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(66);
    encoded.push_str("0x");
    for byte in value {
        encoded.push(DIGITS[usize::from(byte >> 4)] as char);
        encoded.push(DIGITS[usize::from(byte & 0x0f)] as char);
    }
    encoded
}

fn wall_clock_ms() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "RRS_RUNTIME_LOCAL_COMMAND_CLOCK".to_string())?
        .as_millis()
        .try_into()
        .map_err(|_| "RRS_RUNTIME_LOCAL_COMMAND_CLOCK".to_string())
}

fn bytes_hex(value: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(value.len() * 2 + 2);
    encoded.push_str("0x");
    for byte in value {
        encoded.push(DIGITS[usize::from(byte >> 4)] as char);
        encoded.push(DIGITS[usize::from(byte & 0x0f)] as char);
    }
    encoded
}

fn parse_hex32(value: &str, field: &str) -> Result<[u8; 32], String> {
    let payload = value
        .strip_prefix("0x")
        .filter(|payload| payload.len() == 64)
        .filter(|_| value == value.to_ascii_lowercase())
        .ok_or_else(|| format!("RRS_RUNTIME_{field}_FORMAT"))?;
    let mut output = [0_u8; 32];
    hex::decode_to_slice(payload, &mut output)
        .map_err(|_| format!("RRS_RUNTIME_{field}_FORMAT"))?;
    Ok(output)
}

fn canonical_field<'a>(value: &'a CanonicalValue, field: &str) -> Option<&'a CanonicalValue> {
    let CanonicalValue::Object(fields) = value else {
        return None;
    };
    fields
        .iter()
        .find_map(|(name, value)| (name == field).then_some(value))
}

fn entity_slot<'a>(
    replica: &'a RuntimeReplica,
    entity_key: &RuntimeEntityKey,
) -> Result<(&'a RuntimeEntityState, &'a RuntimeEntityReplica), String> {
    let state = replica.state.e_replicas.get(entity_key).ok_or_else(|| {
        format!(
            "RRS_RUNTIME_ENTITY_STATE_MISSING:{}",
            entity_key.replica_id()
        )
    })?;
    let live = replica.e_replicas.get(entity_key).ok_or_else(|| {
        format!(
            "RRS_RUNTIME_ENTITY_REPLICA_MISSING:{}",
            entity_key.replica_id()
        )
    })?;
    Ok((state, live))
}

// A runtime can own different Entity signers. Profile authority comes from
// the actual resident slot; the primary hub signer cannot authorize a sibling.
fn profile_owner_key<'a>(
    entity_id: [u8; 32],
    state_keys: impl IntoIterator<Item = &'a RuntimeEntityKey>,
    live_keys: impl IntoIterator<Item = &'a RuntimeEntityKey>,
) -> Result<Option<RuntimeEntityKey>, String> {
    let state = state_keys
        .into_iter()
        .filter(|key| key.entity_id == entity_id)
        .collect::<std::collections::BTreeSet<_>>();
    let live = live_keys
        .into_iter()
        .filter(|key| key.entity_id == entity_id)
        .collect::<std::collections::BTreeSet<_>>();
    if state != live {
        return Err(format!(
            "RRS_RUNTIME_PROFILE_SLOT_DIVERGED:{}:state={state:?}:replica={live:?}",
            bytes_hex(&entity_id)
        ));
    }
    if state.len() > 1 {
        return Err(format!(
            "RRS_RUNTIME_PROFILE_OWNER_AMBIGUOUS:{}:owners={state:?}",
            bytes_hex(&entity_id)
        ));
    }
    Ok(state.first().map(|key| (*key).clone()))
}

fn profile_owner_fees<'a>(
    fees: &'a std::collections::BTreeMap<RuntimeEntityKey, (u32, num_bigint::BigInt)>,
    owner: &RuntimeEntityKey,
) -> Result<&'a (u32, num_bigint::BigInt), String> {
    fees.get(owner).ok_or_else(|| {
        format!(
            "RRS_RUNTIME_PROFILE_FEE_OWNER_MISSING:{}",
            owner.replica_id()
        )
    })
}

fn native_profile(
    service: &mut ResidentRuntimeService,
    entity_key: &RuntimeEntityKey,
    routing_fee_ppm: u32,
    routing_base_fee: &num_bigint::BigInt,
) -> Result<Value, String> {
    let ids = {
        let replica = service.processor().replica().map_err(|e| e.to_string())?;
        let (state, _) = entity_slot(replica, entity_key)?;
        xln_rscore_runtime::signed_profile_accounts::account_ids(state)?
    };
    let account_rows = service
        .read_account_views(
            entity_key,
            ids,
            xln_rscore_runtime::signed_profile_accounts::project_account,
        )
        .map_err(|e| e.to_string())?;
    let replica = service
        .processor()
        .replica()
        .map_err(|error| format!("RRS_RUNTIME_PROFILE_REPLICA:{error}"))?;
    let (state, live) = entity_slot(replica, entity_key)?;
    xln_rscore_runtime::signed_profile::signed_entity_profile(
        state,
        live,
        replica.state.timestamp,
        &xln_rscore_runtime::signed_profile::ProfileTransportIdentity {
            runtime_id: service.runtime_id().to_owned(),
            runtime_encryption_public_key: service.encryption_public_key(),
            ws_url: format!("ws://{}/ws", service.local_address()),
        },
        routing_fee_ppm,
        routing_base_fee,
        account_rows,
    )
}

fn native_account_status(
    service: &mut ResidentRuntimeService,
    hub_entity_id: [u8; 32],
    hub_entity_id_text: &str,
    counterparty: xln_rscore_batch::AccountId,
    counterparty_text: &str,
    token_ids: Vec<TokenId>,
) -> Result<Value, String> {
    let (height, timestamp, hub_entity_key) = {
        let replica = service
            .processor()
            .replica()
            .map_err(|error| format!("RRS_RUNTIME_ACCOUNT_STATUS_REPLICA:{error}"))?;
        (
            replica.state.height,
            replica.state.timestamp,
            profile_owner_key(
                hub_entity_id,
                replica.state.e_replicas.keys(),
                replica.e_replicas.keys(),
            )?,
        )
    };
    let status = if let Some(hub_entity_key) = hub_entity_key {
        service
            .account_status(&hub_entity_key, counterparty, token_ids.clone())
            .map_err(|error| format!("RRS_RUNTIME_ACCOUNT_STATUS:{error}"))?
    } else {
        None
    };
    let tokens = token_ids
        .into_iter()
        .map(|token_id| {
            let delta = status
                .as_ref()
                .and_then(|status| status.tokens.get(&token_id))
                .and_then(Option::as_ref);
            let encoded_delta = delta.map(|delta| {
                serde_json::json!({
                    "collateral": delta.collateral().to_string(),
                    "ondelta": delta.ondelta().to_string(),
                    "offdelta": delta.offdelta().to_string(),
                    "leftCreditLimit": delta.left_credit_limit().to_string(),
                    "rightCreditLimit": delta.right_credit_limit().to_string(),
                    "leftHold": delta.hold(Side::Left).to_string(),
                    "rightHold": delta.hold(Side::Right).to_string(),
                })
            });
            serde_json::json!({
                "tokenId": u32::from(token_id.get()),
                "hasDelta": delta.is_some(),
                "hubGranted": status
                    .as_ref()
                    .and_then(|status| status.owner_peer_credit_limit.get(&token_id))
                    .map_or_else(|| "0".to_string(), ToString::to_string),
                "peerGranted": status
                    .as_ref()
                    .and_then(|status| status.owner_own_credit_limit.get(&token_id))
                    .map_or_else(|| "0".to_string(), ToString::to_string),
                "hubOutCapacity": status
                    .as_ref()
                    .and_then(|status| status.owner_out_capacity.get(&token_id))
                    .map_or_else(|| "0".to_string(), ToString::to_string),
                "delta": encoded_delta,
            })
        })
        .collect::<Vec<_>>();
    Ok(serde_json::json!({
        "success": true,
        "hubEntityId": hub_entity_id_text,
        "counterpartyEntityId": counterparty_text,
        "hasAccount": status.is_some(),
        "status": status.as_ref().map_or("missing", |status| status.status.as_str()),
        "ready": status.as_ref().is_some_and(|status| {
            status.active
                && status.current_height > 0
                && status.pending_frame_height.is_none()
                && status.mempool_len == 0
        }),
        "currentHeight": status.as_ref().map_or(0, |status| status.current_height),
        "pendingFrameHeight": status.as_ref().and_then(|status| status.pending_frame_height),
        "mempool": status.as_ref().map_or(0, |status| status.mempool_len),
        "disputeObservedOnChain": status.as_ref().is_some_and(|status| status.dispute_observed_on_chain),
        "disputeObservedBlockNumber": status.as_ref().and_then(|status| status.dispute_observed_block_number),
        "settlementWorkspaceHash": status.as_ref().and_then(|status| status.settlement_workspace_hash.as_deref()),
        "settlementWorkspaceStatus": status.as_ref().and_then(|status| status.settlement_workspace_status.as_deref()),
        "jNonce": status.as_ref().map_or(0, |status| status.j_nonce),
        "tokens": tokens,
        "runtime": {
            "height": height,
            "timestamp": timestamp,
        },
    }))
}

fn native_market_slot(
    service: &ResidentRuntimeService,
    hub_entity_id: [u8; 32],
) -> Result<(&RuntimeEntityState, &RuntimeEntityReplica), String> {
    let replica = service
        .processor()
        .replica()
        .map_err(|error| format!("RRS_RUNTIME_MARKET_REPLICA:{error}"))?;
    let entity_key = profile_owner_key(
        hub_entity_id,
        replica.state.e_replicas.keys(),
        replica.e_replicas.keys(),
    )?
    .ok_or_else(|| {
        format!(
            "RRS_RUNTIME_MARKET_OWNER_MISSING:{}",
            bytes_hex(&hub_entity_id)
        )
    })?;
    entity_slot(replica, &entity_key)
}

fn canonical_string<'a>(value: &'a CanonicalValue, field: &str) -> Result<&'a str, String> {
    match canonical_field(value, field) {
        Some(CanonicalValue::String(value)) if !value.is_empty() => Ok(value),
        _ => Err(format!("RRS_RUNTIME_MARKET_JURISDICTION_{field}")),
    }
}

fn canonical_u64(value: &CanonicalValue, field: &str) -> Result<u64, String> {
    match canonical_field(value, field) {
        Some(CanonicalValue::Number(value)) => value
            .as_str()
            .parse::<u64>()
            .map_err(|_| format!("RRS_RUNTIME_MARKET_JURISDICTION_{field}")),
        _ => Err(format!("RRS_RUNTIME_MARKET_JURISDICTION_{field}")),
    }
}

fn market_jurisdiction(entity_replica: &RuntimeEntityReplica) -> Result<(String, String), String> {
    let jurisdiction = entity_replica
        .entity_consensus
        .state
        .authority
        .config
        .jurisdiction
        .as_ref()
        .ok_or_else(|| "RRS_RUNTIME_MARKET_JURISDICTION_MISSING".to_string())?;
    let name = canonical_string(jurisdiction, "name")?.to_string();
    let chain_id = canonical_u64(jurisdiction, "chainId")?;
    let depository = canonical_string(jurisdiction, "depositoryAddress")?.to_ascii_lowercase();
    Ok((name, format!("stack:{chain_id}:{depository}")))
}

fn certified_entity_hash(entity_replica: &RuntimeEntityReplica) -> Option<&str> {
    entity_replica
        .entity_consensus
        .certified_frame_head
        .as_ref()
        .map(|head| head.frame.hash.as_str())
}

fn native_market_catalog(
    service: &ResidentRuntimeService,
    hub_entity_id: [u8; 32],
    hub_entity_id_text: &str,
) -> Result<Value, String> {
    let (entity_state, entity_replica) = native_market_slot(service, hub_entity_id)?;
    let (_, jurisdiction_ref) = market_jurisdiction(entity_replica)?;
    let pair_ids = entity_state
        .entity
        .orderbook
        .as_ref()
        .map(|orderbook| orderbook.books.keys().cloned().collect::<Vec<_>>())
        .unwrap_or_default();
    Ok(serde_json::json!({
        "format":"market-pair-catalog",
        "hubEntityId":hub_entity_id_text,
        "jurisdictionRef":jurisdiction_ref,
        "pairIds":pair_ids,
        "entityHeight":entity_state.entity.height,
        "entityStateHash":certified_entity_hash(entity_replica),
        "updatedAt":wall_clock_ms()?,
    }))
}

fn market_levels(levels: Vec<BookSideLevel>) -> Vec<Value> {
    let mut running = num_bigint::BigInt::from(0_u8);
    levels
        .into_iter()
        .map(|level| {
            running += &level.qty_lots;
            serde_json::json!({
                "price":level.price_ticks.to_string(),
                "size":level.qty_lots.to_string(),
                "total":running.to_string(),
                "orderCount":level.order_ids.len(),
                "ownerIds":level.owner_ids,
                "orderIds":level.order_ids,
            })
        })
        .collect()
}

fn market_spread_percent(spread: &num_bigint::BigInt, ask: &num_bigint::BigInt) -> String {
    let numerator = spread.to_string().parse::<f64>().unwrap_or(f64::NAN);
    let denominator = ask.to_string().parse::<f64>().unwrap_or(f64::NAN);
    if !numerator.is_finite() || !denominator.is_finite() || numerator <= 0.0 || denominator <= 0.0
    {
        "-".to_string()
    } else {
        format!("{:.3}", numerator / denominator * 100.0)
    }
}

fn native_market_snapshots(
    service: &ResidentRuntimeService,
    hub_entity_id: [u8; 32],
    hub_entity_id_text: &str,
    pair_ids: &[String],
    depth: usize,
) -> Result<Value, String> {
    let (entity_state, entity_replica) = native_market_slot(service, hub_entity_id)?;
    let (_, jurisdiction_ref) = market_jurisdiction(entity_replica)?;
    let orderbook = entity_state.entity.orderbook.as_ref();
    let updated_at = wall_clock_ms()?;
    let snapshots = pair_ids
        .iter()
        .map(|pair_id| {
            let book = orderbook.and_then(|orderbook| orderbook.books.get(pair_id));
            let bid_rows = book
                .map(|book| book.side_levels(OrderbookSide::Bid, depth))
                .transpose()
                .map_err(|error| format!("RRS_RUNTIME_MARKET_LEVELS:{error}"))?
                .unwrap_or_default();
            let ask_rows = book
                .map(|book| book.side_levels(OrderbookSide::Ask, depth))
                .transpose()
                .map_err(|error| format!("RRS_RUNTIME_MARKET_LEVELS:{error}"))?
                .unwrap_or_default();
            let best_bid = bid_rows.first().map(|level| &level.price_ticks);
            let best_ask = ask_rows.first().map(|level| &level.price_ticks);
            let spread = best_bid.zip(best_ask).map(|(bid, ask)| ask - bid);
            let spread_percent = spread
                .as_ref()
                .zip(best_ask)
                .map_or_else(|| "-".to_string(), |(spread, ask)| market_spread_percent(spread, ask));
            Ok(serde_json::json!({
                "format":"exact-price-levels",
                "hubEntityId":hub_entity_id_text,
                "jurisdictionRef":jurisdiction_ref.as_str(),
                "pairId":pair_id,
                "depth":depth,
                "displayDecimals":4,
                "priceScale":ORDERBOOK_PRICE_SCALE.to_string(),
                "minTradeSize":entity_state.entity.orderbook_metadata.as_ref().map(|metadata| metadata.hub_profile.min_trade_size.to_string()),
                "bucketWidthTicks":book.map(|book| book.bucket_width_ticks.to_string()),
                "bids":market_levels(bid_rows),
                "asks":market_levels(ask_rows),
                "spread":spread.map(|value| value.to_string()),
                "spreadPercent":spread_percent,
                "lastTradePrice":book.and_then(|book| (book.trade_count > 0 && book.last_trade_price_ticks > num_bigint::BigInt::from(0_u8)).then(|| book.last_trade_price_ticks.to_string())),
                "tradeCount":book.map_or(0, |book| book.trade_count),
                "source":"orderbookExt",
                "entityHeight":entity_state.entity.height,
                "entityStateHash":certified_entity_hash(entity_replica),
                "hubUpdatedAt":entity_state.entity.timestamp,
                "updatedAt":updated_at,
            }))
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(serde_json::json!({
        "hubEntityId":hub_entity_id_text,
        "depth":depth,
        "snapshots":snapshots,
    }))
}

// The caller chooses an Entity, never an RPC or chain. Resolve its committed
// jurisdiction and verify the full domain before exposing wallet evidence.
// Falling back to active J would label primary-chain funds as a sibling's.
fn native_entity_j(
    replica: &RuntimeReplica,
    entity_id: [u8; 32],
) -> Result<&serde_json::Map<String, Value>, String> {
    let rows = replica
        .durable
        .j_replicas()
        .as_array()
        .ok_or("EXTERNAL_WALLET_J_REPLICAS_INVALID")?;
    let mut selected: Option<&serde_json::Map<String, Value>> = None;
    for (key, live) in replica
        .e_replicas
        .iter()
        .filter(|(key, _)| key.entity_id == entity_id)
    {
        if !replica.state.e_replicas.contains_key(key) {
            return Err("EXTERNAL_WALLET_ENTITY_STATE_MISSING".into());
        }
        let config = live
            .entity_consensus
            .state
            .authority
            .config
            .jurisdiction
            .as_ref()
            .ok_or("ENTITY_JURISDICTION_MISSING")?;
        let name = canonical_string(config, "name")?;
        let chain = canonical_u64(config, "chainId")?;
        let depository = canonical_string(config, "depositoryAddress")?;
        let provider = canonical_string(config, "entityRegistryAddress")?;
        let mut matches = rows.iter().filter_map(|row| {
            let pair = row.as_array().filter(|pair| pair.len() == 2)?;
            pair[0]
                .as_str()?
                .trim()
                .eq_ignore_ascii_case(name.trim())
                .then_some(&pair[1])
        });
        let row = matches
            .next()
            .and_then(Value::as_object)
            .ok_or("ENTITY_JURISDICTION_MISSING")?;
        if matches.next().is_some() {
            return Err("ENTITY_JURISDICTION_CONFLICT".into());
        }
        let contracts = row
            .get("contracts")
            .ok_or("ENTITY_JURISDICTION_CONTRACTS_MISSING")?;
        if row.get("chainId").and_then(Value::as_u64) != Some(chain)
            || !contracts["depository"]
                .as_str()
                .is_some_and(|address| address.eq_ignore_ascii_case(depository))
            || !contracts["entityRegistry"]
                .as_str()
                .is_some_and(|address| address.eq_ignore_ascii_case(provider))
        {
            return Err("ENTITY_JURISDICTION_DOMAIN_MISMATCH".into());
        }
        if selected.is_some_and(|previous| previous != row) {
            return Err("ENTITY_JURISDICTION_CONFLICT".into());
        }
        selected = Some(row);
    }
    selected.ok_or_else(|| "ENTITY_JURISDICTION_MISSING".into())
}

fn native_active_j(
    service: &ResidentRuntimeService,
) -> Result<&serde_json::Map<String, Value>, String> {
    let replica = service
        .processor()
        .replica()
        .map_err(|error| format!("RRS_RUNTIME_MARKET_REPLICA:{error}"))?;
    let wanted = replica
        .durable
        .active_jurisdiction()
        .ok_or_else(|| "RRS_RUNTIME_MARKET_JURISDICTION_MISSING".to_string())?;
    let rows = replica
        .durable
        .j_replicas()
        .as_array()
        .ok_or_else(|| "RRS_RUNTIME_MARKET_J_REPLICAS".to_string())?;
    let row = rows
        .iter()
        .find_map(|row| {
            let row = row.as_array().filter(|row| row.len() == 2)?;
            (row[0].as_str()? == wanted).then_some(&row[1])
        })
        .ok_or_else(|| format!("RRS_RUNTIME_MARKET_JURISDICTION_UNKNOWN:{wanted}"))?;
    row.as_object()
        .ok_or_else(|| "RRS_RUNTIME_MARKET_J_REPLICA_INVALID".into())
}

fn native_market_tokens(service: &ResidentRuntimeService) -> Result<Value, String> {
    let tokens = native_active_j(service)?
        .get("tokenRegistry")
        .and_then(Value::as_array)
        .ok_or_else(|| "RRS_RUNTIME_MARKET_TOKEN_REGISTRY".to_string())?;
    Ok(serde_json::json!({"tokens":tokens}))
}

fn native_token_decimals(
    replica: &RuntimeReplica,
    jurisdiction_name: &str,
    token_id: TokenId,
) -> Result<u32, String> {
    let rows = replica
        .durable
        .j_replicas()
        .as_array()
        .ok_or_else(|| "RRS_RUNTIME_FAUCET_J_REPLICAS".to_string())?;
    let tokens = rows
        .iter()
        .find_map(|row| {
            let row = row.as_array().filter(|row| row.len() == 2)?;
            (row[0].as_str()? == jurisdiction_name)
                .then(|| row[1].get("tokenRegistry").and_then(Value::as_array))
                .flatten()
        })
        .ok_or_else(|| format!("RRS_RUNTIME_FAUCET_JURISDICTION:{jurisdiction_name}"))?;
    tokens
        .iter()
        .find_map(|token| {
            (token.get("tokenId").and_then(Value::as_u64) == Some(u64::from(token_id.get())))
                .then(|| token.get("decimals").and_then(Value::as_u64))
                .flatten()
        })
        .and_then(|value| u32::try_from(value).ok())
        .filter(|value| *value <= 255)
        .ok_or_else(|| format!("RRS_RUNTIME_FAUCET_TOKEN:{}", token_id.get()))
}

fn parse_token_amount(value: &str, decimals: u32) -> Result<num_bigint::BigInt, String> {
    let value = value.trim();
    let (whole, fraction) = value.split_once('.').map_or((value, ""), |parts| parts);
    if whole.is_empty()
        || !whole.bytes().all(|byte| byte.is_ascii_digit())
        || !fraction.bytes().all(|byte| byte.is_ascii_digit())
        || fraction.len() > decimals as usize
    {
        return Err("FAUCET_AMOUNT_INVALID".into());
    }
    let whole = whole
        .parse::<num_bigint::BigInt>()
        .map_err(|_| "FAUCET_AMOUNT_INVALID".to_string())?;
    let scale = num_bigint::BigInt::from(10_u8).pow(decimals);
    let fraction = if fraction.is_empty() {
        num_bigint::BigInt::from(0_u8)
    } else {
        let value = fraction
            .parse::<num_bigint::BigInt>()
            .map_err(|_| "FAUCET_AMOUNT_INVALID".to_string())?;
        value * num_bigint::BigInt::from(10_u8).pow(decimals - fraction.len() as u32)
    };
    let amount = whole * scale + fraction;
    (amount > num_bigint::BigInt::from(0_u8))
        .then_some(amount)
        .ok_or_else(|| "FAUCET_AMOUNT_INVALID".to_string())
}

fn faucet_policy_description(
    config: Option<&CanonicalValue>,
    jurisdiction: Option<&CanonicalValue>,
    token_id: u32,
) -> Result<String, String> {
    let policy_version = config
        .and_then(|value| canonical_field(value, "policyVersion"))
        .and_then(|value| match value {
            CanonicalValue::Number(value) => value.as_str().parse::<u64>().ok(),
            _ => None,
        })
        .filter(|value| *value > 0)
        .unwrap_or(1);
    let liquidity_fee = config
        .and_then(|value| canonical_field(value, "rebalanceLiquidityFeeBps"))
        .and_then(|value| match value {
            CanonicalValue::BigInt(value) => Some(value.to_string()),
            _ => None,
        })
        .unwrap_or_else(|| "1".to_string());
    let anchor = xln_rscore_entity_kernel::usd_token_anchors_from_jurisdiction(jurisdiction)
        .map_err(|error| error.to_string())?
        .get(token_id)
        .ok_or_else(|| format!("TOKEN_USD_RATE_UNAVAILABLE:{token_id}"))?;
    let base_fee = xln_rscore_protocol::rebalance_base_fee_for_anchor(anchor)
        .map_err(|error| error.to_string())?;
    Ok(format!(
        "rebalance-policy:reason=faucet-offchain;v={policy_version};base={base_fee};liq={liquidity_fee};gas=0"
    ))
}

fn faucet_failure(status: u16, code: &str, error: impl Into<String>) -> (u16, Value) {
    (
        status,
        serde_json::json!({"success":false,"code":code,"error":error.into()}),
    )
}

fn native_offchain_faucet(
    service: &mut ResidentRuntimeService,
    request: NativeOffchainFaucetRequest,
) -> Result<(u16, Value), String> {
    let (entity_key, token_decimals, description, runtime_height) = {
        let replica = service
            .processor()
            .replica()
            .map_err(|error| format!("RRS_RUNTIME_FAUCET_REPLICA:{error}"))?;
        let Some(entity_key) = profile_owner_key(
            request.hub_entity_id,
            replica.state.e_replicas.keys(),
            replica.e_replicas.keys(),
        )?
        else {
            return Ok(faucet_failure(
                404,
                "FAUCET_REQUESTED_HUB_NOT_FOUND",
                format!("Requested hub not found: {}", request.hub_entity_id_text),
            ));
        };
        let (entity_state, entity_replica) = entity_slot(replica, &entity_key)?;
        let (jurisdiction_name, _) = market_jurisdiction(entity_replica)?;
        let decimals = native_token_decimals(replica, &jurisdiction_name, request.token_id)?;
        (
            entity_key,
            decimals,
            faucet_policy_description(
                entity_state.entity.hub_rebalance_config.as_ref(),
                entity_replica
                    .entity_consensus
                    .state
                    .authority
                    .config
                    .jurisdiction
                    .as_ref(),
                u32::from(request.token_id.get()),
            )?,
            replica.state.height,
        )
    };
    let amount = match parse_token_amount(&request.amount, token_decimals) {
        Ok(amount) => amount,
        Err(_) => {
            return Ok(faucet_failure(
                400,
                "FAUCET_INVALID_AMOUNT",
                format!("Invalid amount: {}", request.amount),
            ));
        }
    };
    let status = service
        .account_status(&entity_key, request.user_entity_id, vec![request.token_id])
        .map_err(|error| format!("RRS_RUNTIME_FAUCET_ACCOUNT:{error}"))?;
    let Some(status) = status else {
        return Ok(faucet_failure(
            409,
            "FAUCET_ACCOUNT_NOT_OPEN",
            "No bilateral account with selected hub. Open account first, then retry faucet.",
        ));
    };
    let settled = status.current_height > 0
        && status.pending_frame_height.is_none()
        && status.mempool_len == 0;
    let out_capacity = status
        .owner_out_capacity
        .get(&request.token_id)
        .cloned()
        .unwrap_or_else(|| num_bigint::BigInt::from(0_u8));
    if settled && out_capacity < amount {
        return Ok(faucet_failure(
            409,
            "FAUCET_INSUFFICIENT_OUT_CAPACITY",
            "The receiving Account cannot hold this faucet payment: raise the credit limit you extend to this hub, then retry. The faucet never changes credit limits.",
        ));
    }
    let input = RuntimeEntityInput::decode(serde_json::json!({
        "entityId":request.hub_entity_id_text,
        "signerId":entity_key.signer_id,
        "entityTxs":[{
            "type":"directPayment",
            "data":{
                "targetEntityId":request.user_entity_id_text,
                "tokenId":u32::from(request.token_id.get()),
                "amount":{"__xlnType":"BigInt","value":amount.to_string()},
                "route":[request.hub_entity_id_text,request.user_entity_id_text],
                "description":description,
                "deliveryMode":"direct"
            }
        }]
    }))
    .map_err(|error| format!("RRS_RUNTIME_FAUCET_INPUT:{error}"))?;
    if let Err(error) = service.admit_local_entity_inputs(std::slice::from_ref(&input)) {
        return Ok(faucet_failure(
            503,
            "FAUCET_PAYMENT_ADMISSION_FAILED",
            format!("Failed to admit faucet payment into runtime: {error}"),
        ));
    }
    let report = service
        .process_local_entity_inputs_at(vec![input], wall_clock_ms()?)
        .map_err(|error| format!("RRS_RUNTIME_FAUCET_APPLY:{error}"))?
        .ok_or_else(|| "RRS_RUNTIME_FAUCET_IDLE".to_string())?;
    let committed_height = report
        .commitments
        .as_ref()
        .map(|commitments| commitments.height)
        .ok_or_else(|| "RRS_RUNTIME_FAUCET_COMMITMENT".to_string())?;
    service
        .sync_committed()
        .map_err(|error| format!("RRS_RUNTIME_FAUCET_COMMIT:{error}"))?;
    let request_id = format!(
        "offchain_{}_{}",
        runtime_height.saturating_add(1),
        &request.user_runtime_id[2..10]
    );
    Ok((
        200,
        serde_json::json!({
            "success":true,
            "type":"offchain",
            "status":"queued",
            "requestId":request_id,
            "amount":request.amount,
            "tokenId":u32::from(request.token_id.get()),
            "from":format!("{}...", &request.hub_entity_id_text[..16]),
            "to":format!("{}...", &request.user_entity_id_text[..16]),
            "accountReady":settled,
            "accountState":{
                "exists":true,
                "currentHeight":status.current_height,
                "pendingFrameHeight":status.pending_frame_height,
                "mempool":status.mempool_len,
                "settledCapacitySnapshot":settled
            },
            "senderOutCapacity":out_capacity.to_string(),
            "committedHeight":committed_height
        }),
    ))
}

fn http_snapshot(
    service: &ResidentRuntimeService,
    primary_entity_key: &RuntimeEntityKey,
    name: &str,
    api_address: SocketAddr,
    metrics: Value,
) -> Result<Value, String> {
    let replica = service
        .processor()
        .replica()
        .map_err(|error| format!("RRS_RUNTIME_HTTP_REPLICA:{error}"))?;
    let peers = service
        .open_runtime_ids()
        .map_err(|error| format!("RRS_RUNTIME_HTTP_PEERS:{error}"))?;
    let runtime_id = service.runtime_id();
    let (entity_state, entity_replica) = entity_slot(replica, primary_entity_key)?;
    let entity_id = &entity_state.entity.entity_id;
    let hub_entities = replica
        .state
        .e_replicas
        .iter()
        .map(|(key, state)| {
            let live = replica.e_replicas.get(key).ok_or_else(|| {
                format!("RRS_RUNTIME_ENTITY_REPLICA_MISSING:{}", key.replica_id())
            })?;
            let jurisdiction = live
                .entity_consensus
                .state
                .authority
                .config
                .jurisdiction
                .as_ref();
            let jurisdiction_name = jurisdiction
                .map(|value| canonical_string(value, "name"))
                .transpose()?;
            let chain_id = jurisdiction
                .map(|value| canonical_u64(value, "chainId"))
                .transpose()?;
            Ok(serde_json::json!({
                "entityId": state.entity.entity_id,
                "signerId": live.signer_id,
                "name": state.entity.profile.name,
                "primary": key == primary_entity_key,
                "isHub": state.entity.profile.is_hub,
                "hubConfigured": state.entity.hub_rebalance_config.is_some()
                    && state.entity.orderbook.is_some(),
                "jurisdictionName": jurisdiction_name,
                "chainId": chain_id,
                "depositoryAddress": jurisdiction.map(|j| canonical_string(j, "depositoryAddress")).transpose()?,
                "entityRegistryAddress": jurisdiction.map(|j| canonical_string(j, "entityRegistryAddress")).transpose()?,
            }))
        })
        .collect::<Result<Vec<_>, String>>()?;
    let direct_peers = peers
        .iter()
        .map(|peer| {
            serde_json::json!({
                "runtimeId": peer,
                "endpoint": "authenticated-inbound",
                "open": true,
            })
        })
        .collect::<Vec<_>>();
    let committed_reserves = entity_state
        .entity
        .reserves
        .iter()
        .map(|(token_id, current)| {
            serde_json::json!({
                "tokenId": u32::from(*token_id),
                "current": current.to_string(),
            })
        })
        .collect::<Vec<_>>();
    let bootstrap_reserves_ready = entity_state.entity.reserves.len() >= 3
        && entity_state
            .entity
            .reserves
            .values()
            .all(|current| current > &num_bigint::BigInt::from(0_u8));
    let orderbook_min_trade_size = entity_state.entity.orderbook_metadata.as_ref().map_or_else(
        || "0".to_string(),
        |metadata| metadata.hub_profile.min_trade_size.to_string(),
    );
    Ok(serde_json::json!({
        "info": {
            "name": name,
            "entityId": entity_id,
            "hubEntities": hub_entities,
            "runtimeId": runtime_id,
            "deliveryReady": service.delivery_ready(),
            "apiUrl": format!("http://{api_address}"),
            "directWsUrl": format!("ws://{}/ws", service.local_address()),
            "workers": entity_replica.accounts.worker_count(),
            "minFrameDelayMs": service.min_frame_delay_ms()
                .map_err(|error| format!("RRS_RUNTIME_FRAME_INTERVAL:{error}"))?,
            "height": replica.state.height,
            "runtimeFrameHash": digest_hex(&replica.durable.prev_frame_hash()),
            "accountsRoot": digest_hex(&entity_state.accounts_root),
            "orderbookMinTradeSize": orderbook_min_trade_size,
            "storage": {"persistencePaused": false},
        },
        "health": {
            "ok": service.delivery_ready(),
            "name": name,
            "height": replica.state.height,
            "entityId": entity_id,
            "runtimeId": runtime_id,
            "directWsUrl": format!("ws://{}/ws", service.local_address()),
            "runtime": {
                "halted": false,
                "lifecyclePhase": if service.delivery_ready() { "ready" } else { "j_catchup" },
            },
            "quiescence": {
                "ready": service.publication_backlog().rows == 0,
                "pendingNetworkOutputs": service.publication_backlog().rows,
            },
            "p2p": {"directPeers": direct_peers},
            // These gates remain false until the native bootstrap producer has
            // committed the corresponding Account/J state. Socket presence is
            // not financial readiness.
            "gossip": {"ready": false, "visibleHubNames": [], "visibleHubIds": []},
            "mesh": {"ready": false, "pairs": []},
            "bootstrapReserves": {
                "ok": bootstrap_reserves_ready,
                "targetMet": bootstrap_reserves_ready,
                "tokens": committed_reserves,
            },
        },
        "metrics": metrics,
    }))
}

fn extend_json_object(
    target: &mut Map<String, Value>,
    value: Value,
    label: &str,
) -> Result<(), String> {
    let Value::Object(fields) = value else {
        return Err(format!("RRS_RUNTIME_METRIC_OBJECT:{label}"));
    };
    target.extend(fields);
    Ok(())
}

fn account_phase_metric_value(
    metric: &xln_rscore_batch::AccountPhaseMetric,
) -> Result<Value, String> {
    let mut object = Map::new();
    extend_json_object(
        &mut object,
        serde_json::json!({
            "kind": match metric.kind {
                xln_rscore_batch::AccountPhaseKind::Inbound => "inbound",
                xln_rscore_batch::AccountPhaseKind::OutboundReset => "outboundReset",
                xln_rscore_batch::AccountPhaseKind::OutboundFailedHtlcFollowup => {
                    "outboundFailedHtlcFollowup"
                }
                xln_rscore_batch::AccountPhaseKind::OutboundSettlementHankoAttach => {
                    "outboundSettlementHankoAttach"
                }
            },
            "invocations": metric.invocations,
            "coordinatorWallMicros": metric.coordinator_wall_nanos / 1_000,
            "coordinatorPreDispatchMicros": metric.coordinator_pre_dispatch_nanos / 1_000,
            "runLanesWallMicros": metric.run_lanes_wall_nanos / 1_000,
            "coordinatorPostJoinMicros": metric.coordinator_post_join_nanos / 1_000,
            "workerSamples": metric.worker_samples,
            "workerWorkSumMicros": metric.worker_work_sum_nanos / 1_000,
            "workerCriticalPathMicros": metric.worker_critical_path_nanos / 1_000,
            "workerPhaseSpanMicros": metric.worker_phase_span_nanos / 1_000,
            "coordinatorDispatchJoinMicros": metric.coordinator_dispatch_join_nanos / 1_000,
            "workerBarrierWaitSumMicros": metric.worker_barrier_wait_sum_nanos / 1_000,
            "workerRows": &metric.worker_rows,
            "workerWorkNanos": &metric.worker_work_nanos,
        }),
        "accountPhaseTiming",
    )?;
    extend_json_object(
        &mut object,
        serde_json::json!({
            "coordinatorFoldMicros": metric.coordinator_fold_nanos / 1_000,
            "touchedRows": metric.touched_rows,
            "touchedShards": metric.touched_shards,
            "workersWithWork": metric.workers_with_work,
            "shardHandleClones": metric.shard_handle_clones,
            "candidateBaseReads": metric.candidate_base_reads,
            "continuationRounds": metric.continuation_rounds,
            "restartRounds": metric.restart_rounds,
        }),
        "accountPhaseWork",
    )?;
    extend_json_object(
        &mut object,
        serde_json::json!({
            "ecdsaRecoveryCalls": metric.ecdsa_recovery_calls,
            "ecdsaRecoveryExactRepeats": metric.ecdsa_recovery_exact_repeats,
            "ecdsaRecoveryMicros": metric.ecdsa_recovery_wall_nanos / 1_000,
            "workerEcdsaRecoveryCalls": &metric.worker_ecdsa_recovery_calls,
            "workerEcdsaRecoveryExactRepeats": &metric.worker_ecdsa_recovery_exact_repeats,
            "workerEcdsaRecoveryNanos": &metric.worker_ecdsa_recovery_wall_nanos,
        }),
        "accountPhaseCrypto",
    )?;
    Ok(Value::Object(object))
}

fn optional_url(
    object: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<Option<String>, String> {
    match object.get(field) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if !value.is_empty() => Ok(Some(value.clone())),
        _ => Err(format!("RRS_RUNTIME_ROUTE_FIELD:{field}")),
    }
}

fn text<'a>(object: &'a serde_json::Map<String, Value>, field: &str) -> Result<&'a str, String> {
    object
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("RRS_RUNTIME_ROUTE_FIELD:{field}"))
}

fn routes(path: &Path) -> Result<EntityRouteTable, String> {
    let bytes = std::fs::read(path).map_err(|error| format!("RRS_RUNTIME_ROUTES_READ:{error}"))?;
    let value = serde_json::from_slice::<Value>(&bytes)
        .map_err(|error| format!("RRS_RUNTIME_ROUTES_JSON:{error}"))?;
    let rows = value
        .as_array()
        .ok_or_else(|| "RRS_RUNTIME_ROUTES_ARRAY".to_string())?;
    let mut routes = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        let object = row
            .as_object()
            .ok_or_else(|| format!("RRS_RUNTIME_ROUTE_OBJECT:{index}"))?;
        if object.len() != 4
            || ![
                "targetEntityId",
                "targetRuntimeId",
                "targetSignerId",
                "websocketUrl",
            ]
            .iter()
            .all(|field| object.contains_key(*field))
        {
            return Err(format!("RRS_RUNTIME_ROUTE_FIELDS:{index}"));
        }
        routes.push(EntityRoute {
            target_entity_id: text(object, "targetEntityId")?.into(),
            target_runtime_id: text(object, "targetRuntimeId")?.into(),
            target_signer_id: text(object, "targetSignerId")?.into(),
            websocket_url: optional_url(object, "websocketUrl")?,
        });
    }
    EntityRouteTable::new(routes).map_err(|error| format!("RRS_RUNTIME_ROUTES:{error}"))
}

pub(crate) fn run(args: Vec<String>) -> Result<(), String> {
    let native_database = PathBuf::from(argument(&args, "--native-db")?);
    let secrets = secrets::load(&args)?;
    let runtime_seed = secrets.runtime_seed.trim();
    let entity_encryption_private_key = secrets.entity_encryption_private_key;
    let runtime_signer_label = argument(&args, "--runtime-signer-label")?;
    let entity_signer_label = argument(&args, "--entity-signer-label")?;
    let primary_entity_id = parse_hex32(
        &argument(&args, "--primary-entity-id")?,
        "PRIMARY_ENTITY_ID",
    )?;
    let name = argument(&args, "--name")?;
    let api_address = argument(&args, "--api-bind")?
        .parse::<SocketAddr>()
        .map_err(|error| format!("RRS_RUNTIME_API_BIND:{error}"))?;
    let bind_address = argument(&args, "--bind")?
        .parse::<SocketAddr>()
        .map_err(|error| format!("RRS_RUNTIME_BIND:{error}"))?;
    let route_table = routes(&PathBuf::from(argument(&args, "--routes")?))?;
    let workers = optional_usize(&args, "--workers", 8)?;
    let frame_wait_ms = optional_usize(&args, "--frame-wait-ms", 1)?;
    let metrics_ms = optional_usize(&args, "--metrics-ms", 1_000)?;
    let entity_signer_key = derive_signer_key(runtime_seed, &entity_signer_label)
        .map_err(|error| format!("RRS_RUNTIME_ENTITY_SIGNER_KEY:{error}"))?;
    let local_entity_signer_id = bytes_hex(
        &address_of_private_key(&entity_signer_key)
            .ok_or_else(|| "RRS_RUNTIME_ENTITY_SIGNER_ADDRESS".to_string())?,
    );
    let primary_entity_key = RuntimeEntityKey::new(primary_entity_id, &local_entity_signer_id)
        .map_err(|error| format!("RRS_RUNTIME_PRIMARY_ENTITY_KEY:{error}"))?;

    if args.iter().any(|value| value == "--offline-ts-import") {
        return Err("RRS_RUNTIME_OFFLINE_TS_IMPORT_FORBIDDEN".into());
    }
    let genesis_path = PathBuf::from(argument(&args, "--genesis-config")?);
    let genesis = NativeGenesisConfig::read(genesis_path)?;
    genesis.validate_owner_labels(&entity_signer_label)?;
    let custody_config =
        xln_rscore_process::runtime_adapter::custody::custody_socket::CustodyConfig::from_environment()?
            .map(std::sync::Arc::new);
    let custody_owner = custody_config
        .as_ref()
        .map(|c| c.load())
        .transpose()?
        .flatten();
    let custody_owner_key = custody_owner
        .as_ref()
        .map(xln_rscore_process::runtime_adapter::custody::adoption::owner_key)
        .transpose()?;
    let mut adapter_history_config =
        xln_rscore_process::runtime_adapter::config::history_configuration(
            runtime_seed,
            &entity_signer_label,
            workers,
        );
    if let Some(owner) = custody_owner.as_ref() {
        xln_rscore_runtime::install_custody_key(
            &mut adapter_history_config.custody_import_keys,
            &owner.signer_id,
            owner.private_key,
        )?;
    }
    let mut ready = if native_store_is_pristine(&native_database)? {
        create_native_genesis_runtime_processor(
            native_database,
            genesis.clone(),
            runtime_seed,
            &runtime_signer_label,
            &entity_signer_label,
            workers,
            route_table,
        )?
    } else {
        restore_native_runtime_processor(
            native_database,
            runtime_seed,
            &runtime_signer_label,
            &entity_signer_label,
            workers,
            route_table,
            None,
            adapter_history_config.custody_import_keys.clone(),
        )?
    };
    validate_native_owner_inventory(
        &genesis,
        ready
            .processor
            .replica()
            .map_err(|error| format!("RRS_RUNTIME_GENESIS_INVENTORY:{error}"))?,
        runtime_seed,
        custody_owner_key.as_ref(),
    )?;
    let ingress = DirectRuntimeIngress::bind(DirectRuntimeIngressConfig::production(
        bind_address,
        runtime_seed,
        &runtime_signer_label,
    ))
    .map_err(|error| format!("RRS_RUNTIME_INGRESS:{error}"))?;
    let entity_encryption_public_key = {
        let replica = ready
            .processor
            .replica()
            .map_err(|error| format!("RRS_RUNTIME_ENTITY_KEY_REPLICA:{error}"))?;
        entity_slot(replica, &primary_entity_key)?
            .0
            .entity
            .entity_encryption_public_key
    };
    let (profile_routing_fee_ppm, profile_routing_base_fee) = ready
        .htlc_routing_fees
        .get(&primary_entity_key)
        .cloned()
        .ok_or_else(|| {
            format!(
                "RRS_RUNTIME_HTLC_FEE_OWNER_MISSING:{}",
                primary_entity_key.replica_id()
            )
        })?;
    let materializer = CanonicalEntityInfraMaterializer::with_inbound_htlc(
        xln_rscore_runtime::InboundHtlcInfrastructure {
            entity_encryption_public_key,
            entity_encryption_private_key,
            routing_fee_ppm: profile_routing_fee_ppm,
            routing_base_fee: profile_routing_base_fee.clone(),
        },
    )
    .map_err(|error| format!("RRS_RUNTIME_HTLC_INFRA:{error}"))?;
    let restore_micros = ready.restore_elapsed.as_micros();
    let restored_frames = ready.restored_wal_frames;
    ready
        .processor
        .configure_local_profiles(
            xln_rscore_runtime::signed_profile::ProfileTransportIdentity {
                runtime_id: ingress.runtime_id().to_owned(),
                runtime_encryption_public_key: ingress.encryption_public_key(),
                ws_url: format!("ws://{}/ws", ingress.local_address()),
            },
            ready.htlc_routing_fees.clone(),
            ingress.sessions(),
        )
        .map_err(|error| format!("RRS_RUNTIME_LOCAL_PROFILES:{error}"))?;
    let mut service = ResidentRuntimeService::new_with_j_submit_key(
        ready.processor,
        ingress,
        Box::new(materializer),
        entity_signer_key,
    )
    .map_err(|error| format!("RRS_RUNTIME_SERVICE:{error}"))?;
    if let Some(owner) = custody_owner {
        let started = Instant::now();
        while !service.delivery_ready() {
            if started.elapsed() > Duration::from_secs(60) {
                return Err("BRAINVAULT_STARTUP_CATCHUP_TIMEOUT".into());
            }
            service
                .process_next(Duration::from_millis(10))
                .map_err(|e| e.to_string())?;
        }
        xln_rscore_process::runtime_adapter::custody::adoption::adopt(
            &mut service,
            &mut adapter_history_config,
            owner,
        )?;
    }
    let (http_command_sender, http_commands) = runtime_http_command_channel();
    let http_state = RuntimeHttpState::with_commands(
        http_snapshot(
            &service,
            &primary_entity_key,
            &name,
            api_address,
            serde_json::json!({}),
        )?,
        http_command_sender,
    )?;
    let http_state = if secrets.managed()
        && name == "H1"
        && api_address.ip().is_loopback()
        && bind_address.ip().is_loopback()
    {
        http_state.with_managed_h1(
            primary_entity_id,
            account_heads::capture(&mut service, &primary_entity_key)?,
        )?
    } else {
        http_state
    };
    let runtime_id = service
        .processor()
        .replica()
        .map_err(|e| e.to_string())?
        .durable
        .runtime_id();
    let http_state = match secrets.adapter_auth(runtime_id)? {
        Some(config) => http_state.with_adapter(config),
        None => http_state,
    };
    let http_state = http_state.with_custody(custody_config);
    let http = RuntimeHttpServer::bind(api_address, http_state.clone())?;
    let restored = service
        .processor()
        .replica()
        .map_err(|error| format!("RRS_RUNTIME_FATAL:{error}"))?;
    let (restored_entity, _) = entity_slot(restored, &primary_entity_key)?;
    let min_frame_delay_ms = service
        .min_frame_delay_ms()
        .map_err(|error| format!("RRS_RUNTIME_FRAME_INTERVAL:{error}"))?;
    let mut announced_ready = service.delivery_ready();
    println!(
        concat!(
            "{{\"status\":\"{}\",\"runtimeId\":\"{}\",\"listen\":\"{}\",",
            "\"workers\":{},\"minFrameDelayMs\":{},\"height\":{},\"runtimeFrameHash\":\"{}\",",
            "\"accountsRoot\":\"{}\",\"restoredFrames\":{},",
            "\"restoreMicros\":{}}}"
        ),
        if announced_ready {
            "ready"
        } else {
            "j_catchup"
        },
        service.runtime_id(),
        service.local_address(),
        workers,
        min_frame_delay_ms,
        restored.state.height,
        digest_hex(&restored.durable.prev_frame_hash()),
        digest_hex(&restored_entity.accounts_root),
        restored_frames,
        restore_micros,
    );
    let wait = Duration::from_millis(
        u64::try_from(frame_wait_ms).map_err(|_| "RRS_RUNTIME_WAIT_OVERFLOW".to_string())?,
    );
    let mut metric_started = Instant::now();
    let mut frames = 0_u64;
    let mut previous_outputs = 0_usize;
    let mut previous_envelopes = 0_usize;
    let mut apply_micros = 0_u128;
    let mut projection_micros = 0_u128;
    let mut storage_micros = 0_u128;
    let mut publication_micros = 0_u128;
    let mut total_frames = 0_u64;
    let mut total_apply_micros = 0_u128;
    let mut total_projection_micros = 0_u128;
    let mut total_storage_micros = 0_u128;
    let mut total_publication_micros = 0_u128;
    let mut total_runtime_entity_inputs = 0_u64;
    // Cumulative frame-size histogram. The HLT diffs this at the economic
    // boundary, so worker-count A/B runs prove whether faster workers merely
    // seal more small Runtime frames. Buckets: 0, 1, 2..7, 8..31, 32..127,
    // 128..511, 512+ EntityInputs. Diagnostics only; never enters consensus.
    let mut runtime_entity_input_frame_buckets = [0_u64; 7];
    let mut total_account_inputs = 0_u64;
    let mut total_canonical_input_bytes = 0_u64;
    let mut total_entity_txs_selected = 0_u64;
    let mut entity_txs_pending = 0_u64;
    let mut total_projection_input_micros = 0_u128;
    let mut total_projection_machine_micros = 0_u128;
    let mut total_projection_meta_micros = 0_u128;
    let mut total_projection_context_micros = 0_u128;
    let mut total_projection_checkpoint_micros = 0_u128;
    let mut total_projection_encode_micros = 0_u128;
    let mut total_storage_prepare_validate_micros = 0_u128;
    let mut total_storage_batch_build_micros = 0_u128;
    let mut total_storage_db_write_sync_micros = 0_u128;
    let mut total_storage_directory_sync_micros = 0_u128;
    let mut total_storage_post_commit_micros = 0_u128;
    let mut total_barrier_wait_for_previous_commit_micros = 0_u128;
    let mut total_committer_busy_micros = 0_u128;
    let mut total_committer_idle_micros = 0_u128;
    let mut previous_runtime_entity_inputs = 0_u64;
    let mut previous_account_inputs = 0_u64;
    let mut previous_shard_work_items = Vec::<u64>::new();
    let mut previous_shard_fold_leaves = Vec::<u64>::new();
    let mut previous_shard_work_nanos = Vec::<u64>::new();
    let mut previous_shard_fold_nanos = Vec::<u64>::new();
    let mut previous_coordinator_wall_nanos = 0_u64;
    let mut previous_coordinator_fold_nanos = 0_u64;
    let mut previous_worker_work_sum_nanos = 0_u64;
    let mut previous_worker_barrier_wait_sum_nanos = 0_u64;
    let mut previous_workers_with_work = 0_u64;
    let mut previous_touched_shards = 0_u64;
    let mut total_accepted_payments = 0_u64;
    let mut total_completed_payments = 0_u64;
    let mut total_matched_swaps = 0_u64;
    let mut total_zero_fill_swap_cancels = 0_u64;
    let mut paybook_open = 0_u64;
    let mut last_completed_at_unix_micros = 0_u128;
    let mut last_accepted_at_unix_micros = 0_u128;
    let mut last_matched_at_unix_micros = 0_u128;
    let mut post_state_hash = format!("0x{}", "00".repeat(32));
    let mut latest_metrics = serde_json::json!({});
    loop {
        if http_state.quiescing() {
            drop(http);
            return Ok(());
        }
        let local_command = http_commands.try_recv().ok();
        let local_apply = (|| -> Result<_, String> {
            Ok(match local_command {
                Some(RuntimeHttpCommand::CrossJurisdictionState {
                    entity_id,
                    response,
                }) => {
                    match cross_state::read(&mut service, entity_id) {
                        Ok(value) => {
                            let _ = response.send(Ok(value));
                        }
                        Err(error) => {
                            let _ = response.send(Err(error.clone()));
                            return Err(error);
                        }
                    }
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::Adapter(work)) => {
                    let now = xln_rscore_process::runtime_adapter::transport::socket::now_ms()?;
                    let result = if work.authorized_until.is_some_and(|expiry| now >= expiry) {
                        Err("E_UNAUTHORIZED:capability expired in writer queue".into())
                    } else {
                        xln_rscore_process::runtime_adapter::dispatch::dispatch(
                            &mut service,
                            work.query,
                            &mut adapter_history_config,
                            &ready.htlc_routing_fees,
                        )
                    };
                    // A reducer/storage failure destroys the resident replica. Preserve
                    // its first cause here instead of continuing to a generic Poisoned.
                    let fatal = result
                        .as_ref()
                        .err()
                        .filter(|_| service.processor().replica().is_err())
                        .cloned();
                    let _ = work.reply.send(result);
                    if let Some(error) = fatal {
                        return Err(format!("RRS_RUNTIME_FATAL:{error}"));
                    }
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::AccountHeads {
                    counterparties,
                    response,
                }) => {
                    let result =
                        account_heads::read(&mut service, &primary_entity_key, counterparties);
                    let fatal = result
                        .as_ref()
                        .err()
                        .filter(|_| service.processor().replica().is_err())
                        .cloned();
                    let _ = response.send(result);
                    if let Some(error) = fatal {
                        return Err(format!("RRS_RUNTIME_FATAL:{error}"));
                    }
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::AccountStatus {
                    hub_entity_id,
                    hub_entity_id_text,
                    counterparty,
                    counterparty_text,
                    token_ids,
                    response,
                }) => {
                    let status = native_account_status(
                        &mut service,
                        hub_entity_id,
                        &hub_entity_id_text,
                        counterparty,
                        &counterparty_text,
                        token_ids,
                    );
                    let _ = response.send(status);
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::EntityProfile {
                    entity_id,
                    entity_id_text,
                    response,
                }) => {
                    let profile = {
                        let replica = service
                            .processor()
                            .replica()
                            .map_err(|error| format!("RRS_RUNTIME_PROFILE_REPLICA:{error}"))?;
                        let owner = profile_owner_key(
                            entity_id,
                            replica.state.e_replicas.keys(),
                            replica.e_replicas.keys(),
                        );
                        match owner {
                            Err(error) => Err(error),
                            Ok(None) => Ok(None),
                            Ok(Some(entity_key)) => {
                                profile_owner_fees(&ready.htlc_routing_fees, &entity_key)
                                    .and_then(|(fee_ppm, base_fee)| {
                                        native_profile(
                                            &mut service,
                                            &entity_key,
                                            *fee_ppm,
                                            base_fee,
                                        )
                                    })
                                    .and_then(|profile| {
                                        (profile.get("entityId").and_then(Value::as_str)
                                            == Some(entity_id_text.as_str()))
                                        .then_some(Some(profile))
                                        .ok_or_else(|| {
                                            format!("RRS_RUNTIME_PROFILE_IDENTITY:{entity_id_text}")
                                        })
                                    })
                            }
                        }
                    };
                    let _ = response.send(profile);
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::MarketCatalog {
                    hub_entity_id,
                    hub_entity_id_text,
                    response,
                }) => {
                    let catalog =
                        native_market_catalog(&service, hub_entity_id, &hub_entity_id_text);
                    let _ = response.send(catalog);
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::MarketSnapshots {
                    hub_entity_id,
                    hub_entity_id_text,
                    pair_ids,
                    depth,
                    response,
                }) => {
                    let snapshots = native_market_snapshots(
                        &service,
                        hub_entity_id,
                        &hub_entity_id_text,
                        &pair_ids,
                        depth,
                    );
                    let _ = response.send(snapshots);
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::LendingState { query, response }) => {
                    let value = (|| {
                        let replica = service
                            .processor()
                            .replica()
                            .map_err(|error| error.to_string())?;
                        let key =
                            RuntimeEntityKey::new(query.hub_entity_id, &local_entity_signer_id)
                                .map_err(|error| error.to_string())?;
                        let Some(state) = replica.state.e_replicas.get(&key) else {
                            return Ok(None);
                        };
                        let lending = state.entity.lending.clone();
                        let timestamp = state.entity.timestamp;
                        let ids = state
                            .entity
                            .known_accounts
                            .iter()
                            .map(|id| {
                                hex::decode(id.trim_start_matches("0x"))
                                    .map_err(|e| e.to_string())
                                    .and_then(|b| {
                                        b.try_into()
                                            .map(xln_rscore_batch::AccountId::from_bytes)
                                            .map_err(|_| "LENDING_ACCOUNT_ID".to_string())
                                    })
                            })
                            .collect::<Result<Vec<_>, _>>()?;
                        let rows = service
                            .read_account_views(
                                &key,
                                ids,
                                xln_rscore_engine::lending::project_lending_account,
                            )
                            .map_err(|e| e.to_string())?;
                        let mut accounts = std::collections::BTreeMap::new();
                        for (id, v) in rows {
                            accounts.insert(
                                format!("0x{}", hex::encode(id.as_bytes())),
                                xln_rscore_engine::lending::decode_lending_account_projection(&v)
                                    .map_err(|e| e.to_string())?,
                            );
                        }
                        xln_rscore_process::lending_http::lending_state_response(
                            lending.as_ref(),
                            &query,
                            timestamp,
                            &accounts,
                        )
                        .map(Some)
                    })();
                    let _ = response.send(value);
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::WalletSnapshotDomain {
                    entity_id,
                    response,
                }) => {
                    let result = service
                        .processor()
                        .replica()
                        .map_err(|error| error.to_string())
                        .and_then(|replica| native_entity_j(replica, entity_id))
                        .map(|row| Value::Object(row.clone()));
                    let _ = response.send(result);
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::StackManagerSigner {
                    signer_id,
                    response,
                }) => {
                    let result = service
                        .processor()
                        .operator_signer_material(signer_id.as_deref());
                    let _ = response.send(result);
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::Tokens { response }) => {
                    let tokens = native_market_tokens(&service);
                    let _ = response.send(tokens);
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::FaucetOffchain { request, response }) => {
                    if !service.delivery_ready() {
                        let _ = response.send(Ok((
                            503,
                            serde_json::json!({
                                "code": "RUNTIME_J_CATCHUP_PENDING",
                                "error": "Jurisdiction catch-up is still in progress",
                            }),
                        )));
                        return Ok(None);
                    }
                    let result = native_offchain_faucet(&mut service, request);
                    let _ = response.send(result);
                    return Ok(None);
                }
                Some(RuntimeHttpCommand::ApplyEntityInputs {
                    command_id,
                    entity_inputs,
                    committed,
                }) => {
                    if !service.delivery_ready() {
                        let _ = committed.send(Err("RRS_RUNTIME_J_CATCHUP_PENDING".into()));
                        return Ok(None);
                    }
                    if let Err(error) = service.admit_local_entity_inputs(&entity_inputs) {
                        let _ = committed.send(Err(error));
                        return Ok(None);
                    }
                    Some((command_id, entity_inputs, committed))
                }
                None => None,
            })
        })()?;
        let local_command_id = local_apply
            .as_ref()
            .map(|(command_id, _, _)| command_id.clone());
        let local_command_committed = local_apply
            .as_ref()
            .map(|(_, _, committed)| committed.clone());
        // Return the native writer failure to the waiting local controller
        // before dropping the reply channel and shutting down the HTTP loop.
        let local_failure = |error: xln_rscore_runtime::ResidentRuntimeServiceError| {
            let message = format!("RRS_RUNTIME_FATAL:{error}");
            if let Some(reply) = &local_command_committed {
                eprintln!("{message}");
                let _ = reply.send(Err("RRS_RUNTIME_WRITER_FAILED".to_string()));
            }
            message
        };
        let report = match local_apply {
            Some((_, entity_inputs, _)) => service.process_local_entity_inputs(entity_inputs),
            None => service.process_next(wait),
        }
        .map_err(&local_failure)?;
        if report.is_none()
            && let Some(command_id) = local_command_id.as_ref()
        {
            let error = format!("RRS_RUNTIME_LOCAL_COMMAND_IDLE:{command_id}");
            if let Some(committed) = local_command_committed {
                let _ = committed.send(Err(error));
            }
            continue;
        }
        if let Some(report) = report {
            if let Some(command_id) = local_command_id {
                // The commit for this frame may still be on the committer
                // thread; a local-command acknowledgement must name a durable
                // height, so drain the pipeline before replying.
                let height = report
                    .commitments
                    .as_ref()
                    .map(|commitments| commitments.height)
                    .ok_or_else(|| format!("RRS_RUNTIME_LOCAL_COMMAND_IDLE:{command_id}"))?;
                service.sync_committed().map_err(local_failure)?;
                let committed = local_command_committed
                    .ok_or_else(|| format!("RRS_RUNTIME_LOCAL_COMMAND_REPLY:{command_id}"))?;
                // The Runtime frame is already durable. HTTP delivery is a
                // best-effort process result and cannot roll back or poison it.
                let _ = committed.send(Ok(height));
            }
            frames = frames
                .checked_add(1)
                .ok_or_else(|| "RRS_RUNTIME_METRIC_OVERFLOW:frames".to_string())?;
            apply_micros = apply_micros.saturating_add(report.timings.apply.as_micros());
            projection_micros =
                projection_micros.saturating_add(report.timings.projection.as_micros());
            storage_micros = storage_micros.saturating_add(report.timings.storage.as_micros());
            publication_micros =
                publication_micros.saturating_add(report.timings.publication.as_micros());
            total_frames = total_frames.saturating_add(1);
            total_apply_micros =
                total_apply_micros.saturating_add(report.timings.apply.as_micros());
            total_projection_micros =
                total_projection_micros.saturating_add(report.timings.projection.as_micros());
            total_storage_micros =
                total_storage_micros.saturating_add(report.timings.storage.as_micros());
            total_publication_micros =
                total_publication_micros.saturating_add(report.timings.publication.as_micros());
            total_runtime_entity_inputs = total_runtime_entity_inputs.saturating_add(
                u64::try_from(report.runtime_entity_inputs)
                    .map_err(|_| "RRS_RUNTIME_METRIC_OVERFLOW:runtimeEntityInputs".to_string())?,
            );
            let frame_bucket = match report.runtime_entity_inputs {
                0 => 0,
                1 => 1,
                2..=7 => 2,
                8..=31 => 3,
                32..=127 => 4,
                128..=511 => 5,
                _ => 6,
            };
            runtime_entity_input_frame_buckets[frame_bucket] =
                runtime_entity_input_frame_buckets[frame_bucket].saturating_add(1);
            total_account_inputs = total_account_inputs.saturating_add(
                u64::try_from(report.account_inputs)
                    .map_err(|_| "RRS_RUNTIME_METRIC_OVERFLOW:accountInputs".to_string())?,
            );
            total_canonical_input_bytes = total_canonical_input_bytes.saturating_add(
                u64::try_from(report.canonical_input_bytes)
                    .map_err(|_| "RRS_RUNTIME_METRIC_OVERFLOW:canonicalInputBytes".to_string())?,
            );
            total_entity_txs_selected =
                total_entity_txs_selected
                    .saturating_add(u64::try_from(report.entity_txs_selected).map_err(|_| {
                        "RRS_RUNTIME_METRIC_OVERFLOW:entityTxsSelected".to_string()
                    })?);
            entity_txs_pending = u64::try_from(report.entity_txs_pending)
                .map_err(|_| "RRS_RUNTIME_METRIC_OVERFLOW:entityTxsPending".to_string())?;
            total_projection_input_micros = total_projection_input_micros
                .saturating_add(report.timings.projection_input.as_micros());
            total_projection_machine_micros = total_projection_machine_micros
                .saturating_add(report.timings.projection_machine.as_micros());
            total_projection_meta_micros = total_projection_meta_micros
                .saturating_add(report.timings.projection_meta.as_micros());
            total_projection_context_micros = total_projection_context_micros
                .saturating_add(report.timings.projection_context.as_micros());
            total_projection_checkpoint_micros = total_projection_checkpoint_micros
                .saturating_add(report.timings.projection_checkpoint.as_micros());
            total_projection_encode_micros = total_projection_encode_micros
                .saturating_add(report.timings.projection_encode.as_micros());
            total_storage_prepare_validate_micros = total_storage_prepare_validate_micros
                .saturating_add(report.timings.storage_prepare_validate.as_micros());
            total_storage_batch_build_micros = total_storage_batch_build_micros
                .saturating_add(report.timings.storage_batch_build.as_micros());
            total_storage_db_write_sync_micros = total_storage_db_write_sync_micros
                .saturating_add(report.timings.storage_db_write_sync.as_micros());
            total_storage_directory_sync_micros = total_storage_directory_sync_micros
                .saturating_add(report.timings.storage_directory_sync.as_micros());
            total_storage_post_commit_micros = total_storage_post_commit_micros
                .saturating_add(report.timings.storage_post_commit.as_micros());
            total_barrier_wait_for_previous_commit_micros =
                total_barrier_wait_for_previous_commit_micros
                    .saturating_add(report.timings.barrier_wait_for_previous_commit.as_micros());
            total_committer_busy_micros = total_committer_busy_micros
                .saturating_add(report.timings.committer_busy.as_micros());
            total_committer_idle_micros = total_committer_idle_micros
                .saturating_add(report.timings.committer_idle.as_micros());
            total_accepted_payments = total_accepted_payments
                .checked_add(
                    u64::try_from(report.accepted_payments)
                        .map_err(|_| "RRS_RUNTIME_METRIC_OVERFLOW:acceptedPayments".to_string())?,
                )
                .ok_or_else(|| "RRS_RUNTIME_METRIC_OVERFLOW:acceptedPayments".to_string())?;
            total_completed_payments = total_completed_payments
                .checked_add(
                    u64::try_from(report.completed_payments)
                        .map_err(|_| "RRS_RUNTIME_METRIC_OVERFLOW:completedPayments".to_string())?,
                )
                .ok_or_else(|| "RRS_RUNTIME_METRIC_OVERFLOW:completedPayments".to_string())?;
            total_matched_swaps = total_matched_swaps
                .checked_add(
                    u64::try_from(report.matched_swaps)
                        .map_err(|_| "RRS_RUNTIME_METRIC_OVERFLOW:matchedSwaps".to_string())?,
                )
                .ok_or_else(|| "RRS_RUNTIME_METRIC_OVERFLOW:matchedSwaps".to_string())?;
            total_zero_fill_swap_cancels =
                total_zero_fill_swap_cancels
                    .checked_add(u64::try_from(report.zero_fill_swap_cancels).map_err(|_| {
                        "RRS_RUNTIME_METRIC_OVERFLOW:zeroFillSwapCancels".to_string()
                    })?)
                    .ok_or_else(|| "RRS_RUNTIME_METRIC_OVERFLOW:zeroFillSwapCancels".to_string())?;
            if let Some(open) = report.paybook_open {
                paybook_open = u64::try_from(open)
                    .map_err(|_| "RRS_RUNTIME_METRIC_OVERFLOW:paybookOpen".to_string())?;
            }
            if report.completed_payments > 0 {
                last_completed_at_unix_micros = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|_| "RRS_RUNTIME_METRIC_CLOCK_BEFORE_EPOCH".to_string())?
                    .as_micros();
            }
            if report.accepted_payments > 0 {
                last_accepted_at_unix_micros = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|_| "RRS_RUNTIME_METRIC_CLOCK_BEFORE_EPOCH".to_string())?
                    .as_micros();
            }
            if report.matched_swaps > 0 {
                last_matched_at_unix_micros = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|_| "RRS_RUNTIME_METRIC_CLOCK_BEFORE_EPOCH".to_string())?
                    .as_micros();
            }
            if let Some(commitments) = report.commitments.as_ref() {
                post_state_hash = digest_hex(&commitments.post_state_hash);
            }
            http_state.publish(http_snapshot(
                &service,
                &primary_entity_key,
                &name,
                api_address,
                latest_metrics.clone(),
            )?)?;
        }
        if !announced_ready && service.delivery_ready() {
            let replica = service
                .processor()
                .replica()
                .map_err(|error| format!("RRS_RUNTIME_FATAL:{error}"))?;
            let (entity, _) = entity_slot(replica, &primary_entity_key)?;
            println!(
                "{}",
                serde_json::json!({
                    "status": "ready", "runtimeId": service.runtime_id(),
                    "listen": service.local_address().to_string(), "workers": workers,
                    "minFrameDelayMs": min_frame_delay_ms, "height": replica.state.height,
                    "runtimeFrameHash": digest_hex(&replica.durable.prev_frame_hash()),
                    "accountsRoot": digest_hex(&entity.accounts_root),
                    "restoredFrames": restored_frames, "restoreMicros": restore_micros,
                })
            );
            http_state.publish(http_snapshot(
                &service,
                &primary_entity_key,
                &name,
                api_address,
                latest_metrics.clone(),
            )?)?;
            announced_ready = true;
        }
        if metric_started.elapsed()
            >= Duration::from_millis(
                u64::try_from(metrics_ms)
                    .map_err(|_| "RRS_RUNTIME_METRICS_INTERVAL_OVERFLOW".to_string())?,
            )
        {
            let elapsed = metric_started.elapsed();
            // Capture before reading queues. Re-serving this snapshot over HTTP
            // must never imply that the counters were sampled again.
            let sampled_at_unix_micros = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| "RRS_RUNTIME_METRIC_CLOCK_BEFORE_EPOCH".to_string())?
                .as_micros();
            let ingress = service.ingress_metrics();
            let (backlog, retained_wal_bytes) = service
                .processor()
                .publication_backlog_and_retained_wal_bytes()
                .map_err(|error| format!("RRS_RUNTIME_STORAGE_HEAD:{error}"))?;
            let height = service
                .processor()
                .replica()
                .map_err(|error| format!("RRS_RUNTIME_FATAL:{error}"))?
                .state
                .height;
            let replica = service
                .processor()
                .replica()
                .map_err(|error| format!("RRS_RUNTIME_FATAL:{error}"))?;
            let (entity_state, entity_replica) = entity_slot(replica, &primary_entity_key)?;
            let paybook_fees_earned = entity_state.entity.paybook.fees_earned.to_string();
            let (
                orderbook_trade_count,
                open_book_orders,
                open_swap_offers,
                resolving_swap_offers,
                open_swap_offer_ids,
                open_swap_offer_ids_truncated,
            ) = match entity_state.entity.orderbook.as_ref() {
                Some(orderbook) => {
                    let trade_count = orderbook.books.values().try_fold(0_u64, |total, book| {
                        total.checked_add(book.trade_count).ok_or_else(|| {
                            "RRS_RUNTIME_METRIC_OVERFLOW:orderbookTradeCount".to_string()
                        })
                    })?;
                    let book_orders = orderbook.books.values().try_fold(0_u64, |total, book| {
                        let count = u64::try_from(book.orders.len()).map_err(|_| {
                            "RRS_RUNTIME_METRIC_OVERFLOW:openBookOrders".to_string()
                        })?;
                        total
                            .checked_add(count)
                            .ok_or_else(|| "RRS_RUNTIME_METRIC_OVERFLOW:openBookOrders".to_string())
                    })?;
                    let offer_count = orderbook.offers.len();
                    (
                        trade_count,
                        book_orders,
                        u64::try_from(offer_count).map_err(|_| {
                            "RRS_RUNTIME_METRIC_OVERFLOW:openSwapOffers".to_string()
                        })?,
                        u64::try_from(orderbook.resolving_offers.len()).map_err(|_| {
                            "RRS_RUNTIME_METRIC_OVERFLOW:resolvingSwapOffers".to_string()
                        })?,
                        orderbook
                            .offers
                            .values()
                            .take(256)
                            .map(|offer| offer.offer_id.clone())
                            .collect::<Vec<_>>(),
                        offer_count > 256,
                    )
                }
                None => (0, 0, 0, 0, Vec::new(), false),
            };
            let shard_metrics = entity_replica.accounts.account_shard_metrics();
            if previous_shard_work_items.len() != shard_metrics.len() {
                previous_shard_work_items.resize(shard_metrics.len(), 0);
                previous_shard_fold_leaves.resize(shard_metrics.len(), 0);
                previous_shard_work_nanos.resize(shard_metrics.len(), 0);
                previous_shard_fold_nanos.resize(shard_metrics.len(), 0);
            }
            let mut worker_items = vec![0_u64; entity_replica.accounts.worker_count()];
            let mut worker_nanos = vec![0_u64; entity_replica.accounts.worker_count()];
            let mut worker_fold_leaves = vec![0_u64; entity_replica.accounts.worker_count()];
            let mut worker_fold_nanos = vec![0_u64; entity_replica.accounts.worker_count()];
            let mut window_worker_items = vec![0_u64; entity_replica.accounts.worker_count()];
            let mut window_worker_nanos = vec![0_u64; entity_replica.accounts.worker_count()];
            let mut active_shards = 0_u64;
            for (index, metric) in shard_metrics.into_iter().enumerate() {
                let worker = usize::from(metric.worker);
                let work_items = metric
                    .work_items
                    .saturating_sub(previous_shard_work_items[index]);
                let fold_leaves = metric
                    .fold_leaves
                    .saturating_sub(previous_shard_fold_leaves[index]);
                let work_nanos = metric
                    .work_nanos
                    .saturating_sub(previous_shard_work_nanos[index]);
                let fold_nanos = metric
                    .fold_nanos
                    .saturating_sub(previous_shard_fold_nanos[index]);
                worker_items[worker] = worker_items[worker].saturating_add(metric.work_items);
                worker_nanos[worker] = worker_nanos[worker]
                    .saturating_add(metric.work_nanos)
                    .saturating_add(metric.fold_nanos);
                worker_fold_leaves[worker] =
                    worker_fold_leaves[worker].saturating_add(metric.fold_leaves);
                worker_fold_nanos[worker] =
                    worker_fold_nanos[worker].saturating_add(metric.fold_nanos);
                window_worker_items[worker] =
                    window_worker_items[worker].saturating_add(work_items);
                window_worker_nanos[worker] = window_worker_nanos[worker]
                    .saturating_add(work_nanos)
                    .saturating_add(fold_nanos);
                active_shards =
                    active_shards.saturating_add(u64::from(work_items > 0 || fold_leaves > 0));
                previous_shard_work_items[index] = metric.work_items;
                previous_shard_fold_leaves[index] = metric.fold_leaves;
                previous_shard_work_nanos[index] = metric.work_nanos;
                previous_shard_fold_nanos[index] = metric.fold_nanos;
            }
            let phase_metrics = entity_replica.accounts.account_phase_metrics();
            let (entity_worker_items, entity_worker_nanos) =
                entity_replica.accounts.entity_worker_metrics();
            let entity_worker_items = entity_worker_items.to_vec();
            let entity_worker_nanos = entity_worker_nanos.to_vec();
            let account_coordinator_wall_nanos = phase_metrics
                .iter()
                .map(|metric| metric.coordinator_wall_nanos)
                .sum::<u64>();
            let account_coordinator_pre_dispatch_nanos = phase_metrics
                .iter()
                .map(|metric| metric.coordinator_pre_dispatch_nanos)
                .sum::<u64>();
            let account_run_lanes_wall_nanos = phase_metrics
                .iter()
                .map(|metric| metric.run_lanes_wall_nanos)
                .sum::<u64>();
            let account_coordinator_post_join_nanos = phase_metrics
                .iter()
                .map(|metric| metric.coordinator_post_join_nanos)
                .sum::<u64>();
            let account_coordinator_fold_nanos = phase_metrics
                .iter()
                .map(|metric| metric.coordinator_fold_nanos)
                .sum::<u64>();
            let account_worker_work_max_nanos = phase_metrics
                .iter()
                .map(|metric| metric.worker_work_max_nanos)
                .max()
                .unwrap_or(0);
            let account_worker_work_sum_nanos = phase_metrics
                .iter()
                .map(|metric| metric.worker_work_sum_nanos)
                .sum::<u64>();
            let account_worker_critical_path_nanos = phase_metrics
                .iter()
                .map(|metric| metric.worker_critical_path_nanos)
                .sum::<u64>();
            let account_worker_phase_span_nanos = phase_metrics
                .iter()
                .map(|metric| metric.worker_phase_span_nanos)
                .sum::<u64>();
            let account_coordinator_dispatch_join_nanos = phase_metrics
                .iter()
                .map(|metric| metric.coordinator_dispatch_join_nanos)
                .sum::<u64>();
            let account_worker_barrier_wait_max_nanos = phase_metrics
                .iter()
                .map(|metric| metric.worker_barrier_wait_max_nanos)
                .max()
                .unwrap_or(0);
            let account_worker_barrier_wait_sum_nanos = phase_metrics
                .iter()
                .map(|metric| metric.worker_barrier_wait_sum_nanos)
                .sum::<u64>();
            let total_account_workers_with_work = phase_metrics
                .iter()
                .map(|metric| metric.workers_with_work)
                .sum::<u64>();
            let total_account_touched_shards = phase_metrics
                .iter()
                .map(|metric| metric.touched_shards)
                .sum::<u64>();
            let window_runtime_entity_inputs =
                total_runtime_entity_inputs.saturating_sub(previous_runtime_entity_inputs);
            let window_account_inputs =
                total_account_inputs.saturating_sub(previous_account_inputs);
            let window_coordinator_wall_nanos =
                account_coordinator_wall_nanos.saturating_sub(previous_coordinator_wall_nanos);
            let window_coordinator_fold_nanos =
                account_coordinator_fold_nanos.saturating_sub(previous_coordinator_fold_nanos);
            let window_worker_work_sum_nanos =
                account_worker_work_sum_nanos.saturating_sub(previous_worker_work_sum_nanos);
            let window_worker_barrier_wait_sum_nanos = account_worker_barrier_wait_sum_nanos
                .saturating_sub(previous_worker_barrier_wait_sum_nanos);
            let window_workers_with_work =
                total_account_workers_with_work.saturating_sub(previous_workers_with_work);
            let window_touched_shards =
                total_account_touched_shards.saturating_sub(previous_touched_shards);
            // Keep the groups small. One giant json! expansion exceeds the
            // compiler recursion limit and makes telemetry affect the build.
            let mut metric_object = Map::new();
            extend_json_object(
                &mut metric_object,
                serde_json::json!({
                    "status": "metrics",
                    "sampledAtUnixMicros": sampled_at_unix_micros,
                    "windowMs": elapsed.as_millis(),
                    "height": height,
                    "frames": frames,
                    "acceptedBatches": ingress.accepted_batches,
                    "acceptedEntityInputs": ingress.accepted_entity_inputs,
                    "pendingBatches": ingress.pending_batches,
                    "pendingBatchesHighWater": ingress.pending_batches_high_water,
                    "backpressureEvents": ingress.backpressure_events,
                    "backpressureWaitMicros": ingress.backpressure_wait_micros,
                    "backpressureWaitMaxMicros": ingress.backpressure_wait_max_micros,
                    "acceptedConnections": ingress.accepted_connections,
                    "authenticatedSessions": ingress.authenticated_sessions,
                    "rejectedSessions": ingress.rejected_sessions,
                    "openSessions": ingress.open_sessions,
                    "lastSessionError": service.last_session_error(),
                    "queueRejections": ingress.queue_rejections,
                    "outputsPublished": backlog.total_rows_published - previous_outputs,
                    "envelopesPublished": backlog.total_envelopes_published - previous_envelopes,
                    "outboxTargetsPending": backlog.targets,
                    "outboxRowsPending": backlog.rows,
                    "outboxBytesPending": backlog.bytes,
                    "outboxFailures": backlog.failures.len(),
                    "retainedWalBytes": retained_wal_bytes,
                    "acceptedPayments": total_accepted_payments,
                    "completedPayments": total_completed_payments,
                    "matchedSwaps": total_matched_swaps,
                    "zeroFillSwapCancels": total_zero_fill_swap_cancels,
                    "paybookOpen": paybook_open,
                    "orderbookTradeCount": orderbook_trade_count,
                    "openBookOrders": open_book_orders,
                    "openSwapOffers": open_swap_offers,
                    "resolvingSwapOffers": resolving_swap_offers,
                    "openSwapOfferIds": open_swap_offer_ids,
                    "openSwapOfferIdsTruncated": open_swap_offer_ids_truncated,
                    "lastCompletedAtUnixMicros": last_completed_at_unix_micros,
                    "lastAcceptedAtUnixMicros": last_accepted_at_unix_micros,
                    "lastMatchedAtUnixMicros": last_matched_at_unix_micros,
                    "postStateHash": post_state_hash,
                    "paybookFeesEarned": paybook_fees_earned,
                }),
                "runtime",
            )?;
            extend_json_object(
                &mut metric_object,
                serde_json::json!({
                    "applyMicros": apply_micros,
                    "projectionMicros": projection_micros,
                    "storageMicros": storage_micros,
                    "publicationMicros": publication_micros,
                    "totalFrames": total_frames,
                    "totalOutputsPublished": backlog.total_rows_published,
                    "totalEnvelopesPublished": backlog.total_envelopes_published,
                    "totalApplyMicros": total_apply_micros,
                    "totalProjectionMicros": total_projection_micros,
                    "totalStorageMicros": total_storage_micros,
                    "totalPublicationMicros": total_publication_micros,
                }),
                "phases",
            )?;
            extend_json_object(
                &mut metric_object,
                serde_json::json!({
                    "totalRuntimeEntityInputs": total_runtime_entity_inputs,
                    "runtimeEntityInputFrameBuckets": runtime_entity_input_frame_buckets,
                    "totalAccountInputs": total_account_inputs,
                    "totalCanonicalInputBytes": total_canonical_input_bytes,
                    "totalEntityTxsSelected": total_entity_txs_selected,
                    "entityTxsPending": entity_txs_pending,
                    "totalProjectionInputMicros": total_projection_input_micros,
                    "totalProjectionMachineMicros": total_projection_machine_micros,
                    "totalProjectionMetaMicros": total_projection_meta_micros,
                    "totalProjectionContextMicros": total_projection_context_micros,
                    "totalProjectionCheckpointMicros": total_projection_checkpoint_micros,
                    "totalProjectionEncodeMicros": total_projection_encode_micros,
                }),
                "projectionDetail",
            )?;
            extend_json_object(
                &mut metric_object,
                serde_json::json!({
                    "totalStoragePrepareValidateMicros": total_storage_prepare_validate_micros,
                    "totalStorageBatchBuildMicros": total_storage_batch_build_micros,
                    "totalStorageDbWriteSyncMicros": total_storage_db_write_sync_micros,
                    "totalStorageDirectorySyncMicros": total_storage_directory_sync_micros,
                    "totalStoragePostCommitMicros": total_storage_post_commit_micros,
                    "totalBarrierWaitForPreviousCommitMicros": total_barrier_wait_for_previous_commit_micros,
                    "totalCommitterBusyMicros": total_committer_busy_micros,
                    "totalCommitterIdleMicros": total_committer_idle_micros,
                }),
                "storageDetail",
            )?;
            extend_json_object(
                &mut metric_object,
                serde_json::json!({
                    "accountCoordinatorPreDispatchMicros": account_coordinator_pre_dispatch_nanos / 1_000,
                    "accountRunLanesWallMicros": account_run_lanes_wall_nanos / 1_000,
                    "accountCoordinatorPostJoinMicros": account_coordinator_post_join_nanos / 1_000,
                }),
                "accountPhaseTiming",
            )?;
            let account_phase_metrics = phase_metrics
                .iter()
                .map(account_phase_metric_value)
                .collect::<Result<Vec<_>, _>>()?;
            extend_json_object(
                &mut metric_object,
                serde_json::json!({
                    "accountCoordinatorWallMicros": account_coordinator_wall_nanos / 1_000,
                    "accountCoordinatorFoldMicros": account_coordinator_fold_nanos / 1_000,
                    "accountWorkerWorkSumMicros": account_worker_work_sum_nanos / 1_000,
                    "accountWorkerWorkMaxMicros": account_worker_work_max_nanos / 1_000,
                    "accountWorkerCriticalPathMicros": account_worker_critical_path_nanos / 1_000,
                    "accountWorkerPhaseSpanMicros": account_worker_phase_span_nanos / 1_000,
                    "accountCoordinatorDispatchJoinMicros": account_coordinator_dispatch_join_nanos / 1_000,
                    "accountWorkerBarrierWaitSumMicros": account_worker_barrier_wait_sum_nanos / 1_000,
                    "accountWorkerBarrierWaitMaxMicros": account_worker_barrier_wait_max_nanos / 1_000,
                    "accountWorkersWithWork": total_account_workers_with_work,
                    "accountTouchedShards": total_account_touched_shards,
                    "activeShards": active_shards,
                    "workerItems": worker_items,
                    "workerNanos": worker_nanos,
                    "workerFoldLeaves": worker_fold_leaves,
                    "workerFoldNanos": worker_fold_nanos,
                    "entityWorkerItems": entity_worker_items,
                    "entityWorkerNanos": entity_worker_nanos,
                    "accountPhaseMetrics": account_phase_metrics,
                    "windowRuntimeEntityInputs": window_runtime_entity_inputs,
                    "windowAccountInputs": window_account_inputs,
                    "windowCoordinatorWallMicros": window_coordinator_wall_nanos / 1_000,
                    "windowCoordinatorFoldMicros": window_coordinator_fold_nanos / 1_000,
                    "windowWorkerWorkSumMicros": window_worker_work_sum_nanos / 1_000,
                    "windowWorkerBarrierWaitSumMicros": window_worker_barrier_wait_sum_nanos / 1_000,
                }),
                "accountWorkers",
            )?;
            if std::env::var("XLN_RSCORE_PROFILE_ENTITY").as_deref() == Ok("1") {
                eprintln!(
                    "RSCORE_RUNTIME_WINDOW frames={frames} apply={apply_micros} projection={projection_micros} storage={storage_micros} publication={publication_micros} runtimeEntityInputs={window_runtime_entity_inputs} accountInputs={window_account_inputs} coordinatorWall={} coordinatorFold={} workerWorkSum={} barrierWaitSum={} busyWorkers={window_workers_with_work} touchedShards={window_touched_shards} activeShards={active_shards} workerItems={window_worker_items:?} workerNanos={window_worker_nanos:?}",
                    window_coordinator_wall_nanos / 1_000,
                    window_coordinator_fold_nanos / 1_000,
                    window_worker_work_sum_nanos / 1_000,
                    window_worker_barrier_wait_sum_nanos / 1_000,
                );
            }
            latest_metrics = Value::Object(metric_object);
            println!("{latest_metrics}");
            http_state.publish(http_snapshot(
                &service,
                &primary_entity_key,
                &name,
                api_address,
                latest_metrics.clone(),
            )?)?;
            metric_started = Instant::now();
            frames = 0;
            previous_outputs = backlog.total_rows_published;
            previous_envelopes = backlog.total_envelopes_published;
            apply_micros = 0;
            projection_micros = 0;
            storage_micros = 0;
            publication_micros = 0;
            previous_runtime_entity_inputs = total_runtime_entity_inputs;
            previous_account_inputs = total_account_inputs;
            previous_coordinator_wall_nanos = account_coordinator_wall_nanos;
            previous_coordinator_fold_nanos = account_coordinator_fold_nanos;
            previous_worker_work_sum_nanos = account_worker_work_sum_nanos;
            previous_worker_barrier_wait_sum_nanos = account_worker_barrier_wait_sum_nanos;
            previous_workers_with_work = total_account_workers_with_work;
            previous_touched_shards = total_account_touched_shards;
        }
    }
}

#[cfg(test)]
mod profile_owner_tests {
    use super::*;

    #[test]
    fn faucet_memo_uses_usd_reference_base_fee() {
        let row = |asset: &str, token_id: u32, fill: &str| {
            CanonicalValue::Object(vec![
                ("asset".into(), CanonicalValue::String(asset.into())),
                (
                    "tokenId".into(),
                    CanonicalValue::Number(xln_rscore_protocol::CanonicalNumber::from_u32(
                        token_id,
                    )),
                ),
                (
                    "address".into(),
                    CanonicalValue::String(format!("0x{}", fill.repeat(20))),
                ),
            ])
        };
        let jurisdiction = CanonicalValue::Object(vec![(
            "usdReferenceTokens".into(),
            CanonicalValue::Array(vec![
                row("USDC", 1, "11"),
                row("WETH", 2, "22"),
                row("USDT", 3, "33"),
                row("TRX", 4, "44"),
                row("SUN", 5, "55"),
            ]),
        )]);
        for (token, fee) in [
            (1, "100000"),
            (2, "40000000000000"),
            (3, "100000"),
            (4, "833333"),
            (5, "5000000000000000000"),
        ] {
            assert_eq!(
                faucet_policy_description(None, Some(&jurisdiction), token).unwrap(),
                format!("rebalance-policy:reason=faucet-offchain;v=1;base={fee};liq=1;gas=0")
            );
        }
        assert_eq!(
            faucet_policy_description(None, Some(&jurisdiction), 999).unwrap_err(),
            "TOKEN_USD_RATE_UNAVAILABLE:999"
        );
        assert_eq!(
            faucet_policy_description(None, None, 1).unwrap_err(),
            "TOKEN_USD_RATE_UNAVAILABLE:1"
        );
    }

    #[test]
    fn r7_sibling_profile_uses_its_resident_signer_and_rejects_ambiguous_authority() {
        let primary = RuntimeEntityKey::new(
            parse_hex32(
                "0x3178d9719ba28262c522a1a7d06019d446e86dc4f5ab8c21201cdb0b7eb57761",
                "test",
            )
            .unwrap(),
            "0x83dd36ca656d1fffd5d4eeef5dfc2931f1fa3977",
        )
        .unwrap();
        let sibling = RuntimeEntityKey::new(
            parse_hex32(
                "0x7093aaaa4f5fcf1b82fe3fb5254ead0af4bb453a7b4982bbefc94c75596d6ba0",
                "test",
            )
            .unwrap(),
            "0x9e12787132c20677da461cc419ecf3ca138691f6",
        )
        .unwrap();
        let fees = std::collections::BTreeMap::from([
            (primary.clone(), (1000, num_bigint::BigInt::from(1))),
            (sibling.clone(), (2500, num_bigint::BigInt::from(7))),
        ]);
        assert_eq!(
            profile_owner_fees(&fees, &sibling).unwrap(),
            &(2500, num_bigint::BigInt::from(7))
        );
        assert!(
            profile_owner_fees(&std::collections::BTreeMap::new(), &sibling)
                .unwrap_err()
                .contains("FEE_OWNER_MISSING")
        );
        let keys = [&primary, &sibling];
        assert_eq!(
            profile_owner_key(sibling.entity_id, keys, keys).unwrap(),
            Some(sibling.clone())
        );
        assert_eq!(
            profile_owner_key(primary.entity_id, keys, keys).unwrap(),
            Some(primary.clone())
        );
        assert_eq!(profile_owner_key([0xff; 32], keys, keys).unwrap(), None);
        assert!(
            profile_owner_key(sibling.entity_id, keys, [&primary])
                .unwrap_err()
                .contains("SLOT_DIVERGED")
        );
        let conflicting = RuntimeEntityKey::new(sibling.entity_id, &primary.signer_id).unwrap();
        let ambiguous = [&sibling, &conflicting];
        assert!(
            profile_owner_key(sibling.entity_id, ambiguous, ambiguous)
                .unwrap_err()
                .contains("OWNER_AMBIGUOUS")
        );
    }
}
