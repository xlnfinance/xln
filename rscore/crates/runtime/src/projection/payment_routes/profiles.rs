use super::Edge;
use num_bigint::BigInt;
use serde_json::Value;
use std::collections::BTreeSet;
use xln_rscore_engine::{AccountDomain, DepositoryAddress};
use xln_rscore_entity_kernel::{PreparedAccountView, directional_fee_ppm};
fn error(e: impl std::fmt::Display) -> String {
    format!("E_INTERNAL:PAYMENT_ROUTES:{e}")
}
fn integer(value: &Value) -> Result<BigInt, String> {
    value
        .as_str()
        .or_else(|| value.get("value").and_then(Value::as_str))
        .ok_or_else(|| error("BIGINT_MISSING"))?
        .parse()
        .map_err(error)
}
fn fee(profile: &Value, out: &BigInt, inbound: &BigInt) -> Result<(u32, BigInt), String> {
    let metadata = &profile["metadata"];
    let ppm = metadata["routingFeePPM"]
        .as_u64()
        .filter(|v| *v < 1_000_000)
        .ok_or_else(|| error("PROFILE_FEE_INVALID"))? as u32;
    let base = integer(&metadata["baseFee"])?;
    if base < BigInt::from(0) {
        return Err(error("PROFILE_BASE_FEE_NEGATIVE"));
    }
    Ok((
        directional_fee_ppm(
            ppm,
            &PreparedAccountView {
                online: Some(true),
                out_capacity: out.clone(),
                in_capacity: inbound.clone(),
                available_out_capacity: None,
                unclamped_available_out_capacity: None,
            },
        ),
        base,
    ))
}
pub(crate) fn capacity(row: &Value, token: u16) -> Option<&Value> {
    let values = &row["tokenCapacities"];
    if values["__xlnType"] == "Map" {
        values["entries"]
            .as_array()?
            .iter()
            .find(|pair| {
                pair[0].as_u64() == Some(u64::from(token))
                    || pair[0].as_str() == Some(&token.to_string())
            })
            .map(|pair| &pair[1])
    } else {
        values.get(token.to_string())
    }
}

pub(crate) fn account_domain(value: &Value) -> Result<AccountDomain, &'static str> {
    AccountDomain::new(
        value["chainId"].as_u64().ok_or("CHAIN_ID")?,
        DepositoryAddress::parse(value["depositoryAddress"].as_str().ok_or("DEPOSITORY")?)
            .map_err(|_| "DEPOSITORY")?,
    )
    .map_err(|_| "CHAIN_ID")
}

pub(crate) struct HubLink {
    pub domain: AccountDomain,
    pub out: BigInt,
    pub inbound: BigInt,
}

/// Profiles are authenticated at ingress. Only a non-hub pair may use one-sided evidence.
pub(crate) fn hub_link(
    from: &Value,
    to: &Value,
    token: u16,
) -> Result<Option<HubLink>, &'static str> {
    if from["metadata"]["isHub"] != true || to["metadata"]["isHub"] != true {
        return Ok(None);
    }
    if from["entityId"] == to["entityId"] {
        return Err("HUB_SELF");
    }
    fn published<'a>(
        owner: &'a Value,
        peer: &Value,
    ) -> Result<(&'a Value, AccountDomain), &'static str> {
        let metadata = &owner["metadata"];
        if metadata["profileHanko"]
            .as_str()
            .is_none_or(|s| s.trim().len() <= 2)
        {
            return Err("HUB_SIGNATURE_MISSING");
        }
        let mut rows = owner["accounts"]
            .as_array()
            .ok_or("ACCOUNT_MISSING")?
            .iter()
            .filter(|row| row["counterpartyId"] == peer["entityId"]);
        let row = rows.next().ok_or("ACCOUNT_MISSING")?;
        if rows.next().is_some() {
            return Err("ACCOUNT_DUPLICATE");
        }
        let domain = account_domain(&row["domain"])?;
        if account_domain(&metadata["jurisdiction"])? != domain {
            return Err("ACCOUNT_DOMAIN_CONFLICT");
        }
        Ok((row, domain))
    }
    let (own, domain) = published(from, to)?;
    let (peer, reverse) = published(to, from)?;
    if domain != reverse {
        return Err("ACCOUNT_DOMAIN_CONFLICT");
    }
    let own = capacity(own, token).ok_or("TOKEN_CAPACITY")?;
    let peer = capacity(peer, token).ok_or("TOKEN_CAPACITY")?;
    let amount = |value: &Value| integer(value).map_err(|_| "BIGINT");
    Ok(Some(HubLink {
        domain,
        out: amount(&own["outCapacity"])?.min(amount(&peer["inCapacity"])?),
        inbound: amount(&own["inCapacity"])?.min(amount(&peer["outCapacity"])?),
    }))
}

pub fn edges(
    profiles: &[Value],
    token: u16,
    source: &str,
    funding: Option<&str>,
) -> Result<Vec<Edge>, String> {
    let mut edges = Vec::new();
    let mut direct_keys = BTreeSet::new();
    let mut pending_mirrors = Vec::new();
    let mut mirror_keys = BTreeSet::new();
    for profile in profiles {
        let from = profile["entityId"]
            .as_str()
            .ok_or_else(|| error("PROFILE_ID"))?;
        let from_is_hub = profile["metadata"]["isHub"] == true;
        let mut seen_counterparties = BTreeSet::new();
        for row in profile["accounts"]
            .as_array()
            .ok_or_else(|| error("PROFILE_ACCOUNTS"))?
        {
            let to = row["counterpartyId"]
                .as_str()
                .ok_or_else(|| error("PEER_ID"))?;
            let Some(other) = profiles.iter().find(|p| {
                p["entityId"]
                    .as_str()
                    .is_some_and(|id| id.eq_ignore_ascii_case(to))
            }) else {
                continue;
            };
            if !seen_counterparties.insert(to.to_ascii_lowercase()) {
                continue;
            }
            let to_is_hub = other["metadata"]["isHub"] == true;
            let (out, inbound, bilateral) = match hub_link(profile, other, token) {
                Err(_) => continue,
                Ok(Some(link)) => (link.out, link.inbound, true),
                Ok(None) => {
                    let Some(cap) = capacity(row, token) else {
                        continue;
                    };
                    (
                        integer(&cap["outCapacity"])?,
                        integer(&cap["inCapacity"])?,
                        false,
                    )
                }
            };
            if !direct_keys.insert((from.to_ascii_lowercase(), to.to_ascii_lowercase())) {
                continue;
            }
            let (ppm, base) = fee(profile, &out, &inbound)?;
            if out > BigInt::from(0)
                || (source.eq_ignore_ascii_case(from)
                    && funding.is_some_and(|f| f.eq_ignore_ascii_case(to)))
            {
                edges.push(Edge {
                    from: from.to_ascii_lowercase(),
                    to: to.to_ascii_lowercase(),
                    capacity: out.clone(),
                    base,
                    ppm,
                    to_is_hub,
                });
            }
            if bilateral {
                continue; // The peer's own signed row emits the other direction.
            }
            if mirror_keys.insert((to.to_ascii_lowercase(), from.to_ascii_lowercase()))
                && (inbound > BigInt::from(0)
                    || (source.eq_ignore_ascii_case(to)
                        && funding.is_some_and(|f| f.eq_ignore_ascii_case(from))))
            {
                let (ppm, base) = fee(other, &inbound, &out)?;
                pending_mirrors.push(Edge {
                    from: to.to_ascii_lowercase(),
                    to: from.to_ascii_lowercase(),
                    capacity: inbound,
                    base,
                    ppm,
                    to_is_hub: from_is_hub,
                });
            }
        }
    }
    for mirror in pending_mirrors {
        if !direct_keys.contains(&(
            mirror.from.to_ascii_lowercase(),
            mirror.to.to_ascii_lowercase(),
        )) {
            edges.push(mirror);
        }
    }
    Ok(edges)
}
