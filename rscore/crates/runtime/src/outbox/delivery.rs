//! Which rows leave together and which wait. Twin of TypeScript `groupAtomicCrossJAdmissionOutputs`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::account_inputs;
use crate::cross_j_cohort::{CrossFrame, lower_text};

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct AtomicPair {
    pub(crate) phase: String,
    pub(crate) pair_key: String,
}

/// One outbox row for another Runtime, at its place in the durable frame.
pub(crate) struct RemoteRow {
    pub(crate) index: usize,
    pub(crate) target: String,
    /// Height and timestamp of the Runtime frame that made the row.
    pub(crate) frame: (u64, u64),
    pub(crate) pair: Option<AtomicPair>,
    pub(crate) value: Value,
}

/// Rows, by position, that leave in one envelope or not at all.
pub(crate) struct DeliveryUnit {
    pub(crate) rows: Vec<usize>,
    pub(crate) pair: Option<AtomicPair>,
    pub(crate) held: bool,
}

/// One half of a cross-market cohort. Only a complete cohort may leave.
struct Half<'a> {
    row: usize,
    frame: CrossFrame<'a>,
}

/// Units of every target in the order the targets first appear; inside a target in row order.
pub(crate) fn delivery_units(rows: &[RemoteRow]) -> Result<Vec<DeliveryUnit>, String> {
    let crossing = (0..rows.len())
        .filter(|row| has_cross_proposal(&rows[*row].value))
        .collect::<BTreeSet<_>>();
    let halves = crossing
        .iter()
        .flat_map(|row| halves_of(*row, &rows[*row].value))
        .collect::<Vec<_>>();
    // A peer moving one sibling Entity to another Runtime must not halt delivery
    // planning or crash-loop restart. Per-target grouping below keeps each half
    // alone in its target cohort with `held = true` and holds later rows on its lanes.
    let mut targets = Vec::<Vec<usize>>::new();
    let mut seen = BTreeMap::new();
    for (position, row) in rows.iter().enumerate() {
        let target = *seen.entry(&row.target).or_insert_with(|| {
            targets.push(Vec::new());
            targets.len() - 1
        });
        targets[target].push(position);
    }
    Ok(targets
        .iter()
        .flat_map(|members| target_units(rows, members, &crossing, &halves))
        .collect())
}

fn target_units(
    rows: &[RemoteRow],
    members: &[usize],
    crossing: &BTreeSet<usize>,
    halves: &[Half],
) -> Vec<DeliveryUnit> {
    let mut claimed = BTreeSet::new();
    let mut units = Vec::new();
    let mut marked = BTreeMap::<&AtomicPair, Vec<usize>>::new();
    for row in members {
        if let Some(pair) = &rows[*row].pair {
            marked.entry(pair).or_default().push(*row);
        }
    }
    for (pair, rows) in marked {
        claimed.extend(rows.iter().copied());
        units.push(DeliveryUnit {
            held: rows.len() != 2,
            pair: Some(pair.clone()),
            rows,
        });
    }
    let here = halves
        .iter()
        .filter(|half| members.binary_search(&half.row).is_ok())
        .collect::<Vec<_>>();
    for (left, right, pair_key) in sibling_pairs(rows, &here) {
        if !claimed.contains(&left) && !claimed.contains(&right) {
            claimed.extend([left, right]);
            let phase = "proposal".into();
            units.push(DeliveryUnit {
                rows: vec![left, right],
                pair: Some(AtomicPair { phase, pair_key }),
                held: false,
            });
        }
    }
    units.extend(
        members
            .iter()
            .filter(|row| !claimed.contains(row))
            .map(|row| DeliveryUnit {
                rows: vec![*row],
                pair: None,
                held: crossing.contains(row),
            }),
    );
    units.sort_by_key(|unit| unit.rows[0]);
    hold_lanes(rows, &mut units);
    units
}

/// An incomplete half holds only later rows of its own Account. Were it to hold the recipient, the sibling
/// could never finish the frame that keeps the other half back.
fn hold_lanes(rows: &[RemoteRow], units: &mut [DeliveryUnit]) {
    if units.iter().all(|unit| !unit.held) {
        return;
    }
    let mut held = BTreeSet::new();
    for unit in units {
        let lanes = unit
            .rows
            .iter()
            .flat_map(|row| account_inputs(&rows[*row].value))
            .map(|input| {
                (
                    lower_text(&input["fromEntityId"]),
                    lower_text(&input["toEntityId"]),
                )
            })
            .collect::<Vec<_>>();
        if unit.held || lanes.iter().any(|lane| held.contains(lane)) {
            unit.held = true;
            held.extend(lanes);
        }
    }
}

/// Each half with the only other one it fits. Halves of one Runtime frame go first: two cohorts of the same
/// routes are told apart by nothing else. A half that fits two others stays alone.
fn sibling_pairs(rows: &[RemoteRow], halves: &[&Half]) -> Vec<(usize, usize, String)> {
    let mut claimed = BTreeSet::new();
    let mut pairs = Vec::new();
    for same_frame in [true, false] {
        for (position, left) in halves.iter().enumerate() {
            if claimed.contains(&left.row) {
                continue;
            }
            let own = &rows[left.row];
            let mut fits = halves[position + 1..].iter().filter(|right| {
                let other = &rows[right.row];
                !claimed.contains(&right.row)
                    && (!same_frame || own.frame == other.frame)
                    && lower_text(&own.value["entityId"]) != lower_text(&other.value["entityId"])
                    && lower_text(&own.value["from"]) == lower_text(&other.value["from"])
                    && left.frame.pairs_with(&right.frame)
            });
            if let (Some(right), None) = (fits.next(), fits.next()) {
                claimed.extend([left.row, right.row]);
                pairs.push((left.row, right.row, left.frame.key.clone()));
            }
        }
    }
    pairs
}

fn halves_of(row: usize, value: &Value) -> impl Iterator<Item = Half<'_>> {
    proposed_txs(value).filter_map(move |txs| {
        let frame = CrossFrame::read(txs, "proposal")?;
        Some(Half { row, frame })
    })
}

fn has_cross_proposal(value: &Value) -> bool {
    proposed_txs(value)
        .flatten()
        .any(|tx| tx["type"] == "cross_pull_close" || tx["type"] == "cross_pull_lock")
}

/// The frames that leave in pairs. A frame of an order that is over travels alone.
fn proposed_txs(value: &Value) -> impl Iterator<Item = &Vec<Value>> {
    account_inputs(value)
        .filter(|input| input["openingRefusal"].is_null())
        .filter_map(|input| input["proposal"]["frame"]["accountTxs"].as_array())
}
