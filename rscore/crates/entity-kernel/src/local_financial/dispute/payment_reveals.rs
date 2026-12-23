//! A payment settles only from the registry, so a dispute publishes its secrets there
//! (TS `entity/dispute-payment-reveals.ts`).

use super::dispute_arguments::decode_list;
use crate::j_batch::ProofBody;
use crate::paybook::PaybookChanges;
use crate::{EntityFrameEvent, EntityKernelError, EntityStateSlice};
use ethabi::{Token, ethereum_types::U256};
use sha3::{Digest, Keccak256};
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

/// Preimages known for unrevealed `Payment` hashlocks in `body` whose on-chain
/// reveal window (`now_sec <= revealedUntilTimestamp`) is still open.
fn known_payment_reveal_secrets(
    body: &ProofBody,
    state: &EntityStateSlice,
    paybook: &PaybookChanges,
    counterparty: &str,
    clause_evaluator: [u8; 20],
    now_sec: u64,
) -> Result<Vec<[u8; 32]>, EntityKernelError> {
    let malformed = || EntityKernelError::local("dispute", "PAYMENT_REVEAL_CLAUSE");
    let mut secrets = Vec::new();
    for clause in &body.transformers {
        if clause.transformer_address != clause_evaluator {
            continue;
        }
        let batch = decode_list(&clause.encoded_batch, crate::cross_j::delta_batch_param())?;
        let Some(Token::Array(payments)) = batch.first() else {
            return Err(malformed());
        };
        for payment in payments {
            let Token::Tuple(fields) = payment else {
                return Err(malformed());
            };
            let [_, _, Token::Uint(revealed_until), Token::FixedBytes(hash)] = fields.as_slice()
            else {
                return Err(malformed());
            };
            if *revealed_until < U256::from(now_sec) {
                continue;
            }
            let Some(entry) = paybook.entry(state, &hex(hash))? else {
                continue;
            };
            let with_counterparty = [&entry.inbound_entity, &entry.outbound_entity]
                .into_iter()
                .flatten()
                .any(|peer| peer.eq_ignore_ascii_case(counterparty));
            let Some(secret) = entry
                .secret
                .as_deref()
                .filter(|_| with_counterparty && !entry.revealed_on_chain)
            else {
                continue;
            };
            let secret = super::dispute::word(secret, "dispute", "SECRET")?;
            if Keccak256::digest(secret).as_slice() == hash.as_slice()
                && !secrets.contains(&secret)
            {
                secrets.push(secret);
            }
        }
    }
    Ok(secrets)
}

/// Queue every reveal that a disputed body still needs and return how many are new.
/// The caller asks for the broadcast.
pub(crate) fn queue_known_payment_reveals(
    state: &mut EntityStateSlice,
    paybook: &PaybookChanges,
    events: &mut Vec<EntityFrameEvent>,
    counterparty: &str,
    body: &ProofBody,
    clause_evaluator: [u8; 20],
) -> Result<usize, EntityKernelError> {
    let now_sec = state.timestamp / 1_000;
    let secrets = known_payment_reveal_secrets(
        body,
        state,
        paybook,
        counterparty,
        clause_evaluator,
        now_sec,
    )?;
    if secrets.is_empty() {
        return Ok(0);
    }
    let j_state = state.j_batch_state.get_or_insert_with(Default::default);
    let before = j_state.batch.reveal_secrets.len();
    for secret in secrets {
        j_state.add_secret_reveal(clause_evaluator, secret);
    }
    let added = j_state.batch.reveal_secrets.len() - before;
    if added > 0 {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "🔓 Queued {added} immediate payment reveal(s) for disputed {}",
                super::dispute::last4(counterparty)
            ),
        });
    }
    Ok(added)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_financial::dispute_fixtures::{
        TRANSFORMER, clause, known_payment, signed_amount,
    };

    const NEWER: [u8; 32] = [0x62; 32];
    const OLDER: [u8; 32] = [0x61; 32];

    /// Three clauses: no payment, then one payment each, open until second 1,000.
    fn body() -> ProofBody {
        let payment = |secret: [u8; 32]| {
            Token::Tuple(vec![
                Token::Uint(0.into()),
                signed_amount(10),
                Token::Uint(1_000.into()),
                Token::FixedBytes(Keccak256::digest(secret).to_vec()),
            ])
        };
        let clauses = [vec![], vec![payment(NEWER)], vec![payment(OLDER)]];
        crate::proof_body_from_engine(xln_rscore_engine::DisputeProofBody {
            watch_seed: [0x33; 32],
            left_response_seconds: 10,
            right_response_seconds: 20,
            offdeltas: vec![7.into()],
            token_ids: vec![1],
            transformers: clauses
                .into_iter()
                .map(|payments| clause(payments, Vec::new()))
                .collect(),
        })
        .unwrap()
    }

    /// TS "payment reveals follow the payments of the body".
    #[test]
    fn reveals_follow_the_payments_of_the_body() {
        let state = EntityStateSlice::empty(hex(&[0x11; 32]), 130_000);
        let peer = hex(&[0x22; 32]);
        let mut paybook = PaybookChanges::default();
        // Learned in this same Entity frame; the last one is in no clause.
        for secret in [OLDER, NEWER, [0x63; 32]] {
            paybook.put(known_payment(peer.clone(), secret)).unwrap();
        }
        let body = body();
        let known = |paybook: &PaybookChanges, peer: &str, evaluator, now| {
            known_payment_reveal_secrets(&body, &state, paybook, peer, evaluator, now).unwrap()
        };
        assert_eq!(known(&paybook, &peer, TRANSFORMER, 1_000), [NEWER, OLDER]);
        assert!(known(&paybook, &peer, TRANSFORMER, 1_001).is_empty());
        assert!(known(&paybook, &hex(&[0x55; 32]), TRANSFORMER, 1_000).is_empty());
        assert!(known(&paybook, &peer, [0x55; 20], 1_000).is_empty());
        let mut public = known_payment(peer.clone(), NEWER);
        public.revealed_on_chain = true;
        paybook.put(public).unwrap();
        assert_eq!(known(&paybook, &peer, TRANSFORMER, 1_000), [OLDER]);
    }
}
