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
fn fits(edges: &[Edge], route: &Route, funding: Option<&str>) -> bool {
    route.path.windows(2).enumerate().all(|(i, pair)| {
        edge(edges, &pair[0], &pair[1])
            .is_some_and(|e| (i == 0 && funding.is_some()) || route.amounts[i] <= e.capacity)
    })
}

fn reachable_to_target(
    edges: &[Edge],
    source: &str,
    target: &str,
    amount: &BigInt,
    funding: Option<&str>,
) -> std::collections::BTreeSet<String> {
    let mut incoming: std::collections::BTreeMap<&str, Vec<&str>> =
        std::collections::BTreeMap::new();
    for e in edges {
        if e.to != target && !e.to_is_hub {
            continue;
        }
        if e.from == source {
            if funding.is_some_and(|f| e.to != f) {
                continue;
            }
            if funding.is_none() && *amount > e.capacity {
                continue;
            }
        } else if *amount > e.capacity {
            continue;
        }
        incoming
            .entry(e.to.as_str())
            .or_default()
            .push(e.from.as_str());
    }
    let mut reachable = std::collections::BTreeSet::new();
    reachable.insert(target.to_owned());
    let mut bfs = std::collections::VecDeque::new();
    bfs.push_back(target);
    while let Some(node) = bfs.pop_front() {
        let Some(prevs) = incoming.get(node) else {
            continue;
        };
        for &prev in prevs {
            if reachable.insert(prev.to_owned()) {
                bfs.push_back(prev);
            }
        }
    }
    reachable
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
    const MAX_EXPANSIONS_PER_NODE: usize = 64;
    let is_self_route = source == target;
    let can_reach_target = reachable_to_target(edges, source, target, amount, funding);
    if !is_self_route && !can_reach_target.contains(source) {
        return Ok(Vec::new());
    }
    let mut queue: Vec<(BigInt, Vec<String>)> = vec![(BigInt::from(0), vec![source.to_owned()])];
    let mut visits_per_node: std::collections::BTreeMap<String, usize> =
        std::collections::BTreeMap::new();
    let mut routes = Vec::new();
    for _ in 0..4096 {
        if queue.is_empty() || routes.len() >= 100 {
            break;
        }
        queue.sort_by(|a, b| a.0.cmp(&b.0)); // Stable tie order matches TS Array.sort.
        let (_, path) = queue.remove(0);
        let current = path.last().ok_or("E_INTERNAL:ROUTE_PATH_EMPTY")?.clone();
        if current == target && path.len() > 1 {
            let route = build(edges, path, amount)?;
            if fits(edges, &route, funding) {
                routes.push(route);
            }
            continue;
        }
        if path.len() > MAX_HOPS {
            continue;
        }
        if path.len() > 1 {
            let visits = visits_per_node.entry(current.clone()).or_insert(0);
            *visits += 1;
            if *visits > MAX_EXPANSIONS_PER_NODE {
                continue;
            }
        }
        for e in edges.iter().filter(|e| e.from == current) {
            if current == source && funding.is_some_and(|f| e.to != f) {
                continue;
            }
            if !can_reach_target.contains(&e.to) {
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
            if !fits(edges, &quote, funding) {
                continue;
            }
            let fee = &quote.total - amount;
            let hops = (next.len() - 1) as u64;
            let score = &fee * BigInt::from(HOP_TIE_BREAKER_SCALE) + BigInt::from(hops);
            queue.push((score, next));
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
