//! Canonical pure route solver shared by native quotes and fresh payment preparation.
use num_bigint::BigInt;
use xln_rscore_entity_kernel::required_htlc_inbound;
pub(crate) mod profiles;
pub use profiles::edges;
#[derive(Clone, Debug)]
pub struct Edge {
    pub from: String,
    pub to: String,
    pub capacity: BigInt,
    pub base: BigInt,
    pub ppm: u32,
    pub to_is_hub: bool,
}
#[derive(Clone)]
pub struct Route {
    pub path: Vec<String>,
    pub amounts: Vec<BigInt>,
    pub fees: Vec<BigInt>,
    pub total: BigInt,
    pub probability: f64,
}
pub fn edge<'a>(edges: &'a [Edge], from: &str, to: &str) -> Option<&'a Edge> {
    edges.iter().find(|e| e.from == from && e.to == to)
}
fn build(edges: &[Edge], path: Vec<String>, amount: &BigInt) -> Result<Route, String> {
    let selected = path
        .windows(2)
        .map(|pair| edge(edges, &pair[0], &pair[1]).ok_or("E_INTERNAL:ROUTE_EDGE_MISSING"))
        .collect::<Result<Vec<_>, _>>()?;
    let mut amounts = vec![amount.clone(); selected.len()];
    for i in (1..selected.len()).rev() {
        amounts[i - 1] = required_htlc_inbound(&amounts[i], selected[i].ppm, &selected[i].base)?;
    }
    let fees = (0..selected.len())
        .map(|i| {
            if i == 0 {
                BigInt::from(0)
            } else {
                &amounts[i - 1] - &amounts[i]
            }
        })
        .collect();
    let probability = selected
        .iter()
        .enumerate()
        .try_fold(1.0, |p, (i, e)| -> Result<f64, String> {
            if e.capacity <= BigInt::from(0) {
                return Ok(p);
            }
            // Float conversion affects only the advisory probability, never money or ordering.
            let amount = amounts[i]
                .to_string()
                .parse::<f64>()
                .map_err(|error| format!("E_INTERNAL:PROBABILITY:{error}"))?;
            let capacity = e
                .capacity
                .to_string()
                .parse::<f64>()
                .map_err(|error| format!("E_INTERNAL:PROBABILITY:{error}"))?;
            Ok(p * (-2.0 * amount / capacity).exp())
        })?
        .clamp(0.01, 1.0);
    Ok(Route {
        total: amounts[0].clone(),
        path,
        amounts,
        fees,
        probability,
    })
}
fn route_min_slack(edges: &[Edge], route: &Route, funding: Option<&str>) -> Option<Option<BigInt>> {
    let mut min_slack: Option<BigInt> = None;
    for (i, pair) in route.path.windows(2).enumerate() {
        let e = edge(edges, &pair[0], &pair[1])?;
        if i == 0 && funding.is_some() {
            continue;
        }
        if route.amounts[i] > e.capacity {
            return None;
        }
        let slack = &e.capacity - &route.amounts[i];
        min_slack = Some(match min_slack {
            Some(current) => current.min(slack),
            None => slack,
        });
    }
    Some(min_slack)
}

pub fn search(
    edges: &[Edge],
    source: &str,
    target: &str,
    amount: &BigInt,
    funding: Option<&str>,
) -> Result<Vec<Route>, String> {
    const MAX_HOPS: usize = 100;
    const HOP_TIE_BREAKER_SCALE: u64 = 1_024;
    const MAX_DOMINATED_PER_NODE: usize = 2;
    let is_self_route = source == target;
    let mut queue: Vec<(BigInt, BigInt, Vec<String>)> =
        vec![(BigInt::from(0), BigInt::from(0), vec![source.to_owned()])];
    let mut frontier: std::collections::BTreeMap<String, Vec<(BigInt, Option<BigInt>)>> =
        std::collections::BTreeMap::new();
    let mut routes = Vec::new();
    for _ in 0..4096 {
        if queue.is_empty() || routes.len() >= 100 {
            break;
        }
        queue.sort_by(|a, b| a.0.cmp(&b.0)); // Stable tie order matches TS Array.sort.
        let (_, total_fee, path) = queue.remove(0);
        let current = path.last().ok_or("E_INTERNAL:ROUTE_PATH_EMPTY")?.clone();
        if current == target && path.len() > 1 {
            let route = build(edges, path, amount)?;
            if route_min_slack(edges, &route, funding).is_some() {
                routes.push(route);
            }
            continue;
        }
        if path.len() > MAX_HOPS {
            continue;
        }
        if path.len() > 1 {
            let prefix = build(edges, path.clone(), amount)?;
            let Some(min_slack) = route_min_slack(edges, &prefix, funding) else {
                continue;
            };
            let existing = frontier.entry(current.clone()).or_default();
            let dominated = existing
                .iter()
                .filter(|(seen_fee, seen_slack)| {
                    let slack_dominates = match (seen_slack, &min_slack) {
                        (None, _) => true,
                        (Some(s), Some(m)) => s >= m,
                        (Some(_), None) => false,
                    };
                    seen_fee <= &total_fee && slack_dominates
                })
                .count();
            if dominated >= MAX_DOMINATED_PER_NODE {
                continue;
            }
            existing.push((total_fee, min_slack));
        }
        for e in edges.iter().filter(|e| e.from == current) {
            if current == source && funding.is_some_and(|f| e.to != f) {
                continue;
            }
            if e.to != target && !e.to_is_hub {
                continue;
            }
            let closes_self_route = is_self_route && e.to == target && path.len() >= 3;
            if path.contains(&e.to) && !closes_self_route {
                continue;
            }
            if !(current == source && funding.is_some()) && *amount > e.capacity {
                continue;
            }
            let mut next = path.clone();
            next.push(e.to.clone());
            let quote = build(edges, next.clone(), amount)?;
            if route_min_slack(edges, &quote, funding).is_none() {
                continue;
            }
            let fee = &quote.total - amount;
            let hops = (next.len() - 1) as u64;
            let score = &fee * BigInt::from(HOP_TIE_BREAKER_SCALE) + BigInt::from(hops);
            queue.push((score, fee, next));
        }
    }
    routes.sort_by(|a, b| {
        a.total
            .cmp(&b.total)
            .then_with(|| a.path.len().cmp(&b.path.len()))
    });
    Ok(routes)
}

#[cfg(test)]
mod tests;
