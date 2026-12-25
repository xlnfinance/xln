use std::collections::BTreeSet;

use serde_json::{Map, Value, json};

use super::{AbiValue, JWatcherError, ObserveJRange, array, bytes, exact, hex, invalid, object};
use crate::j_watcher::types::MAX_SAFE_INTEGER;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EmptyRpcRange {
    pub from: u64,
    pub to: u64,
    pub scope_hash: [u8; 32],
}

impl EmptyRpcRange {
    pub(crate) fn read(data: &Map<String, Value>) -> Result<Vec<Self>, JWatcherError> {
        let Some(raw) = data.get("emptyRpcRanges") else {
            return Ok(Vec::new());
        };
        let rows = array(raw, "emptyRpcRanges")?;
        if rows.is_empty() {
            return Err(invalid("J_HISTORY_RPC_RANGES_INVALID"));
        }
        rows.iter().map(Self::decode).collect()
    }

    fn decode(raw: &Value) -> Result<Self, JWatcherError> {
        let row = object(raw, "emptyRpcRanges[]")?;
        exact(row, &["from", "to", "scopeHash"], &[], "emptyRpcRanges[]")?;
        let AbiValue::Bytes(hash) = bytes(&row["scopeHash"], "emptyRpcRanges.scopeHash")? else {
            unreachable!()
        };
        Ok(Self {
            from: row["from"]
                .as_u64()
                .ok_or_else(|| invalid("J_HISTORY_RPC_RANGE_FROM"))?,
            to: row["to"]
                .as_u64()
                .ok_or_else(|| invalid("J_HISTORY_RPC_RANGE_TO"))?,
            scope_hash: hash
                .try_into()
                .map_err(|_| invalid("J_HISTORY_RPC_RANGE_SCOPE"))?,
        })
    }

    pub(crate) fn write(data: &mut Map<String, Value>, ranges: &[Self]) {
        if ranges.is_empty() {
            data.remove("emptyRpcRanges");
            return;
        }
        let rows = ranges
            .iter()
            .map(|r| json!({"from": r.from, "to": r.to, "scopeHash": hex(&r.scope_hash)}));
        data.insert("emptyRpcRanges".into(), Value::Array(rows.collect()));
    }

    pub(crate) fn validate_order(ranges: &[Self], tip: u64) -> Result<(), JWatcherError> {
        let mut last = 0;
        for range in ranges {
            if range.from == 0 || range.to < range.from || range.to > tip || tip > MAX_SAFE_INTEGER
            {
                return Err(invalid("J_HISTORY_RPC_RANGE_BOUNDS"));
            }
            if range.from <= last {
                return Err(invalid("J_HISTORY_RPC_RANGES_OVERLAP"));
            }
            last = range.to;
        }
        Ok(())
    }
}

impl ObserveJRange {
    pub(super) fn validate_empty_rpc_ranges(&self) -> Result<(), JWatcherError> {
        if self.empty_rpc_ranges.is_empty() {
            return Ok(());
        }
        EmptyRpcRange::validate_order(&self.empty_rpc_ranges, self.scanned_through_height)?;
        let events: BTreeSet<_> = self.batches.iter().map(|batch| batch.j_height).collect();
        let headers: BTreeSet<_> = self
            .headers
            .iter()
            .flatten()
            .map(|header| header.j_height)
            .collect();
        for range in &self.empty_rpc_ranges {
            let span = range.from..=range.to;
            if let Some(height) = events.range(span.clone()).next() {
                return Err(invalid(format!("J_HISTORY_RPC_RANGE_EVENT:{height}")));
            }
            // Only indexed coverage can bridge unnamed heights. A bare tip or a
            // duplicate header must never stand in for a missing dense header.
            let covered = match self.covered_from {
                Some(first) => first > 0 && first <= range.from,
                None => headers.range(span).count() as u64 == range.to - range.from + 1,
            };
            if !covered {
                return Err(invalid(format!(
                    "J_HISTORY_RPC_RANGE_HEADER:{}",
                    range.from
                )));
            }
        }
        Ok(())
    }
}
