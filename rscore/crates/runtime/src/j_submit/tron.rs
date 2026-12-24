//! Native TriggerSmartContract signing. The node supplies only a TAPOS head;
//! owner, contract, calldata and fee are constructed locally before signing.
use super::{Address, JSubmitError, Word};
use crate::j_watcher::JsonRpc;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use xln_rscore_crypto::{address_of_private_key, sign_digest};

fn uint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 128 {
        out.push((value as u8 & 127) | 128);
        value >>= 7;
    }
    out.push(value as u8);
}
fn number(out: &mut Vec<u8>, field: u64, value: u64) {
    uint(out, field << 3);
    uint(out, value);
}
fn bytes(out: &mut Vec<u8>, field: u64, value: &[u8]) {
    uint(out, (field << 3) | 2);
    uint(out, value.len() as u64);
    out.extend_from_slice(value);
}
fn address(value: &Address) -> Vec<u8> {
    let mut out = vec![0x41];
    out.extend_from_slice(value);
    out
}
fn call(rpc: &dyn JsonRpc, method: &str, value: Value) -> Result<Value, JSubmitError> {
    rpc.tron_call(method, value)
        .map_err(|e| JSubmitError::Rpc(e.to_string()))
}

pub(crate) fn sign_call(
    head: &Value,
    to: &Address,
    data: &[u8],
    fee: u64,
    key: &Word,
) -> Result<(Vec<u8>, Word), JSubmitError> {
    let fail = || JSubmitError::Transaction("tron-head");
    let height = head
        .pointer("/block_header/raw_data/number")
        .and_then(Value::as_u64)
        .ok_or_else(fail)?;
    let timestamp = head
        .pointer("/block_header/raw_data/timestamp")
        .and_then(Value::as_u64)
        .filter(|v| *v > 0 && *v <= i64::MAX as u64 - 60_000)
        .ok_or_else(fail)?;
    let block = head
        .get("blockID")
        .and_then(Value::as_str)
        .and_then(|v| hex::decode(v).ok())
        .filter(|v| v.len() == 32)
        .ok_or_else(fail)?;
    if block[..8] != height.to_be_bytes() || fee == 0 || fee > 15_000_000_000 || data.len() < 4 {
        return Err(JSubmitError::Transaction("tron-call"));
    }
    let owner = address_of_private_key(key).ok_or(JSubmitError::Transaction("operator-key"))?;
    let mut trigger = Vec::new();
    bytes(&mut trigger, 1, &address(&owner));
    bytes(&mut trigger, 2, &address(to));
    bytes(&mut trigger, 4, data);
    let mut any = Vec::new();
    bytes(
        &mut any,
        1,
        b"type.googleapis.com/protocol.TriggerSmartContract",
    );
    bytes(&mut any, 2, &trigger);
    let mut contract = Vec::new();
    number(&mut contract, 1, 31);
    bytes(&mut contract, 2, &any);
    let mut raw = Vec::new();
    bytes(&mut raw, 1, &height.to_be_bytes()[6..]);
    bytes(&mut raw, 4, &block[8..16]);
    number(&mut raw, 8, timestamp + 60_000);
    bytes(&mut raw, 11, &contract);
    number(&mut raw, 14, timestamp);
    number(&mut raw, 18, fee);
    let hash: Word = Sha256::digest(&raw).into();
    let mut signature = sign_digest(key, &hash).ok_or(JSubmitError::Transaction("sign"))?;
    // TronWeb wire signatures use the legacy 27/28 recovery byte.
    signature[64] += 27;
    let mut signed = Vec::new();
    bytes(&mut signed, 1, &raw);
    bytes(&mut signed, 2, &signature);
    Ok((signed, hash))
}

/// Owner, contract, fee limit, times and signature around the calldata, and the 64 bytes that TRON adds for the result.
const CALL_ENVELOPE_BYTES: u64 = 350;
const SUN_PER_TRX: u128 = 1_000_000;

struct Prices {
    energy: u64,
    bandwidth: u64,
}

/// The node leaves out every field that is zero.
fn field(answer: &Value, name: &str) -> u64 {
    answer.get(name).and_then(Value::as_u64).unwrap_or(0)
}
fn left(resources: &Value, limit: &str, used: &str) -> u64 {
    field(resources, limit).saturating_sub(field(resources, used))
}

/// The TRX that one contract call takes from its signer. Staked energy is used up first and the rest is bought.
/// Bandwidth is bought for the whole transaction unless the staked or the free one covers all of it.
/// Parity target: core/jurisdiction/adapter/operations/tron-call-cost.ts tronCallCostSun.
fn call_cost(energy: u64, calldata_bytes: u64, resources: &Value, prices: &Prices) -> u128 {
    let bytes = calldata_bytes + CALL_ENVELOPE_BYTES;
    let bought = energy.saturating_sub(left(resources, "EnergyLimit", "EnergyUsed"));
    let is_carried = left(resources, "NetLimit", "NetUsed") >= bytes
        || left(resources, "freeNetLimit", "freeNetUsed") >= bytes;
    let bandwidth = if is_carried {
        0
    } else {
        u128::from(bytes) * u128::from(prices.bandwidth)
    };
    // A node may answer any number, and none may stop the Runtime.
    (u128::from(bought) * u128::from(prices.energy)).saturating_add(bandwidth)
}

/// The energy that the deployer of a contract pays when somebody else calls it: the share that it chose, as far as its
/// stake and its limit for one call reach. The caller pays the rest.
/// Parity target: core/jurisdiction/adapter/operations/tron-call-cost.ts tronSponsoredEnergy.
fn sponsored_energy(
    rpc: &dyn JsonRpc,
    owner: &Address,
    to: &Address,
    energy: u64,
) -> Result<u64, JSubmitError> {
    let contract = hex::encode(address(to));
    let terms = call(rpc, "getcontract", json!({"value":contract}))?;
    let share = 100u64.saturating_sub(field(&terms, "consume_user_resource_percent"));
    let caller = hex::encode(address(owner));
    let deployer = match terms.get("origin_address").and_then(Value::as_str) {
        Some(deployer) if share > 0 && deployer != caller => deployer,
        // The deployer pays for its own calls like everybody else.
        _ => return Ok(0),
    };
    let resources = call(rpc, "getaccountresource", json!({"address":deployer}))?;
    let part = energy / 100 * share + energy % 100 * share / 100;
    let limit = field(&terms, "origin_energy_limit");
    let staked = left(&resources, "EnergyLimit", "EnergyUsed");
    Ok(part.min(limit).min(staked))
}

/// TRON mines a call that its signer cannot pay, takes all the TRX of the signer and changes nothing. So nothing is
/// signed until the TRX is there, and the caller asks again later.
fn assert_can_pay(
    rpc: &dyn JsonRpc,
    owner: &Address,
    to: &Address,
    energy: u64,
    data: &[u8],
    prices: &Prices,
) -> Result<(), JSubmitError> {
    let resources = call(
        rpc,
        "getaccountresource",
        json!({"address":hex::encode(address(owner))}),
    )?;
    let answer = rpc
        .call(
            "eth_getBalance",
            json!([format!("0x{}", hex::encode(owner)), "latest"]),
        )
        .map_err(|e| JSubmitError::Rpc(e.to_string()))?;
    let balance = answer
        .as_str()
        .and_then(|text| text.strip_prefix("0x"))
        .and_then(|digits| u128::from_str_radix(digits, 16).ok())
        .ok_or_else(|| JSubmitError::Rpc(format!("tron-balance:{answer}")))?;
    let cost = |paid_energy: u64| call_cost(paid_energy, data.len() as u64, &resources, prices);
    if balance >= cost(energy) {
        return Ok(());
    }
    // Only a signer that cannot pay everything has to know what the deployer pays.
    let needed = cost(energy - sponsored_energy(rpc, owner, to, energy)?);
    if balance < needed {
        return Err(JSubmitError::Rpc(format!(
            "Not enough TRX for the network fee: {} TRX needed, {} TRX in the wallet. \
             Nothing was sent and your money is safe. Add TRX to the wallet that signs.",
            needed.div_ceil(SUN_PER_TRX),
            balance / SUN_PER_TRX
        )));
    }
    Ok(())
}

pub(super) fn prepare(
    rpc: &dyn JsonRpc,
    to: &Address,
    data: &[u8],
    key: &Word,
    headroom: u32,
) -> Result<String, JSubmitError> {
    let owner = address_of_private_key(key).ok_or(JSubmitError::Transaction("operator-key"))?;
    let estimate = call(
        rpc,
        "estimateenergy",
        json!({"owner_address":hex::encode(address(&owner)), "contract_address":hex::encode(address(to)), "data":hex::encode(data), "visible":false}),
    )?;
    if estimate.pointer("/result/result").and_then(Value::as_bool) != Some(true) {
        return Err(JSubmitError::Rpc(format!(
            "tron-energy-estimate:{estimate}"
        )));
    }
    let energy = estimate
        .get("energy_required")
        .and_then(Value::as_u64)
        .filter(|v| *v > 0)
        .ok_or_else(|| JSubmitError::Rpc(format!("tron-energy:{estimate}")))?;
    let parameters = call(rpc, "getchainparameters", json!({}))?;
    let price = |key: &str| {
        parameters
            .get("chainParameter")
            .and_then(Value::as_array)
            .and_then(|rows| {
                rows.iter()
                    .find(|r| r.get("key").and_then(Value::as_str) == Some(key))
            })
            .and_then(|r| r.get("value"))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    };
    let prices = Prices {
        energy: price("getEnergyFee"),
        bandwidth: price("getTransactionFee"),
    };
    // A node that answers without a price is asked again, like one that does not answer.
    if prices.energy == 0 {
        return Err(JSubmitError::Rpc("tron-energy-price".into()));
    }
    assert_can_pay(rpc, &owner, to, energy, data, &prices)?;
    let fee = super::calldata::call_gas_limit(data, energy.into(), headroom, None)?
        .checked_mul(prices.energy.into())
        .filter(|fee| *fee <= u64::MAX.into())
        .ok_or(JSubmitError::Transaction("tron-fee-overflow"))?
        .as_u64();
    let head = call(rpc, "getnowblock", json!({}))?;
    super::native_expiry::bind_rpc_header(rpc, &head)?;
    let (signed, _) = sign_call(&head, to, data, fee, key)?;
    Ok(format!("0x{}", hex::encode(signed)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::j_watcher::JWatcherError;
    struct Node {
        balance_sun: u64,
        resources: Value,
        contract: Value,
    }
    impl JsonRpc for Node {
        fn tron_call(&self, method: &str, _: Value) -> Result<Value, JWatcherError> {
            Ok(match method {
                "estimateenergy" => json!({"result":{"result":true},"energy_required":600_000}),
                "getchainparameters" => json!({"chainParameter":[
                    {"key":"getEnergyFee","value":100}, {"key":"getTransactionFee","value":1000}
                ]}),
                "getaccountresource" => self.resources.clone(),
                "getcontract" => self.contract.clone(),
                // Signing starts with the head, so this answer shows that the payer was accepted.
                "getnowblock" => return Err(JWatcherError::Rpc("signing started".into())),
                _ => panic!("unexpected TRON call {method}"),
            })
        }
        fn call(&self, method: &str, _: Value) -> Result<Value, JWatcherError> {
            assert_eq!(method, "eth_getBalance");
            Ok(json!(format!("0x{:x}", self.balance_sun)))
        }
    }

    #[test]
    fn a_signer_that_cannot_pay_the_fee_signs_nothing_and_is_asked_again() {
        let prepared_for = |balance_sun: u64, resources: Value, caller_percent: u64| {
            let node = Node {
                balance_sun,
                resources,
                contract: json!({
                    "origin_address": format!("41{}", "44".repeat(20)),
                    "origin_energy_limit": 300_000,
                    "consume_user_resource_percent": caller_percent
                }),
            };
            match prepare(&node, &[0x22; 20], &[0x33; 1_000], &[0x21; 32], 12_000) {
                Err(JSubmitError::Rpc(message)) => message,
                other => panic!("expected an error that is retried, got {other:?}"),
            }
        };
        let prepared = |sun: u64, resources: Value| prepared_for(sun, resources, 100);
        // 600,000 energy cost 60 TRX and 1,350 bytes of bandwidth cost 1.35 TRX.
        let free = json!({"freeNetLimit":600});
        assert_eq!(
            prepared(61_349_999, free.clone()),
            "Not enough TRX for the network fee: 62 TRX needed, 61 TRX in the wallet. \
             Nothing was sent and your money is safe. Add TRX to the wallet that signs."
        );
        assert!(prepared(61_350_000, free).contains("signing started"));
        let staked = json!({"EnergyLimit":700_000,"EnergyUsed":100_000,"NetLimit":1_350});
        assert!(prepared(0, staked).contains("signing started"));
        // The deployer pays 40% of the energy and the signer has 250,000 of its own, so 110,000 are bought.
        let shared = json!({"EnergyLimit":250_000});
        let refused = prepared_for(12_349_999, shared.clone(), 60);
        assert!(refused.contains("13 TRX needed, 12 TRX in the wallet"));
        let accepted = prepared_for(12_350_000, shared, 60);
        assert!(accepted.contains("signing started"));
        // A share that is larger than the stake of the deployer is bought by the signer.
        let small = json!({"EnergyLimit":100_000,"NetLimit":1_350});
        let refused = prepared_for(39_999_999, small.clone(), 0);
        assert!(refused.contains("40 TRX needed, 39 TRX in the wallet"));
        let accepted = prepared_for(40_000_000, small, 0);
        assert!(accepted.contains("signing started"));
    }

    #[test]
    fn no_answer_of_a_node_overflows_the_cost() {
        let prices = Prices {
            energy: u64::MAX,
            bandwidth: u64::MAX,
        };
        assert_eq!(call_cost(u64::MAX, 0, &json!({}), &prices), u128::MAX);
    }

    #[test]
    fn native_tron_signed_call_matches_tronweb_protobuf_and_signature() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/tron-signed-call-v1.json"
        ))
        .unwrap();
        let key: Word = hex::decode(fixture["key"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let to: Address = hex::decode(fixture["to"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let data = hex::decode(fixture["data"].as_str().unwrap()).unwrap();
        let (raw, hash) = sign_call(
            &fixture["head"],
            &to,
            &data,
            fixture["fee"].as_u64().unwrap(),
            &key,
        )
        .unwrap();
        assert_eq!(hex::encode(raw), fixture["raw"].as_str().unwrap());
        assert_eq!(hex::encode(hash), fixture["hash"].as_str().unwrap());
        let mut wrong = fixture["head"].clone();
        wrong["block_header"]["raw_data"]["number"] = json!(
            fixture["head"]["block_header"]["raw_data"]["number"]
                .as_u64()
                .unwrap()
                + 1
        );
        assert!(sign_call(&wrong, &to, &data, 1000, &key).is_err());
        assert!(sign_call(&fixture["head"], &to, &data, 15_000_000_001, &key).is_err());
    }
}
