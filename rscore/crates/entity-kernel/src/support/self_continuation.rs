//! One signed Entity frame emits the exact control work the next frame may consume.
//! The key and multiplicity match TypeScript hashSelfContinuationTx and its Map.

use std::collections::BTreeMap;

use sha3::{Digest as _, Keccak256};
use xln_rscore_protocol::{
    CanonicalNumber, CanonicalValue, encode_canonical_consensus_bytes,
    hex_util::encode_hex_prefixed,
};

use crate::{
    CanonicalEntityTx, EntityKernelError, EntityStateSlice, LocalEntityOutput, LocalEntityOutputTx,
    commitment::number, local_tx::is_self_runtime_continuation_kind,
};

fn invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::local("runtimeOutput", detail)
}

fn continuation_hash(tx: &CanonicalEntityTx) -> Result<String, EntityKernelError> {
    let value = CanonicalValue::Object(vec![
        (
            "domain".into(),
            CanonicalValue::String("XLN_SELF_CONTINUATION_V1".into()),
        ),
        (
            "version".into(),
            CanonicalValue::Number(CanonicalNumber::from_u32(1)),
        ),
        (
            "tx".into(),
            CanonicalValue::Object(vec![
                (
                    "type".into(),
                    CanonicalValue::String(tx.kind.as_str().into()),
                ),
                ("data".into(), tx.wire_data.clone()),
            ]),
        ),
    ]);
    let encoded =
        encode_canonical_consensus_bytes(&value).map_err(|error| invalid(error.to_string()))?;
    Ok(encode_hex_prefixed(&Keccak256::digest(encoded)))
}

pub fn canonical_pending_self_continuations(
    pending: &BTreeMap<String, u64>,
) -> Result<CanonicalValue, EntityKernelError> {
    let mut entries = Vec::with_capacity(pending.len());
    for (hash, count) in pending {
        if *count == 0
            || !hash.strip_prefix("0x").is_some_and(|body| {
                body.len() == 64
                    && body
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        {
            return Err(invalid("RUNTIME_OUTPUT_SELF_CONTINUATION_INVALID"));
        }
        entries.push((
            CanonicalValue::String(hash.clone()),
            number("pendingSelfContinuations", *count)?,
        ));
    }
    Ok(CanonicalValue::Map(entries))
}

impl EntityStateSlice {
    /// Called once after all transactions, so this frame cannot authorize itself.
    pub fn record_emitted_self_continuations(
        &mut self,
        outputs: &[LocalEntityOutput],
    ) -> Result<(), EntityKernelError> {
        for output in outputs {
            let target = crate::cross_j::trim_ecmascript(&output.entity_id);
            if target.is_empty()
                || !target.eq_ignore_ascii_case(self.entity_id.trim())
                || !output.entity_txs.iter().all(|tx| matches!(
                    tx, LocalEntityOutputTx::Projected(tx) if is_self_runtime_continuation_kind(tx.kind)
                ))
            {
                continue;
            }
            for tx in &output.entity_txs {
                let LocalEntityOutputTx::Projected(tx) = tx else {
                    continue;
                };
                let count = self
                    .pending_self_continuations
                    .entry(continuation_hash(tx)?)
                    .or_default();
                *count = count
                    .checked_add(1)
                    .filter(|count| *count <= 9_007_199_254_740_991)
                    .ok_or_else(|| invalid("RUNTIME_OUTPUT_SELF_CONTINUATION_COUNT_OVERFLOW"))?;
            }
        }
        Ok(())
    }

    /// Validate the whole wrapper before consuming any count. Keep first-seen
    /// order for the same rejection reason as the TypeScript Map.
    pub(crate) fn consume_self_continuations(
        &mut self,
        txs: &[CanonicalEntityTx],
    ) -> Result<(), EntityKernelError> {
        let mut required = BTreeMap::<String, u64>::new();
        let mut first_seen = Vec::new();
        for tx in txs {
            let hash = continuation_hash(tx)?;
            let count = required.entry(hash.clone()).or_default();
            if *count == 0 {
                first_seen.push((hash, tx.kind));
            }
            *count += 1;
        }
        let mut updates = Vec::with_capacity(first_seen.len());
        for (hash, kind) in first_seen {
            let need = required[&hash];
            let available = self
                .pending_self_continuations
                .get(&hash)
                .copied()
                .unwrap_or(0);
            let remaining = available.checked_sub(need).ok_or_else(|| {
                invalid(format!(
                    "RUNTIME_OUTPUT_SELF_CONTINUATION_UNCOMMITTED:{}:{hash}:{available}<{need}",
                    kind.as_str()
                ))
            })?;
            updates.push((hash, remaining));
        }
        for (hash, remaining) in updates {
            if remaining == 0 {
                self.pending_self_continuations.remove(&hash);
            } else {
                self.pending_self_continuations.insert(hash, remaining);
            }
        }
        Ok(())
    }
}
