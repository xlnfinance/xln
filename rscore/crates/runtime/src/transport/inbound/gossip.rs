use serde_json::Value;

use super::super::RuntimeTransportError;
use super::super::entity_inputs_frame::{SessionFrameContext, verify_session_mac};
use super::InboundGossipAnnouncement;
use super::envelope::{exact_fields, safe_u64, text};

const MAX_PROFILES: usize = 1_000;

pub(super) fn decode(
    value: &Value,
    frame: &mut SessionFrameContext<'_>,
) -> Result<InboundGossipAnnouncement, RuntimeTransportError> {
    let object = value
        .as_object()
        .ok_or_else(|| RuntimeTransportError::Inbound("gossip-object".into()))?;
    exact_fields(
        object,
        &[
            "v",
            "type",
            "id",
            "from",
            "fromEncryptionPubKey",
            "to",
            "timestamp",
            "payload",
            "auth",
        ],
        &[],
        "gossip",
    )?;
    if object.get("v").and_then(Value::as_u64) != Some(1)
        || object.get("type").and_then(Value::as_str) != Some("gossip_announce")
    {
        return Err(RuntimeTransportError::Inbound("gossip-header".into()));
    }
    if text(object, "from")? != frame.from || text(object, "to")? != frame.to {
        return Err(RuntimeTransportError::Inbound("gossip-route".into()));
    }
    if text(object, "fromEncryptionPubKey")?.to_ascii_lowercase() != frame.encryption_public_hex {
        return Err(RuntimeTransportError::Inbound("gossip-static-key".into()));
    }
    let id = text(object, "id")?;
    if id.is_empty() || id.len() > 512 {
        return Err(RuntimeTransportError::Inbound("gossip-id".into()));
    }
    safe_u64(object, "timestamp")?;
    let auth_timestamp = verify_session_mac(object, frame, "gossip")?;
    let payload = object
        .get("payload")
        .and_then(Value::as_object)
        .ok_or_else(|| RuntimeTransportError::Inbound("gossip-payload".into()))?;
    exact_fields(
        payload,
        &["profiles", "jurisdictions"],
        &[],
        "gossip-payload",
    )?;
    let profiles = payload
        .get("profiles")
        .and_then(Value::as_array)
        .filter(|profiles| profiles.len() <= MAX_PROFILES)
        .ok_or_else(|| RuntimeTransportError::Inbound("gossip-profiles".into()))?
        .clone();
    let jurisdictions = payload
        .get("jurisdictions")
        .and_then(Value::as_array)
        .ok_or_else(|| RuntimeTransportError::Inbound("gossip-jurisdictions".into()))?;
    if !jurisdictions.is_empty() {
        return Err(RuntimeTransportError::Inbound(
            "gossip-jurisdictions-unsupported".into(),
        ));
    }
    frame.counters.auth_timestamp = auth_timestamp;
    Ok(InboundGossipAnnouncement {
        peer_runtime_id: frame.from.into(),
        profiles,
    })
}
