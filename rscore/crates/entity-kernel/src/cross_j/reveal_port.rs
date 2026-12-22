//! Which reveals a Target registry may still lack. TS `extensions/cross-j/reveal-port`.
use super::*;
use std::collections::BTreeMap;
use xln_rscore_engine::cross_j_route::CROSS_J_LEG_MARGIN;

/// An order to carry one hash-ladder reveal from the Source registry to the Target registry.
///
/// A registry takes a reveal from anyone and keeps the highest one, so the carrier needs no
/// authority and gets none. An order has no owner either: its content is its name, and two routes
/// on one slot are one order.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct RevealPortOrder {
    pub full_hash: [u8; 32],
    pub partial_root: [u8; 32],
    pub source_deadline: u64,
    pub source: String,
    pub target: String,
}

impl RevealPortOrder {
    /// `None` before both Pulls are agreed.
    fn of(route: &CanonicalValue) -> Result<Option<Self>, EntityKernelError> {
        let (Some(source_pull), Some(target_pull)) =
            (field(route, "sourcePull"), field(route, "targetPull"))
        else {
            return Ok(None);
        };
        let (full_hash, partial_root) = pull_ladder(target_pull)?;
        let stack = |leg| {
            nested_text(route, leg, "jurisdiction")
                .map(str::to_ascii_lowercase)
                .ok_or_else(|| cross_j_event_invalid(format!("CROSS_J_LEG_STACK_MISSING:{leg}")))
        };
        Ok(Some(Self {
            full_hash,
            partial_root,
            source_deadline: pull_deadline(source_pull)?,
            source: stack("source")?,
            target: stack("target")?,
        }))
    }

    pub fn ladder_hash(&self) -> [u8; 32] {
        crate::j_batch::ladder_hash(&self.full_hash, &self.partial_root)
    }

    /// A stored route keeps its Target Pull open exactly this long.
    pub fn target_deadline(&self) -> u64 {
        self.source_deadline.saturating_add(CROSS_J_LEG_MARGIN)
    }
}

/// One sixteenth of an order.
const LARGE_RAISE: u64 = 0x1000;

/// Whether what Target lacks is worth a transaction now. Once the Source slot is closed, any
/// difference is. Until then a raise has to double what Target holds or to add a sixteenth of the
/// order. So a low reveal that somebody else carried first does not hold the real one back, and a
/// hub that raises its slot step by step makes the carrier pay for less than thirty steps.
pub fn is_reveal_worth_carrying(disclosed: u64, carried: u64, is_source_closed: bool) -> bool {
    let least = match is_source_closed {
        true => 1,
        false => carried.clamp(1, LARGE_RAISE),
    };
    disclosed.saturating_sub(carried) >= least
}

/// Every open order of these Entities that may have something to carry now, once per slot. Until
/// the Source slot closes, that is an order whose reveal a Source user among them saw. Afterwards
/// it is every one: a reveal can be older than the route it pays, and then no event announces it.
pub fn due_reveal_ports<'state>(
    entities: impl Iterator<Item = &'state EntityStateSlice> + Clone,
    now_seconds: u64,
) -> Result<BTreeSet<RevealPortOrder>, EntityKernelError> {
    let ratio = |route: &CanonicalValue, slot| unsigned(route, slot).unwrap_or(0);
    let mut disclosed = BTreeMap::new();
    for route in entities
        .clone()
        .flat_map(|state| routes_as(state, "source", "entityId"))
    {
        let seen = ratio(route, "sourceRegistryFillRatio");
        if seen > 0
            && let Some(order) = RevealPortOrder::of(route)?
        {
            let highest = disclosed.entry(order).or_insert(seen);
            *highest = seen.max(*highest);
        }
    }
    let mut due = BTreeSet::new();
    for route in entities.flat_map(|state| routes_as(state, "target", "counterpartyEntityId")) {
        if terminal_route(route) {
            continue;
        }
        let Some(order) = RevealPortOrder::of(route)? else {
            continue;
        };
        let seen = disclosed.get(&order).copied().unwrap_or(0);
        let carried = ratio(route, "targetRegistryFillRatio");
        if now_seconds <= order.target_deadline()
            && (now_seconds > order.source_deadline
                || is_reveal_worth_carrying(seen, carried, false))
        {
            due.insert(order);
        }
    }
    Ok(due)
}
