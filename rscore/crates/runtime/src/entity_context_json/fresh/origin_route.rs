use super::FreshEntityContextError;
use crate::payment_routes::profiles::{account_domain, capacity, hub_link};
use num_bigint::BigInt;
use serde_json::Value;
use std::collections::BTreeSet;
use xln_rscore_engine::AccountDomain;
use xln_rscore_entity_kernel::{PreparedAccountView, directional_fee_ppm, required_htlc_inbound};

pub(super) fn invalid(reason: impl ToString) -> FreshEntityContextError {
    FreshEntityContextError::HtlcInfrastructureInvalid(format!("ORIGIN:{}", reason.to_string()))
}
/// The route and the Profiles that price it come from other parties. What they
/// get wrong refuses this one payment; it never stops the Runtime.
pub(super) const fn unroutable(code: &'static str) -> FreshEntityContextError {
    FreshEntityContextError::OriginRejected(code)
}
pub(super) fn bytes<const N: usize>(value: &str) -> Result<[u8; N], FreshEntityContextError> {
    hex::decode(value.strip_prefix("0x").ok_or_else(|| unroutable("HEX"))?)
        .map_err(|_| unroutable("HEX"))?
        .try_into()
        .map_err(|_| unroutable("HEX_WIDTH"))
}
pub(super) fn integer(value: &Value) -> Result<BigInt, FreshEntityContextError> {
    value
        .as_str()
        .or_else(|| value.get("value").and_then(Value::as_str))
        .ok_or_else(|| unroutable("BIGINT"))?
        .parse()
        .map_err(|_| unroutable("BIGINT"))
}
pub(super) fn profile<'a>(
    profiles: &'a [Value],
    id: &str,
) -> Result<&'a Value, FreshEntityContextError> {
    let mut matching = profiles
        .iter()
        .filter(|profile| profile["entityId"].as_str() == Some(id));
    let profile = matching
        .next()
        .ok_or_else(|| unroutable("PROFILE_MISSING"))?;
    if matching.next().is_some() {
        return Err(unroutable("PROFILE_DUPLICATE"));
    }
    Ok(profile)
}
fn account<'a>(profile: &'a Value, peer: &str) -> Option<&'a Value> {
    profile["accounts"]
        .as_array()?
        .iter()
        .find(|row| row["counterpartyId"].as_str() == Some(peer))
}
pub(super) fn domain(value: &Value) -> Result<AccountDomain, FreshEntityContextError> {
    account_domain(value).map_err(unroutable)
}
pub(super) fn hop_domain(
    profiles: &[Value],
    from: &str,
    to: &str,
    token: u16,
) -> Result<AccountDomain, FreshEntityContextError> {
    let owner = profile(profiles, from)?;
    let peer = profile(profiles, to)?;
    if let Some(link) = hub_link(owner, peer, token).map_err(unroutable)? {
        return Ok(link.domain);
    }
    let own = account(owner, to)
        .map(|row| domain(&row["domain"]))
        .transpose()?;
    let mirror = account(peer, from)
        .map(|row| domain(&row["domain"]))
        .transpose()?;
    if let (Some(left), Some(right)) = (&own, &mirror)
        && left != right
    {
        return Err(unroutable("ACCOUNT_DOMAIN_CONFLICT"));
    }
    own.or(mirror).ok_or_else(|| unroutable("ACCOUNT_MISSING"))
}
fn lane(row: &Value, token: u16) -> Result<(BigInt, BigInt), FreshEntityContextError> {
    let value = capacity(row, token).ok_or_else(|| unroutable("TOKEN_CAPACITY"))?;
    Ok((
        integer(&value["outCapacity"])?,
        integer(&value["inCapacity"])?,
    ))
}
pub(super) fn required_inbound(
    profiles: &[Value],
    from: &str,
    to: &str,
    token: u16,
    amount: &BigInt,
) -> Result<BigInt, FreshEntityContextError> {
    let owner = profile(profiles, from)?;
    let peer = profile(profiles, to)?;
    let (out_capacity, in_capacity) =
        if let Some(link) = hub_link(owner, peer, token).map_err(unroutable)? {
            (link.out, link.inbound)
        } else if let Some(row) = account(owner, to) {
            lane(row, token)?
        } else {
            let (out, inbound) = lane(
                account(peer, from).ok_or_else(|| unroutable("ACCOUNT_MISSING"))?,
                token,
            )?;
            (inbound, out)
        };
    let metadata = &owner["metadata"];
    let fee = metadata["routingFeePPM"].as_u64().unwrap_or(1);
    if fee >= 1_000_000 {
        return Err(unroutable("FEE_PPM"));
    }
    let base = if metadata["baseFee"].is_null() {
        BigInt::from(0)
    } else {
        integer(&metadata["baseFee"])?
    };
    if base < BigInt::from(0) {
        return Err(unroutable("BASE_FEE"));
    }
    let ppm = directional_fee_ppm(
        fee as u32,
        &PreparedAccountView {
            online: Some(true),
            out_capacity,
            in_capacity,
            available_out_capacity: None,
            unclamped_available_out_capacity: None,
        },
    );
    required_htlc_inbound(amount, ppm, &base).map_err(|_| unroutable("AMOUNT"))
}

pub(super) fn validate_intermediates(
    tx: &xln_rscore_entity_kernel::HtlcPaymentEntityTx,
    profiles: &[Value],
) -> Result<(), FreshEntityContextError> {
    for hop in tx
        .route
        .iter()
        .skip(1)
        .take(tx.route.len().saturating_sub(2))
    {
        let profile = profile(profiles, hop)?;
        if profile["metadata"]["isHub"] != true {
            return Err(FreshEntityContextError::OriginRejected(
                "ROUTE_NON_HUB_INTERMEDIATE",
            ));
        }
    }
    Ok(())
}

pub(super) fn validate(
    tx: &xln_rscore_entity_kernel::HtlcPaymentEntityTx,
    source: &str,
    timestamp: u64,
) -> Result<(), FreshEntityContextError> {
    let uint256_max = (BigInt::from(1) << 256_usize) - BigInt::from(1);
    if tx.amount <= BigInt::from(0)
        || tx.amount > uint256_max
        || tx.max_sender_debit < tx.amount
        || tx.max_sender_debit > uint256_max
    {
        return Err(FreshEntityContextError::OriginRejected(
            "AMOUNT_OR_MAX_DEBIT",
        ));
    }
    if tx.route.len() < 2
        || tx.route.len() > 101
        || tx.route.first().map(String::as_str) != Some(source)
        || tx.route.last() != Some(&tx.target_entity_id)
    {
        return Err(FreshEntityContextError::OriginRejected("ROUTE"));
    }
    let unique = tx.route.iter().collect::<BTreeSet<_>>();
    let self_route = source == tx.target_entity_id;
    if (!self_route && unique.len() != tx.route.len())
        || (self_route
            && (tx.route.len() < 4
                || unique.len() + 1 != tx.route.len()
                || tx.route[1..tx.route.len() - 1]
                    .iter()
                    .any(|id| id == source)))
    {
        return Err(FreshEntityContextError::OriginRejected("ROUTE_LOOP"));
    }
    for id in &tx.route {
        bytes::<32>(id)?;
    }
    if tx.started_at_ms.is_some_and(|time| time != timestamp) {
        return Err(FreshEntityContextError::OriginRejected("STARTED_AT"));
    }
    if tx
        .description
        .as_deref()
        .is_some_and(|text| !xln_rscore_entity_kernel::htlc_payment_description_valid(text))
    {
        return Err(FreshEntityContextError::OriginRejected("DESCRIPTION"));
    }
    Ok(())
}
pub(super) fn resolve_empty_route(
    tx: &mut xln_rscore_entity_kernel::HtlcPaymentEntityTx,
    source: &str,
    profiles: &[Value],
) -> Result<(), FreshEntityContextError> {
    if tx.route.is_empty() {
        let edges = crate::payment_routes::edges(profiles, tx.token_id.get(), source, None)
            .map_err(invalid)?;
        tx.route =
            crate::payment_routes::search(&edges, source, &tx.target_entity_id, &tx.amount, None)
                .map_err(invalid)?
                .into_iter()
                .next()
                .ok_or(FreshEntityContextError::OriginRejected("ROUTE_NOT_FOUND"))?
                .path;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hub_link_bounds_both_directions_and_rejects_one_sided_quotes() {
        use crate::payment_routes::{edge, edges};
        use serde_json::json;
        let stack = json!({"chainId":31337,"depositoryAddress":format!("0x{}", "88".repeat(20))});
        let hub = |id, peer, out, inbound| {
            json!({
                "entityId":id,
                "metadata":{"isHub":true,"profileHanko":"0x11","jurisdiction":stack,"routingFeePPM":1000,"baseFee":"0"},
                "accounts":[{"counterpartyId":peer,"domain":stack,
                    "tokenCapacities":{"1":{"outCapacity":out,"inCapacity":inbound}}}]
            })
        };
        let profiles = [
            hub("a", "b", "2000000", "100000"),
            hub("b", "a", "500000", "900000"),
        ];
        let graph = edges(&profiles, 1, "a", None).unwrap();
        assert_eq!(graph.len(), 2);
        let forward = edge(&graph, "a", "b").unwrap();
        assert_eq!(forward.capacity, BigInt::from(900_000));
        assert_eq!(forward.ppm, 1100);
        assert_eq!(
            edge(&graph, "b", "a").unwrap().capacity,
            BigInt::from(100_000)
        );
        let amount = BigInt::from(50_000);
        assert_eq!(
            required_inbound(&profiles, "a", "b", 1, &amount).unwrap(),
            required_htlc_inbound(&amount, forward.ppm, &forward.base).unwrap()
        );
        for (path, value) in [
            ("/metadata/profileHanko", json!("0x")),
            ("/metadata/jurisdiction/chainId", json!(1)),
            ("/accounts/0/domain/chainId", json!(1)),
            ("/accounts/0/tokenCapacities", json!({})),
            ("/accounts", json!([])),
        ] {
            let mut invalid = profiles.clone();
            *invalid[1].pointer_mut(path).unwrap() = value;
            assert!(
                edges(&invalid, 1, "a", Some("b")).unwrap().is_empty(),
                "{path}"
            );
            assert!(hop_domain(&invalid, "a", "b", 1).is_err(), "{path}");
            assert!(
                required_inbound(&invalid, "a", "b", 1, &amount).is_err(),
                "{path}"
            );
        }
    }

    #[test]
    fn signed_route_origin_uses_exact_backwards_fees() {
        let profiles: Vec<Value> = serde_json::from_str(include_str!(
            "../../../../../../core/__tests__/fixtures/pathfinding/three-hub-signed-profiles.json"
        ))
        .unwrap();
        let ids = profiles
            .iter()
            .map(|p| p["entityId"].as_str().unwrap())
            .collect::<Vec<_>>();
        let route = [ids[0], ids[2], ids[3], ids[4], ids[1]];
        let mut tx = xln_rscore_entity_kernel::HtlcPaymentEntityTx {
            target_entity_id: ids[1].into(),
            token_id: xln_rscore_engine::TokenId::new(1).unwrap(),
            amount: 25_000_000.into(),
            max_sender_debit: 25_000_075.into(),
            route: vec![],
            description: None,
            delivery_mode: xln_rscore_entity_kernel::OriginatedHtlcDeliveryMode::Instant,
            started_at_ms: None,
            hashlock: None,
            tx_hash: "captured-route".into(),
        };
        resolve_empty_route(&mut tx, ids[0], &profiles).unwrap();
        assert_eq!(
            tx.route,
            vec![ids[0], ids[2], ids[4], ids[1]],
            "auto-route selects the lower-fee signed path"
        );
        let original = tx.clone();
        resolve_empty_route(&mut tx, ids[0], &[]).unwrap();
        assert_eq!(tx, original, "explicit routes are never replaced");
        tx.route.clear();
        tx.amount += 1;
        assert!(resolve_empty_route(&mut tx, ids[0], &profiles).is_err());
        let mut amount = BigInt::from(25_000_000);
        for pair in route[1..].windows(2).rev() {
            amount = required_inbound(&profiles, pair[0], pair[1], 1, &amount).unwrap();
        }
        assert_eq!(amount, BigInt::from(25_000_075));
        // The exact authenticated row must exist; unknown recipients cannot
        // borrow another Account's capacity or fee policy.
        assert!(required_inbound(&profiles, route[1], "0xunknown", 1, &amount).is_err());
    }
}
