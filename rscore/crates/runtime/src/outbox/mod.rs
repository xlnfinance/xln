//! The remote outbox of a Runtime frame: which rows it keeps, and which of them may leave now.
//! Twin of TypeScript `delivery/{identity,pending}.ts`.

mod delivery;
mod merge;
#[cfg(test)]
mod tests;

pub(crate) use delivery::{AtomicPair, RemoteRow, delivery_units};
#[cfg(test)]
pub(crate) use merge::merge_rows;
pub(crate) use merge::{
    bytes, canonical_runtime_id, has_account_proposals, invalid, number, proposal_rank,
    route_identity, text,
};

use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use xln_rscore_batch::AccountId;
use xln_rscore_protocol::hex_util::decode_canonical_hex_bytes;

/// The rows a frame commits: what is still undelivered, then what the frame made. Proposals their sender
/// has settled are dropped, and equal rows become one in the first place. Which of the kept rows wait for
/// another one is decided from the rows alone when they leave (`delivery_units`), so it is never stored.
pub(crate) fn next_outbox(
    replica: &mut crate::RuntimeReplica,
    undelivered: Vec<Value>,
    made: Vec<Value>,
) -> Result<Vec<Value>, String> {
    let mut rows = undelivered;
    rows.extend(made);
    let mut requests = BTreeMap::<[u8; 32], BTreeSet<AccountId>>::new();
    let mut proposals = Vec::new();
    let mut keep = vec![true; rows.len()];
    for (position, row) in rows.iter().enumerate() {
        for input in account_inputs(row).filter(|input| input["kind"] == "ack_frame") {
            let owner = digest(input, "fromEntityId")?;
            let peer = AccountId::from_bytes(digest(input, "toEntityId")?);
            let frame = &input["proposal"]["frame"];
            let height = number(frame, "height")?;
            let hash = input["ack"]
                .is_null()
                .then(|| digest(frame, "stateHash"))
                .transpose()?;
            requests.entry(owner).or_default().insert(peer);
            proposals.push((position, owner, peer, height, hash));
            keep[position] = false;
        }
    }
    if proposals.is_empty() {
        return merge::merge_rows(rows);
    }

    // One ordered parallel read per sender. Never consult the base-only
    // signer index or a speculative root when projecting a committed frame.
    let mut heads = BTreeMap::new();
    for (key, live) in &mut replica.e_replicas {
        let Some(ids) = requests.remove(&key.entity_id) else {
            continue;
        };
        let state = replica
            .state
            .e_replicas
            .get(key)
            .ok_or_else(|| invalid("PROPOSAL_SOURCE_ENTITY_MISSING"))?;
        let selected = live
            .accounts
            .proposal_heads_at(state.accounts_root, &ids)
            .map_err(|error| invalid(&format!("PROPOSAL_SOURCE_ACCOUNT_READ:{error}")))?;
        heads.extend(
            selected
                .into_iter()
                .map(|(id, head)| ((key.entity_id, id), head)),
        );
    }
    for (position, owner, peer, height, hash) in proposals {
        let Some(head) = heads.get(&(owner, peer)) else {
            return Err(invalid(&format!(
                "PROPOSAL_SOURCE_ACCOUNT_MISSING:{owner:?}:{peer:?}:{height}"
            )));
        };
        // An ACK in the same envelope remains owed until the sender has
        // reached this height. Otherwise only the exact pending frame lives.
        keep[position] |= match hash {
            Some(state_hash) => head.pending == Some((height, state_hash)),
            None => head.current_height < height,
        };
    }
    let kept = rows
        .into_iter()
        .zip(keep)
        .filter_map(|(row, keep)| keep.then_some(row));
    merge::merge_rows(kept.collect())
}

fn digest(value: &Value, field: &str) -> Result<[u8; 32], String> {
    decode_canonical_hex_bytes(&text(value, field)?.to_ascii_lowercase())
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| invalid(&format!("FIELD_INVALID:{field}")))
}

fn account_inputs(row: &Value) -> impl Iterator<Item = &Value> {
    let txs = row["entityTxs"].as_array().into_iter().flatten();
    txs.filter(|tx| tx["type"] == "accountInput")
        .map(|tx| &tx["data"])
}
