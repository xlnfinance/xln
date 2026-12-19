//! Values that the dispute command tests and the dispute event tests share.

use ethabi::Token;
use xln_rscore_protocol::hex_util::encode_hex_prefixed;

use crate::j_batch::JBatch;
use crate::{EntityFrameEvent, EntityStateSlice, PaybookEntry};

pub(crate) const TRANSFORMER: [u8; 20] = [0x44; 20];

pub(crate) fn signed_amount(value: u64) -> Token {
    Token::Tuple(vec![Token::Bool(false), Token::Uint(value.into())])
}

/// One Transformer clause with these payments and Pulls.
pub(crate) fn clause(
    payments: Vec<Token>,
    pulls: Vec<Token>,
) -> xln_rscore_engine::DisputeTransformerClause {
    xln_rscore_engine::DisputeTransformerClause {
        transformer_address: TRANSFORMER,
        allowances: Vec::new(),
        encoded_batch: ethabi::encode(&[Token::Tuple(vec![
            Token::Array(payments),
            Token::Array(Vec::new()),
            Token::Array(pulls),
            Token::Array(Vec::new()),
        ])]),
    }
}

/// A payment from `payer` whose preimage this Entity knows.
pub(crate) fn known_payment(payer: String, secret: [u8; 32]) -> PaybookEntry {
    let hashlock = <sha3::Keccak256 as sha3::Digest>::digest(secret);
    PaybookEntry {
        hashlock: encode_hex_prefixed(&hashlock),
        secret: Some(encode_hex_prefixed(&secret)),
        inbound_entity: Some(payer),
        outbound_entity: None,
        description: None,
        token_id: Some(1),
        amount: Some(10.into()),
        sender_lock_amount: None,
        started_at_ms: Some(1),
        originated: false,
        inbound_settled: false,
        outbound_settled: false,
        secret_ack_pending: false,
        secret_ack_started_at: None,
        secret_ack_deadline_at: None,
        revealed_on_chain: false,
        pending_fee: None,
        created_timestamp: 1,
    }
}

pub(crate) fn draft(state: &EntityStateSlice) -> JBatch {
    state
        .j_batch_state
        .as_ref()
        .map(|j_state| j_state.batch.clone())
        .unwrap_or_default()
}

pub(crate) fn messages(events: &[EntityFrameEvent]) -> Vec<&str> {
    events
        .iter()
        .map(|event| match event {
            EntityFrameEvent::Status { message } => message.as_str(),
            EntityFrameEvent::Text { .. } => panic!("unexpected text event"),
        })
        .collect()
}
