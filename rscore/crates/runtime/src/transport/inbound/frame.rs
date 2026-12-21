use serde_json::Value;

use super::super::RuntimeTransportError;
use super::super::crypto::decrypt_session;
use super::super::entity_inputs_frame::{SessionCounters, SessionFrameContext, verify_session_mac};
use super::super::routing::{normalize_entity_id, normalize_runtime_id};
use super::envelope::{InboundEntityInputs, exact_fields, safe_u64, text, typed_array};

/// The authenticated plaintext of one `entity_inputs` message.
pub(in crate::transport) struct OpenedEntityInputs {
    pub(in crate::transport) plaintext: Vec<u8>,
    message_id: String,
    ingress_timestamp: u64,
    transaction_count: u64,
    auth_timestamp: u64,
    encryption_sequence: u64,
}

impl OpenedEntityInputs {
    /// The session accepted this message, so the next one must follow it.
    pub(in crate::transport) fn commit(&self, counters: &mut SessionCounters) {
        counters.auth_timestamp = self.auth_timestamp;
        counters.encryption_sequence = self.encryption_sequence;
    }
}

pub(super) fn decode(
    value: &Value,
    frame: &mut SessionFrameContext<'_>,
) -> Result<InboundEntityInputs, RuntimeTransportError> {
    let opened = open(value, frame)?;
    let batch = super::envelope::decode_envelope(
        &opened.plaintext,
        frame.from,
        frame.to,
        opened.message_id.clone(),
        Some(opened.ingress_timestamp),
    )?;
    if batch.entity_tx_count != opened.transaction_count {
        return Err(RuntimeTransportError::Inbound(format!(
            "frame-tx-count:declared={}:decoded={}",
            opened.transaction_count, batch.entity_tx_count,
        )));
    }
    opened.commit(frame.counters);
    Ok(batch)
}

/// Checks the header, route, order and MAC of a message, then decrypts it.
pub(in crate::transport) fn open(
    value: &Value,
    frame: &SessionFrameContext<'_>,
) -> Result<OpenedEntityInputs, RuntimeTransportError> {
    let object = value
        .as_object()
        .ok_or_else(|| RuntimeTransportError::Inbound("frame-object".into()))?;
    exact_fields(
        object,
        &[
            "v",
            "type",
            "id",
            "from",
            "fromEncryptionPubKey",
            "to",
            "encSeq",
            "timestamp",
            "payload",
            "encrypted",
            "txs",
            "auth",
        ],
        &["entityId"],
        "frame",
    )?;
    if object.get("v").and_then(Value::as_u64) != Some(1)
        || object.get("type").and_then(Value::as_str) != Some("entity_inputs")
        || object.get("encrypted").and_then(Value::as_bool) != Some(true)
    {
        return Err(RuntimeTransportError::Inbound("frame-header".into()));
    }
    let from = normalize_runtime_id(text(object, "from")?)?;
    let to = normalize_runtime_id(text(object, "to")?)?;
    if from != frame.from || to != frame.to {
        return Err(RuntimeTransportError::Inbound("frame-route".into()));
    }
    if text(object, "fromEncryptionPubKey")?.to_ascii_lowercase() != frame.encryption_public_hex {
        return Err(RuntimeTransportError::Inbound("frame-static-key".into()));
    }
    if let Some(entity_id) = object.get("entityId") {
        normalize_entity_id(
            entity_id
                .as_str()
                .ok_or_else(|| RuntimeTransportError::Inbound("frame-entity-id".into()))?,
        )?;
    }
    let message_id = text(object, "id")?;
    if message_id.len() > 512 {
        return Err(RuntimeTransportError::Inbound("frame-id-length".into()));
    }
    let encryption_sequence = safe_u64(object, "encSeq")?;
    if encryption_sequence
        != frame
            .counters
            .encryption_sequence
            .checked_add(1)
            .ok_or_else(|| RuntimeTransportError::Inbound("enc-seq-overflow".into()))?
    {
        return Err(RuntimeTransportError::Inbound("enc-seq-order".into()));
    }
    let ingress_timestamp = safe_u64(object, "timestamp")?;
    let transaction_count = safe_u64(object, "txs")?;
    let auth_timestamp = verify_session_mac(object, frame, "frame")?;
    let ciphertext = typed_array(
        object
            .get("payload")
            .ok_or_else(|| RuntimeTransportError::Inbound("frame-payload".into()))?,
    )?;
    Ok(OpenedEntityInputs {
        plaintext: decrypt_session(&ciphertext, frame.key, encryption_sequence)?,
        message_id: message_id.into(),
        ingress_timestamp,
        transaction_count,
        auth_timestamp,
        encryption_sequence,
    })
}
