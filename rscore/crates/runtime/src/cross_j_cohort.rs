//! Structure of a cross-market cohort, shared by outbound pairing and inbound admission. The signed
//! Account frames stay the authority: pairing binds the whole route with both Pulls, not merely an order id.

use std::collections::BTreeSet;

use serde_json::Value;

/// The cross-market work of one Account frame, read from its wire transactions.
pub(crate) struct CrossFrame<'a> {
    pub(crate) key: String,
    /// False when one route appears twice.
    pub(crate) valid: bool,
    source_pulls: Vec<&'a Value>,
    target_pulls: Vec<&'a Value>,
    source_closes: Vec<&'a Value>,
    target_closes: Vec<&'a Value>,
}

impl<'a> CrossFrame<'a> {
    /// `None` for a frame without cross-market work.
    pub(crate) fn read(txs: &'a [Value], phase: &str) -> Option<Self> {
        let of_type = |kind: &'static str| {
            txs.iter()
                .filter(move |tx| tx["type"] == kind)
                .map(|tx| &tx["data"])
        };
        let pulls = |leg: &str| {
            of_type("cross_pull_lock")
                .filter(|data| data["leg"] == leg)
                .collect::<Vec<_>>()
        };
        let closes = |leg: &str| {
            of_type("cross_pull_close")
                .filter(|data| data["crossJurisdiction"]["leg"] == leg)
                .collect::<Vec<_>>()
        };
        let (source_pulls, target_pulls) = (pulls("source"), pulls("target"));
        let (source_closes, target_closes) = (closes("source"), closes("target"));
        let mut keys = source_pulls
            .iter()
            .chain(&target_pulls)
            .map(|data| open_key(data))
            .chain(
                source_closes
                    .iter()
                    .chain(&target_closes)
                    .map(|data| close_key(data)),
            )
            .collect::<Vec<_>>();
        if keys.is_empty() {
            return None;
        }
        let valid = keys.iter().collect::<BTreeSet<_>>().len() == keys.len();
        keys.sort(); // Route-set key only; never reorders financial inputs/outputs.
        Some(Self {
            key: format!("{phase}\0{}", keys.join("\u{1}")),
            valid,
            source_pulls,
            target_pulls,
            source_closes,
            target_closes,
        })
    }

    pub(crate) fn pairs_with(&self, other: &Self) -> bool {
        self.valid
            && other.valid
            && self.key == other.key
            && paired_pulls(&self.source_pulls, &other.target_pulls)
            && paired_pulls(&other.source_pulls, &self.target_pulls)
            && paired_closes(&self.source_closes, &other.target_closes)
            && paired_closes(&other.source_closes, &self.target_closes)
    }
}

pub(crate) fn lower_text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_ascii_lowercase()
}

fn order_key(order: &Value) -> String {
    format!(
        "{}\0{}",
        order["orderId"].as_str().unwrap_or_default().trim(),
        lower_text(&order["routeHash"]).trim()
    )
}

fn open_key(data: &Value) -> String {
    format!("open\0{}", order_key(&data["route"]))
}

fn close_key(data: &Value) -> String {
    let binary = data["binary"].as_str().unwrap_or_default();
    format!("close\0{}\0{binary}", order_key(&data["crossJurisdiction"]))
}

/// Both legs of one opening carry the same route, and each creates its own Pull of it.
fn paired_pulls(source: &[&Value], target: &[&Value]) -> bool {
    source.len() == target.len()
        && source
            .iter()
            .all(|left| target.iter().any(|right| left["route"] == right["route"]))
}

fn paired_closes(source: &[&Value], target: &[&Value]) -> bool {
    let target_keys = target
        .iter()
        .map(|data| close_key(data))
        .collect::<Vec<_>>();
    source.len() == target.len()
        && source
            .iter()
            .all(|data| target_keys.contains(&close_key(data)))
}
