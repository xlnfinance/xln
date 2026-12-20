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

#[derive(Eq, PartialEq)]
struct HeapEntry<T> {
    key: BigInt,
    seq: u64,
    value: T,
}

impl<T: Eq> Ord for HeapEntry<T> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // Reverse order for std::collections::BinaryHeap (min-heap on (key, seq)).
        other
            .key
            .cmp(&self.key)
            .then_with(|| other.seq.cmp(&self.seq))
    }
}

impl<T: Eq> PartialOrd for HeapEntry<T> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

struct ReverseSearch<'a> {
    settled_min_inbound: std::collections::BTreeMap<String, BigInt>,
    frontier_floor: Option<BigInt>,
    next_hop: std::collections::BTreeMap<&'a str, &'a str>,
}

fn min_inbound_to_target<'a>(
    edges: &'a [Edge],
    source: &str,
    target: &str,
    amount: &BigInt,
    funding: Option<&str>,
) -> Result<ReverseSearch<'a>, String> {
    const MAX_REVERSE_POPS: usize = 16_384;
    let mut incoming: std::collections::BTreeMap<&str, Vec<&Edge>> =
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
        incoming.entry(e.to.as_str()).or_default().push(e);
    }
    let mut min_req: std::collections::BTreeMap<String, BigInt> = std::collections::BTreeMap::new();
    let mut settled_min_req: std::collections::BTreeMap<String, BigInt> =
        std::collections::BTreeMap::new();
    let mut next_hop = std::collections::BTreeMap::new();
    min_req.insert(target.to_owned(), amount.clone());
    let mut queue = std::collections::BinaryHeap::new();
    let mut seq = 0_u64;
    queue.push(HeapEntry {
        key: amount.clone(),
        seq,
        value: target.to_owned(),
    });
    seq += 1;
    let mut reverse_pops = 0_usize;
    let mut frontier_floor = None;
    while let Some(HeapEntry {
        key: req,
        value: node,
        ..
    }) = queue.pop()
    {
        if min_req.get(&node).is_none_or(|best| req > *best) {
            continue;
        }
        reverse_pops += 1;
        if reverse_pops > MAX_REVERSE_POPS {
            frontier_floor = Some(req);
            break;
        }
        settled_min_req.insert(node.clone(), req.clone());
        let Some(prevs) = incoming.get(node.as_str()) else {
            continue;
        };
        for e in prevs {
            if !(e.from == source && funding.is_some()) && req > e.capacity {
                continue;
            }
            let upstream_req = if e.from == source {
                req.clone()
            } else {
                required_htlc_inbound(&req, e.ppm, &e.base)?
            };
            if min_req
                .get(&e.from)
                .is_none_or(|known| upstream_req < *known)
            {
                min_req.insert(e.from.clone(), upstream_req.clone());
                next_hop.insert(e.from.as_str(), e.to.as_str());
                queue.push(HeapEntry {
                    key: upstream_req,
                    seq,
                    value: e.from.clone(),
                });
                seq += 1;
            }
        }
    }
    Ok(ReverseSearch {
        settled_min_inbound: settled_min_req,
        frontier_floor,
        next_hop,
    })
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
    let source_lower = source.to_ascii_lowercase();
    let target_lower = target.to_ascii_lowercase();
    let funding_lower = funding.map(str::to_ascii_lowercase);
    let source = source_lower.as_str();
    let target = target_lower.as_str();
    let funding = funding_lower.as_deref();
    let is_self_route = source == target;
    let ReverseSearch {
        settled_min_inbound,
        frontier_floor,
        next_hop,
    } = min_inbound_to_target(edges, source, target, amount, funding)?;
    if !is_self_route && frontier_floor.is_none() && !settled_min_inbound.contains_key(source) {
        return Ok(Vec::new());
    }
    let mut queue = std::collections::BinaryHeap::new();
    let mut seq = 0_u64;
    queue.push(HeapEntry {
        key: BigInt::from(0),
        seq,
        value: vec![source.to_owned()],
    });
    seq += 1;
    let mut routes = Vec::new();
    let mut discovered_targets: Vec<Route> = Vec::new();
    for _ in 0..4096 {
        if routes.len() >= 100 {
            break;
        }
        let Some(HeapEntry { value: path, .. }) = queue.pop() else {
            break;
        };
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
        for e in edges.iter().filter(|e| e.from == current) {
            if current == source && funding.is_some_and(|f| e.to != f) {
                continue;
            }
            let Some(required_at_next) = settled_min_inbound.get(&e.to).or(frontier_floor.as_ref())
            else {
                continue;
            };
            if e.to != target && !e.to_is_hub {
                continue;
            }
            let closes_self_route = is_self_route && e.to == target && path.len() >= 3;
            if path.contains(&e.to) && !closes_self_route {
                continue;
            }
            if !(current == source && funding.is_some()) && *required_at_next > e.capacity {
                continue;
            }
            let mut next = path.clone();
            next.push(e.to.clone());
            let quote = build(edges, next.clone(), required_at_next)?;
            if !fits(edges, &quote, funding) {
                continue;
            }
            let fee = &quote.total - amount;
            let hops = (next.len() - 1) as u64;
            let score = &fee * BigInt::from(HOP_TIE_BREAKER_SCALE) + BigInt::from(hops);
            if e.to == target && next.len() > 1 {
                discovered_targets.push(quote);
            }
            queue.push(HeapEntry {
                key: score,
                seq,
                value: next,
            });
            seq += 1;
        }
    }
    if routes.len() < 100 && !discovered_targets.is_empty() {
        let mut seen: std::collections::BTreeSet<Vec<String>> =
            routes.iter().map(|r| r.path.clone()).collect();
        discovered_targets.sort_by(|a, b| {
            a.total
                .cmp(&b.total)
                .then_with(|| a.path.len().cmp(&b.path.len()))
        });
        for route in discovered_targets {
            if routes.len() >= 100 {
                break;
            }
            if seen.insert(route.path.clone()) {
                routes.push(route);
            }
        }
    }
    // Equal-cost prefixes can consume the forward budget before reaching a target.
    // Each reverse link points to an already settled node, so it cannot form a cycle.
    if routes.is_empty() && !is_self_route {
        let mut path = vec![source.to_owned()];
        let mut current = source;
        while path.len() <= MAX_HOPS {
            let Some(&next) = next_hop.get(current) else {
                break;
            };
            path.push(next.to_owned());
            if next == target {
                let route = build(edges, path, amount)?;
                if fits(edges, &route, funding) {
                    routes.push(route);
                }
                break;
            }
            current = next;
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

#[cfg(test)]
mod rc10_tests {
    use super::*;

    fn mk_edge(from: &str, to: &str, capacity: u64, base: u64) -> Edge {
        Edge {
            from: from.into(),
            to: to.into(),
            capacity: BigInt::from(capacity),
            base: BigInt::from(base),
            ppm: 0,
            to_is_hub: true,
        }
    }

    #[test]
    fn tight_lower_bound_finds_cheap_route_past_64x64_high_downstream_fee_decoy() {
        let mut edges = Vec::new();
        // Expensive 64-hub fanout with zero first-hop fee but huge downstream fee.
        for i in 0..64 {
            let a = format!("a{i:02}");
            edges.push(mk_edge("s", &a, 10_000, 0));
            for j in 0..64 {
                let b = format!("b{j:02}");
                edges.push(mk_edge(&a, &b, 10_000, 0));
            }
        }
        for j in 0..64 {
            let b = format!("b{j:02}");
            edges.push(mk_edge(&b, "t", 10_000, 5_000));
        }
        // Cheap route with small first-hop fee (10) and zero downstream fee.
        edges.push(mk_edge("s", "cheap", 10_000, 0));
        edges.push(mk_edge("cheap", "t", 10_000, 10));

        let routes = search(&edges, "s", "t", &BigInt::from(100), None).unwrap();
        assert!(!routes.is_empty(), "expected cheap route to be found");
        assert_eq!(routes[0].path, vec!["s", "cheap", "t"]);
        assert_eq!(routes[0].total, BigInt::from(110));
    }

    #[test]
    fn equal_cost_fanout_retains_a_route_before_any_target_is_discovered() {
        let mut edges = Vec::new();
        for i in 0..16 {
            edges.push(mk_edge("s", &format!("a{i}"), 10_000, 0));
            for j in 0..16 {
                edges.push(mk_edge(&format!("a{i}"), &format!("b{j}"), 10_000, 1));
                edges.push(mk_edge(&format!("b{i}"), &format!("c{j}"), 10_000, 0));
            }
            edges.push(mk_edge(&format!("c{i}"), "d", 10_000, 0));
        }
        edges.push(mk_edge("d", "t", 10_000, 0));
        for (from, to) in [("s", "p"), ("p", "q"), ("q", "r"), ("r", "u"), ("u", "t")] {
            edges.push(mk_edge(from, to, 10_000, u64::from(to == "t")));
        }
        let routes = search(&edges, "s", "t", &BigInt::from(100), None).unwrap();
        let route = routes.first().expect("five-hop route");
        assert_eq!(route.path.len(), 6);
        assert_eq!(route.path[0], "s");
        assert_eq!(route.path[5], "t");
        assert_eq!(route.total, BigInt::from(101));
        assert!(fits(&edges, route, None));
    }

    #[test]
    fn discovered_target_rescue_recovers_route_under_17_hub_clique_budget_exhaustion() {
        let mut edges = Vec::new();
        let hubs: Vec<String> = (0..17).map(|i| format!("h{i:02}")).collect();
        for h in &hubs {
            edges.push(mk_edge("s", h, 10_000, 0));
            edges.push(mk_edge(h, "t", 10_000, 0));
        }
        for (i, from) in hubs.iter().enumerate() {
            for (j, to) in hubs.iter().enumerate() {
                if i != j {
                    edges.push(mk_edge(from, to, 10_000, 0));
                }
            }
        }
        let routes = search(&edges, "s", "t", &BigInt::from(100), None).unwrap();
        assert!(
            routes
                .iter()
                .any(|r| r.path.len() == 3 && r.total == BigInt::from(100)),
            "expected rescued 2-hop target route, got {} routes",
            routes.len()
        );
    }
}
