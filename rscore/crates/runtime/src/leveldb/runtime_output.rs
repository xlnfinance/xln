//! Runtime outbox of one frame: its ordered index and the bodies it references.

use serde_json::Value;
use sha2::{Digest as _, Sha256};

use crate::storage::native::MAX_OUTPUT_ROWS;
use crate::storage::outbox_index::{OutputIndexError, output_body_key, read_output_index};

use super::{RuntimeLevelDbError, RuntimeWalReader, hex, parse_digest};

const OUTBOX_DIGEST_DOMAIN: &[u8] = b"xln.runtime.outbox.v1";

impl From<OutputIndexError> for RuntimeLevelDbError {
    fn from(error: OutputIndexError) -> Self {
        Self::Output(format!("OUTPUT_INDEX:{}", error.0))
    }
}

fn verify_output_digest(actual: [u8; 32], expected_text: &str) -> Result<(), RuntimeLevelDbError> {
    let expected = parse_digest(expected_text)?;
    if actual == expected {
        Ok(())
    } else {
        Err(RuntimeLevelDbError::Digest {
            expected: format!("0x{}", hex(&expected)),
            actual: format!("0x{}", hex(&actual)),
        })
    }
}

fn account_inputs_in_tx(value: &Value, depth: usize) -> Result<u64, RuntimeLevelDbError> {
    if depth > 16 {
        return Err(RuntimeLevelDbError::Output(
            "OUTPUT_TX_NESTING_LIMIT".into(),
        ));
    }
    let object = value
        .as_object()
        .ok_or_else(|| RuntimeLevelDbError::Output("OUTPUT_TX_OBJECT".into()))?;
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| RuntimeLevelDbError::Output("OUTPUT_TX_TYPE".into()))?;
    let own = u64::from(kind == "accountInput");
    let Some(data) = object.get("data").and_then(Value::as_object) else {
        return Ok(own);
    };
    let children = match kind {
        "entityCommand" => data.get("txs"),
        "runtimeOutput" => data.get("entityTxs"),
        "propose" => data
            .get("action")
            .and_then(Value::as_object)
            .filter(|action| {
                action.get("type").and_then(Value::as_str) == Some("entity_transaction")
            })
            .and_then(|action| action.get("data"))
            .and_then(Value::as_object)
            .and_then(|action| action.get("txs")),
        _ => None,
    };
    let Some(children) = children else {
        return Ok(own);
    };
    children
        .as_array()
        .ok_or_else(|| RuntimeLevelDbError::Output("OUTPUT_TX_CHILDREN".into()))?
        .iter()
        .try_fold(own, |count, child| {
            count
                .checked_add(account_inputs_in_tx(child, depth + 1)?)
                .ok_or_else(|| RuntimeLevelDbError::Output("OUTPUT_INPUT_COUNT_OVERFLOW".into()))
        })
}

pub fn account_input_count(outputs: &[Value]) -> Result<u64, RuntimeLevelDbError> {
    outputs.iter().try_fold(0_u64, |count, output| {
        let txs = output
            .as_object()
            .and_then(|value| value.get("entityTxs"))
            .map(|value| {
                value
                    .as_array()
                    .ok_or_else(|| RuntimeLevelDbError::Output("OUTPUT_ENTITY_TXS".into()))
            })
            .transpose()?
            .map(Vec::as_slice)
            .unwrap_or_default();
        txs.iter().try_fold(count, |nested, tx| {
            nested
                .checked_add(account_inputs_in_tx(tx, 0)?)
                .ok_or_else(|| RuntimeLevelDbError::Output("OUTPUT_INPUT_COUNT_OVERFLOW".into()))
        })
    })
}

impl RuntimeWalReader {
    pub fn runtime_output_account_inputs(
        &mut self,
        height: u64,
        count: usize,
        expected_digest: &str,
    ) -> Result<u64, RuntimeLevelDbError> {
        account_input_count(&self.runtime_outputs(height, count, expected_digest)?)
    }

    pub fn runtime_outputs(
        &mut self,
        height: u64,
        count: usize,
        expected_digest: &str,
    ) -> Result<Vec<Value>, RuntimeLevelDbError> {
        self.runtime_output_bytes(height, count, expected_digest)?
            .into_iter()
            .map(|bytes| crate::decode_storage_payload(&bytes).map_err(Into::into))
            .collect()
    }

    pub(crate) fn runtime_output_bytes(
        &mut self,
        height: u64,
        count: usize,
        expected_digest: &str,
    ) -> Result<Vec<Vec<u8>>, RuntimeLevelDbError> {
        let outputs = self.runtime_output_rows(height)?;
        verified_output_bytes(count, expected_digest, outputs)
    }

    /// Bodies of the outbox at `height`, in order, without digest work. The
    /// index of the last height read is kept, so a sequential replay applies
    /// one delta per frame.
    pub(super) fn runtime_output_rows(
        &mut self,
        height: u64,
    ) -> Result<Vec<Vec<u8>>, RuntimeLevelDbError> {
        let known = self.output_index.take();
        let index = read_output_index(
            &mut |key| self.bounded_bytes_or_none(key),
            height,
            known.as_ref(),
        )?
        .ok_or_else(|| RuntimeLevelDbError::Output(format!("OUTPUT_INDEX:MISSING:{height}")))?;
        let outputs = index
            .refs
            .iter()
            .map(|reference| self.required_bounded_bytes(&output_body_key(reference)))
            .collect::<Result<Vec<_>, _>>()?;
        self.output_index = Some(index);
        Ok(outputs)
    }
}

/// Fold and verify the outbox digest over already-read rows. The digest
/// binds count, per-row length and bytes; a consumer that needs a decoded
/// value decodes it at use site.
pub(crate) fn verified_output_bytes(
    count: usize,
    expected_digest: &str,
    outputs: Vec<Vec<u8>>,
) -> Result<Vec<Vec<u8>>, RuntimeLevelDbError> {
    if count > MAX_OUTPUT_ROWS {
        return Err(RuntimeLevelDbError::Output(format!(
            "OUTPUT_COUNT_MAX:{count}"
        )));
    }
    if outputs.len() != count {
        return Err(RuntimeLevelDbError::Output(format!(
            "OUTPUT_COUNT:expected={count}:actual={}",
            outputs.len()
        )));
    }
    let mut digest = Sha256::new();
    digest.update(OUTBOX_DIGEST_DOMAIN);
    digest.update(
        u32::try_from(count)
            .map_err(|_| RuntimeLevelDbError::Output(format!("OUTPUT_COUNT:{count}")))?
            .to_be_bytes(),
    );
    for bytes in &outputs {
        let length = u32::try_from(bytes.len()).map_err(|_| {
            RuntimeLevelDbError::Output(format!("OUTPUT_BYTES_MAX:{}", bytes.len()))
        })?;
        digest.update(length.to_be_bytes());
        digest.update(bytes);
    }
    verify_output_digest(digest.finalize().into(), expected_digest)?;
    Ok(outputs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_input_counter_walks_only_canonical_nested_entity_transactions() {
        let output = serde_json::json!({
            "entityTxs": [{
                "type": "runtimeOutput",
                "data": { "entityTxs": [{ "type": "accountInput", "data": {} }] }
            }]
        });
        assert_eq!(account_input_count(&[output]).expect("count"), 1);
    }

    #[test]
    fn canonical_prefixed_runtime_output_digest_compares_as_raw_bytes() {
        let actual = [0xab_u8; 32];
        let expected = format!("0x{}", hex(&actual));
        verify_output_digest(actual, &expected).expect("canonical digest");
        assert!(matches!(
            verify_output_digest(actual, &expected[2..]),
            Err(RuntimeLevelDbError::Output(detail)) if detail == "DIGEST"
        ));
    }
}
