//! Structure of a cross-market cohort, shared by outbound pairing and inbound admission. The signed
//! Account frames stay the authority: pairing binds both routes and pull proofs, not merely an order id.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

/// The cross-market work of one Account frame, read from its wire transactions.
pub(crate) struct CrossFrame<'a> {
    pub(crate) key: String,
    /// False when one route appears twice or an opening lacks its resting offer.
    pub(crate) valid: bool,
    source_pulls: Vec<&'a Value>,
    target_pulls: Vec<&'a Value>,
    source_closes: Vec<&'a Value>,
    target_closes: Vec<&'a Value>,
}

impl<'a> CrossFrame<'a> {
    /// `None` for a frame without cross-market work.
    pub(crate) fn read(txs: &'a [Value], phase: &str) -> Option<Self> {
        let data = |kind: &'static str, keep: &dyn Fn(&Value) -> bool| {
            txs.iter()
                .filter(|tx| tx["type"] == kind)
                .map(|tx| &tx["data"])
                .filter(|data| keep(data))
                .collect::<Vec<_>>()
        };
        let pulls = |leg: &str| {
            data("cross_pull_lock", &|pull| {
                pull["crossJurisdiction"]["leg"] == leg
            })
        };
        let closes = |leg: &str| {
            data("cross_pull_close", &|close| {
                close["pullId"] == close["proof"][format!("{leg}PullId")]
            })
        };
        let (source_pulls, target_pulls) = (pulls("source"), pulls("target"));
        let (source_closes, target_closes) = (closes("source"), closes("target"));
        let mut keys = source_pulls
            .iter()
            .chain(&target_pulls)
            .map(|data| format!("open\0{}", open_key(data)))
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
        let offered = |pull: &Value| {
            txs.iter()
                .any(|tx| tx["type"] == "swap_offer" && open_key(&tx["data"]) == open_key(pull))
        };
        let valid = keys.iter().collect::<BTreeSet<_>>().len() == keys.len()
            && (phase != "proposal" || source_pulls.iter().all(|pull| offered(pull)));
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

fn open_key(data: &Value) -> String {
    format!(
        "{}\0{}",
        data["crossJurisdiction"]["orderId"]
            .as_str()
            .unwrap_or_default()
            .trim(),
        lower_text(&data["crossJurisdiction"]["routeHash"]).trim()
    )
}

fn close_key(data: &Value) -> String {
    let proof = &data["proof"];
    let mut key = Map::from_iter([
        ("operation".into(), Value::String("close".into())),
        ("binary".into(), data["binary"].clone()),
    ]);
    for field in [
        "orderId",
        "routeHash",
        "sourcePullId",
        "targetPullId",
        "fillRatio",
        "cumulativeSourceAmount",
        "cumulativeTargetAmount",
        "binaryHash",
        "closeMode",
    ] {
        let value = if matches!(field, "routeHash" | "binaryHash") {
            Value::String(lower_text(&proof[field]))
        } else {
            proof[field].clone()
        };
        key.insert(field.into(), value);
    }
    Value::Object(key).to_string()
}

fn paired_pulls(source: &[&Value], target: &[&Value]) -> bool {
    source.len() == target.len()
        && source.iter().all(|left| {
            let matches = target
                .iter()
                .filter(|right| open_key(left) == open_key(right))
                .collect::<Vec<_>>();
            let [right] = matches.as_slice() else {
                return false;
            };
            let route = &left["crossJurisdictionRoute"];
            route.is_object()
                && route == &right["crossJurisdictionRoute"]
                && left["pullId"] == route["sourcePull"]["pullId"]
                && right["pullId"] == route["targetPull"]["pullId"]
                && lower_text(&left["fullHash"]) == lower_text(&right["fullHash"])
                && lower_text(&left["partialRoot"]) == lower_text(&right["partialRoot"])
        })
}

fn paired_closes(source: &[&Value], target: &[&Value]) -> bool {
    source.len() == target.len()
        && source.iter().all(|left| {
            let matches = target
                .iter()
                .filter(|right| close_key(left) == close_key(right))
                .collect::<Vec<_>>();
            let [right] = matches.as_slice() else {
                return false;
            };
            left["pullId"] == left["proof"]["sourcePullId"]
                && right["pullId"] == right["proof"]["targetPullId"]
        })
}
