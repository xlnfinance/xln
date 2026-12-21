//! Bounded readback for the managed loopback H1 load stand.
use super::{RuntimeHttpCommand, RuntimeHttpState, command_response, response};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::net::TcpStream;
use std::sync::mpsc::sync_channel;
use xln_rscore_batch::AccountId;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    hub_entity_id: String,
    counterparty_entity_ids: Vec<String>,
}

/// Match only direct local requests. File-backed launches and forwarded
/// browser requests see the ordinary unknown-route response.
pub(super) fn enabled(state: &RuntimeHttpState, stream: &TcpStream, text: &str) -> bool {
    let (Ok(local), Ok(peer)) = (stream.local_addr(), stream.peer_addr()) else {
        return false;
    };
    if state.managed_h1.is_none() || !local.ip().is_loopback() || !peer.ip().is_loopback() {
        return false;
    }
    let mut host = false;
    let mut json = false;
    for line in text
        .split("\r\n")
        .skip(1)
        .take_while(|line| !line.is_empty())
    {
        let Some((key, value)) = line.split_once(':') else {
            return false;
        };
        let key = key.trim().to_ascii_lowercase();
        match key.as_str() {
            "host" if !host && value.trim().parse().ok() == Some(local) => host = true,
            "content-type" if !json && value.trim().eq_ignore_ascii_case("application/json") => {
                json = true
            }
            "origin" | "forwarded" | "via" | "host" | "content-type" => return false,
            _ if key.starts_with("x-forwarded-") => return false,
            _ => {}
        }
    }
    host && json
}

fn decode(body: &[u8], hub: [u8; 32]) -> Option<Vec<AccountId>> {
    if body.len() > 32 * 1024 || body.iter().find(|byte| !byte.is_ascii_whitespace()) != Some(&b'{')
    {
        return None;
    }
    let request: Request = serde_json::from_slice(body).ok()?;
    if xln_rscore_protocol::hex_util::decode_canonical_hex_array::<32>(&request.hub_entity_id)?
        != hub
        || !(1..=256).contains(&request.counterparty_entity_ids.len())
    {
        return None;
    }
    let mut seen = BTreeSet::new();
    request
        .counterparty_entity_ids
        .iter()
        .map(|text| {
            let bytes = xln_rscore_protocol::hex_util::decode_canonical_hex_array::<32>(text)?;
            (bytes != hub && seen.insert(bytes)).then_some(AccountId::from_bytes(bytes))
        })
        .collect()
}

pub(super) struct Startup {
    pub(super) hub: [u8; 32],
    pub(super) head: Value,
    pub(super) accounts: std::collections::BTreeMap<AccountId, Value>,
}

pub(super) fn serve(
    stream: &mut TcpStream,
    state: &RuntimeHttpState,
    body: &[u8],
    restored: bool,
) -> Result<(), String> {
    let startup = state
        .managed_h1
        .as_ref()
        .ok_or("RRS_ACCOUNT_HEADS_UNAVAILABLE")?;
    let Some(counterparties) = decode(body, startup.hub) else {
        return response(
            stream,
            400,
            &json!({"ok": false, "code":"ACCOUNT_HEADS_BAD_REQUEST"}),
        );
    };
    if restored {
        let Some(rows) = counterparties
            .iter()
            .map(|id| startup.accounts.get(id))
            .collect::<Option<Vec<_>>>()
        else {
            return response(
                stream,
                404,
                &json!({"ok":false,"code":"ACCOUNT_NOT_RESTORED"}),
            );
        };
        return response(
            stream,
            200,
            &json!({
                "ok": true,
                "hubEntityId": format!("0x{}", hex::encode(startup.hub)),
                "runtimeHeight": startup.head["height"],
                "runtimeFrameHash": startup.head["runtimeFrameHash"],
                "accountsRoot": startup.head["accountsRoot"],
                "accounts": rows,
            }),
        );
    }
    let commands = state
        .commands
        .as_ref()
        .ok_or("RRS_RUNTIME_HTTP_COMMANDS_UNAVAILABLE")?;
    let (reply, result) = sync_channel(1);
    commands
        .send(RuntimeHttpCommand::AccountHeads {
            counterparties,
            response: reply,
        })
        .map_err(|_| "RRS_RUNTIME_HTTP_COMMAND_SEND")?;
    command_response(stream, result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_heads_preserve_order_and_reject_invalid_batches() {
        let hub = [0xaa; 32];
        let entity = |n: u32| format!("0x{n:064x}");
        let ids: Vec<_> = (1..=256).rev().map(entity).collect();
        let owner = format!("0x{}", hex::encode(hub));
        let body = |peers: &[String]| {
            serde_json::to_vec(&json!({"hubEntityId":owner, "counterpartyEntityIds":peers}))
                .unwrap()
        };
        let valid = body(&ids);
        let decoded = decode(&valid, hub).unwrap();
        assert_eq!(decoded.len(), 256);
        assert_eq!(
            decoded[0].as_bytes(),
            &xln_rscore_protocol::hex_util::decode_canonical_hex_array::<32>(&entity(256)).unwrap()
        );
        assert_eq!(
            decoded[255].as_bytes(),
            &xln_rscore_protocol::hex_util::decode_canonical_hex_array::<32>(&entity(1)).unwrap()
        );
        assert!(decode(&valid, [0xbb; 32]).is_none());
        assert!(decode(&body(&[]), hub).is_none());
        assert!(decode(&body(std::slice::from_ref(&owner)), hub).is_none());
        assert!(decode(&body(&[entity(2), entity(2)]), hub).is_none());
        assert!(decode(&body(&[entity(15).to_uppercase()]), hub).is_none());
        assert!(decode(&body(&(1..=257).map(entity).collect::<Vec<_>>()), hub).is_none());
        let unknown = json!({"hubEntityId":owner,"counterpartyEntityIds":[entity(1)], "extra":1});
        assert!(decode(&serde_json::to_vec(&unknown).unwrap(), hub).is_none());
    }
}
