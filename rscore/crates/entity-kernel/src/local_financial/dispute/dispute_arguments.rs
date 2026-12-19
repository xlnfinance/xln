//! Positional ClauseEvaluator evidence for one disputed Account: the exact
//! swap fills and the HTLC preimages (TS `protocol/dispute/arguments.ts`).

use super::LocalAccountFinancialView;
use crate::j_batch::ProofBody;
use crate::paybook::PaybookChanges;
use crate::{EntityKernelError, EntityStateSlice};
use ethabi::{ParamType, Token, ethereum_types::U256};
use num_bigint::BigInt;
use sha3::{Digest, Keccak256};
use std::collections::BTreeMap;
use xln_rscore_batch::ResidentAccountDisputeView;
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

/// `J_BATCH_CONTRACT_LIMITS.maxDisputeStarterArgumentsBytes`.
const MAX_ARGUMENT_BYTES: usize = 64 * 1024;
const MAX_CLAUSE_SECRETS: usize = 64;

type Secret = [u8; 32];
/// `(give, want)` of `ClauseEvaluator.SwapFill`.
type SwapFill = (U256, U256);

fn invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::local("dispute", detail.into())
}

fn clause_list_param() -> ParamType {
    ParamType::Array(Box::new(ParamType::Bytes))
}

fn arguments_param() -> ParamType {
    ParamType::Tuple(vec![
        ParamType::Array(Box::new(ParamType::Tuple(vec![
            ParamType::Uint(256),
            ParamType::Uint(256),
        ]))),
        ParamType::Array(Box::new(ParamType::FixedBytes(32))),
    ])
}

fn decode_list(encoded: &[u8], param: ParamType) -> Result<Vec<Token>, EntityKernelError> {
    if encoded.is_empty() {
        return Ok(Vec::new());
    }
    let decoded = ethabi::decode(&[param], encoded).map_err(|error| invalid(error.to_string()))?;
    match decoded.into_iter().next() {
        Some(Token::Array(items) | Token::Tuple(items)) => Ok(items),
        _ => Err(invalid("DISPUTE_ARGUMENT_TUPLE")),
    }
}

fn argument_tuple(fills: &[SwapFill], secrets: &[Secret]) -> Vec<u8> {
    ethabi::encode(&[Token::Tuple(vec![
        Token::Array(
            fills
                .iter()
                .map(|(give, want)| Token::Tuple(vec![Token::Uint(*give), Token::Uint(*want)]))
                .collect(),
        ),
        Token::Array(
            secrets
                .iter()
                .map(|secret| Token::FixedBytes(secret.to_vec()))
                .collect(),
        ),
    ])])
}

fn decode_arguments(encoded: &[u8]) -> Result<(Vec<SwapFill>, Vec<Secret>), EntityKernelError> {
    if encoded.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    let fields = decode_list(encoded, arguments_param())?;
    let [Token::Array(fills), Token::Array(secrets)] = fields.as_slice() else {
        return Err(invalid("DISPUTE_ARGUMENT_FIELDS"));
    };
    let fills = fills
        .iter()
        .map(|fill| match fill {
            Token::Tuple(fields) => match fields.as_slice() {
                [Token::Uint(give), Token::Uint(want)] => Ok((*give, *want)),
                _ => Err(invalid("DISPUTE_ARGUMENT_FILL")),
            },
            _ => Err(invalid("DISPUTE_ARGUMENT_FILL")),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let secrets = secrets
        .iter()
        .map(|secret| match secret {
            Token::FixedBytes(bytes) => bytes
                .as_slice()
                .try_into()
                .map_err(|_| invalid("DISPUTE_ARGUMENT_SECRET")),
            _ => Err(invalid("DISPUTE_ARGUMENT_SECRET")),
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok((fills, secrets))
}

/// Optional evidence must never stop a dispute: what the contract would refuse
/// is sent as empty (TS `sanitizeOptionalDisputeArgument`).
pub(super) fn sanitized(arguments: Vec<u8>) -> Vec<u8> {
    let usable = arguments.len() <= MAX_ARGUMENT_BYTES
        && ethabi::decode(&[clause_list_param()], &arguments).is_ok();
    if usable { arguments } else { Vec::new() }
}

/// Preimages of exactly these hashlocks that this Entity learned from its
/// payments with `counterparty`, in hashlock order.
fn known_secrets(
    state: &EntityStateSlice,
    paybook: &PaybookChanges,
    hashlocks: &[String],
    counterparty: &str,
) -> Result<Vec<Secret>, EntityKernelError> {
    let mut secrets = Vec::new();
    for hashlock in hashlocks {
        let Some(entry) = paybook.entry(state, hashlock)? else {
            continue;
        };
        let peer = counterparty.to_ascii_lowercase();
        if entry
            .inbound_entity
            .as_deref()
            .map(str::to_ascii_lowercase)
            .as_deref()
            != Some(peer.as_str())
            && entry
                .outbound_entity
                .as_deref()
                .map(str::to_ascii_lowercase)
                .as_deref()
                != Some(peer.as_str())
        {
            continue;
        }
        let Some(secret) = entry.secret.as_deref() else {
            continue;
        };
        let secret = super::dispute::word(secret, "dispute", "SECRET")?;
        let digest: [u8; 32] = Keccak256::digest(secret).into();
        if hex(&digest) == hashlock.to_ascii_lowercase() && !secrets.contains(&secret) {
            secrets.push(secret);
        }
    }
    Ok(secrets)
}

fn build_own_arguments(
    state: &EntityStateSlice,
    owner_is_left: bool,
    swap_offers: &[xln_rscore_engine::SwapOfferSnapshot],
    swap_fills: &BTreeMap<String, (BigInt, BigInt)>,
    payment_hashlocks: &[String],
    proof: &xln_rscore_engine::DisputeProofBody,
    counterparty: &str,
) -> Result<Vec<u8>, EntityKernelError> {
    let word = |value: &BigInt| {
        crate::j_batch::nonnegative_u256(value, "swapFill")
            .map_err(|error| invalid(error.to_string()))
    };
    let mut offers = swap_offers
        .iter()
        .filter(|offer| offer.cross_jurisdiction.is_none() && offer.maker_is_left != owner_is_left)
        .collect::<Vec<_>>();
    offers.sort_by(|left, right| left.offer_id.cmp(&right.offer_id));
    let fills = offers
        .iter()
        .map(|offer| match swap_fills.get(&offer.offer_id) {
            Some((give, want)) => Ok((word(give)?, word(want)?)),
            None => Ok(SwapFill::default()),
        })
        .collect::<Result<Vec<_>, EntityKernelError>>()?;
    let secrets = known_secrets(
        state,
        &PaybookChanges::default(),
        payment_hashlocks,
        counterparty,
    )?;
    if secrets.is_empty() && fills.iter().all(|fill| *fill == SwapFill::default()) {
        return Ok(Vec::new());
    }
    let mut rest = fills.as_slice();
    let mut clauses = Vec::new();
    // Solidity restarts its swap index in every clause, so each clause gets
    // only the fills of its own swaps.
    for clause in &proof.transformers {
        let (payments, left, right) = clause
            .argument_counts()
            .map_err(|error| invalid(error.to_string()))?;
        if payments + left + right == 0 {
            clauses.push(Token::Bytes(Vec::new()));
            continue;
        }
        let (own, tail) = rest
            .split_at_checked(if owner_is_left { left } else { right })
            .ok_or_else(|| invalid("DISPUTE_ARGUMENT_SWAP_COUNT_MISMATCH"))?;
        rest = tail;
        clauses.push(Token::Bytes(argument_tuple(own, &secrets)));
    }
    if !rest.is_empty() {
        return Err(invalid("DISPUTE_ARGUMENT_SWAP_COUNT_MISMATCH"));
    }
    while matches!(clauses.last(), Some(Token::Bytes(bytes)) if bytes.is_empty()) {
        clauses.pop();
    }
    if clauses.is_empty() {
        return Ok(Vec::new());
    }
    Ok(sanitized(ethabi::encode(&[Token::Array(clauses)])))
}

/// This Entity's arguments for its committed ProofBody: fills of the offers
/// the peer made, and the preimages this Entity knows.
pub(super) fn own_arguments(
    state: &EntityStateSlice,
    dispute: &ResidentAccountDisputeView,
    counterparty: &str,
) -> Result<Vec<u8>, EntityKernelError> {
    let proof = dispute
        .proof_body
        .as_ref()
        .map_err(|error| invalid(error.to_string()))?;
    build_own_arguments(
        state,
        dispute.owner_is_left,
        &dispute.swap_offers,
        &dispute.pending_swap_fills,
        &dispute.payment_hashlocks,
        proof,
        counterparty,
    )
}

/// Starter-side arguments & commitment for our unACKed `pendingFrame` branch (H1).
pub(super) fn own_pending_arguments(
    state: &EntityStateSlice,
    dispute: &ResidentAccountDisputeView,
    counterparty: &str,
) -> Result<(Vec<u8>, [u8; 32]), EntityKernelError> {
    let (Some(pending), Some(post_pending)) = (
        dispute.pending_dispute.as_ref(),
        dispute.post_pending.as_ref(),
    ) else {
        return Ok((Vec::new(), [0_u8; 32]));
    };
    let Ok(proof) = post_pending.proof_body.as_ref() else {
        return Ok((Vec::new(), [0_u8; 32]));
    };
    let Ok(body) = crate::j_batch::proof_body_from_engine(proof.clone()) else {
        return Ok((Vec::new(), [0_u8; 32]));
    };
    if !matches!(crate::j_batch::proof_body_hash(&body), Ok(hash) if hash == pending.proof_body_hash)
    {
        return Ok((Vec::new(), [0_u8; 32]));
    }
    let counter_args = build_own_arguments(
        state,
        dispute.owner_is_left,
        &post_pending.swap_offers,
        &post_pending.mempool_swap_fills,
        &post_pending.payment_hashlocks,
        proof,
        counterparty,
    )?;
    if counter_args.is_empty() {
        return Ok((Vec::new(), [0_u8; 32]));
    }
    let commitment: [u8; 32] = Keccak256::digest(ethabi::encode(&[
        Token::Uint(U256::from(pending.nonce)),
        Token::Bool(pending.proposer_is_left),
        Token::FixedBytes(pending.proof_body_hash.to_vec()),
    ]))
    .into();
    Ok((counter_args, commitment))
}

/// Preimages that the submitter's arguments reveal in the ClauseEvaluator
/// clauses of the body the chain chose. Solidity reads malformed arguments as
/// empty, so they reveal nothing here either.
pub(crate) fn revealed_secrets(
    arguments: &[&[u8]],
    body: &ProofBody,
    clause_evaluator: [u8; 20],
) -> Vec<Secret> {
    let mut secrets = Vec::new();
    for arguments in arguments {
        let clauses = decode_list(arguments, clause_list_param()).unwrap_or_default();
        for (clause, argument) in body.transformers.iter().zip(clauses) {
            let Token::Bytes(argument) = argument else {
                continue;
            };
            if clause.transformer_address != clause_evaluator {
                continue;
            }
            let (_, revealed) = decode_arguments(&argument).unwrap_or_default();
            for secret in revealed {
                if !secrets.contains(&secret) {
                    secrets.push(secret);
                }
            }
        }
    }
    secrets
}

// N8's authenticated clauses own positions. Never borrow N7 swap fills when
// Alice supplies an unpublished preimage omitted from Bob's committed start.
pub(crate) fn refresh_dispute_secret_arguments(
    body: &ProofBody,
    existing: &[u8],
    state: &EntityStateSlice,
    paybook: &PaybookChanges,
    counterparty: &str,
    clause_evaluator: [u8; 20],
) -> Result<Vec<u8>, EntityKernelError> {
    let previous = decode_list(existing, clause_list_param())?;
    let mut changed = false;
    let mut clauses = Vec::with_capacity(body.transformers.len());
    for index in 0..body.transformers.len() {
        let original = match previous.get(index) {
            Some(Token::Bytes(bytes)) => bytes.clone(),
            None => Vec::new(),
            _ => return Err(invalid("DISPUTE_ARGUMENT_BYTES")),
        };
        clauses.push(Token::Bytes(original));
    }
    for (index, clause) in body.transformers.iter().enumerate() {
        let original = match clauses.get(index) {
            Some(Token::Bytes(bytes)) => bytes.clone(),
            _ => Vec::new(),
        };
        if clause.transformer_address != clause_evaluator {
            continue;
        }
        let batch = decode_list(&clause.encoded_batch, crate::cross_j::delta_batch_param())?;
        let Some(Token::Array(payments)) = batch.first() else {
            return Err(invalid("DISPUTE_ARGUMENT_PAYMENTS"));
        };
        let hashlocks = payments
            .iter()
            .map(|payment| {
                let Token::Tuple(fields) = payment else {
                    return Err(invalid("DISPUTE_ARGUMENT_PAYMENT"));
                };
                let Some(Token::FixedBytes(hash)) = fields.get(3) else {
                    return Err(invalid("DISPUTE_ARGUMENT_HASHLOCK"));
                };
                Ok(hex(hash))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let known = known_secrets(state, paybook, &hashlocks, counterparty)?;
        if known.is_empty() {
            continue;
        }
        let (fills, mut secrets) = decode_arguments(&original)?;
        let mut clause_changed = false;
        for secret in known {
            if secrets.contains(&secret) || secrets.len() >= MAX_CLAUSE_SECRETS {
                continue;
            }
            let mut trial_secrets = secrets.clone();
            trial_secrets.push(secret);
            let encoded_clause = argument_tuple(&fills, &trial_secrets);
            let mut trial_clauses = clauses.clone();
            trial_clauses[index] = Token::Bytes(encoded_clause.clone());
            if ethabi::encode(&[Token::Array(trial_clauses)]).len() > MAX_ARGUMENT_BYTES {
                break;
            }
            secrets.push(secret);
            clauses[index] = Token::Bytes(encoded_clause);
            clause_changed = true;
        }
        if clause_changed {
            changed = true;
        }
    }
    Ok(if changed {
        let refreshed = sanitized(ethabi::encode(&[Token::Array(clauses)]));
        if refreshed.is_empty() && !existing.is_empty() {
            existing.to_vec()
        } else {
            refreshed
        }
    } else {
        existing.to_vec()
    })
}

/// Build pre-freeze `swapFills` arguments matched against `body`'s open
/// counterparty-owned `Swap` clauses so a non-starter exit for an unACKed
/// frame preserves its `swap_resolve` fills (TS `buildStartedExitSwapArguments`).
pub(crate) fn started_exit_swap_arguments(
    body: &ProofBody,
    view: &ResidentAccountDisputeView,
    clause_evaluator: [u8; 20],
    own_pending_selected: bool,
) -> Result<Vec<u8>, EntityKernelError> {
    let (offer_slice, fill_map) = match (own_pending_selected, view.post_pending.as_ref()) {
        (true, Some(post_pending)) => (
            post_pending.swap_offers.as_slice(),
            &post_pending.mempool_swap_fills,
        ),
        _ => (view.swap_offers.as_slice(), &view.pending_swap_fills),
    };
    if fill_map.is_empty() {
        return Ok(Vec::new());
    }
    let word = |value: &BigInt| {
        crate::j_batch::nonnegative_u256(value, "swapFill")
            .map_err(|error| invalid(error.to_string()))
    };
    let mut candidates = offer_slice
        .iter()
        .filter(|offer| {
            offer.cross_jurisdiction.is_none() && offer.maker_is_left != view.owner_is_left
        })
        .collect::<Vec<_>>();
    candidates.sort_by(|left, right| left.offer_id.cmp(&right.offer_id));
    let mut used = vec![false; candidates.len()];
    let mut has_nonzero = false;
    let mut clauses = Vec::new();
    for clause in &body.transformers {
        if clause.transformer_address != clause_evaluator {
            clauses.push(Token::Bytes(Vec::new()));
            continue;
        }
        let batch = decode_list(&clause.encoded_batch, crate::cross_j::delta_batch_param())?;
        let Some(Token::Array(swaps)) = batch.get(1) else {
            return Err(invalid("DISPUTE_ARGUMENT_SWAPS"));
        };
        let mut own_fills = Vec::new();
        for swap in swaps {
            let Token::Tuple(fields) = swap else {
                return Err(invalid("DISPUTE_ARGUMENT_SWAP"));
            };
            let [
                Token::Uint(flags),
                Token::Uint(add_idx),
                Token::Uint(add_amount),
                Token::Uint(sub_idx),
                Token::Uint(sub_amount),
            ] = fields.as_slice()
            else {
                return Err(invalid("DISPUTE_ARGUMENT_SWAP_FIELDS"));
            };
            let owner_is_left = (flags.low_u64() & 1) != 0;
            if owner_is_left == view.owner_is_left {
                continue;
            }
            let token_at = |idx: U256| -> Option<u32> {
                if idx > U256::from(usize::MAX) {
                    return None;
                }
                let raw = body.token_ids.get(idx.low_u64() as usize)?;
                if *raw > U256::from(u32::MAX) {
                    return None;
                }
                Some(raw.low_u32())
            };
            let (Some(give_token), Some(want_token)) = (token_at(*add_idx), token_at(*sub_idx))
            else {
                own_fills.push(SwapFill::default());
                continue;
            };
            let matched = candidates.iter().enumerate().find(|(pos, offer)| {
                if used[*pos]
                    || offer.give_token_id != give_token
                    || offer.want_token_id != want_token
                {
                    return false;
                }
                let (Ok(q_give), Ok(q_want)) =
                    (word(&offer.quantized_give), word(&offer.quantized_want))
                else {
                    return false;
                };
                !q_give.is_zero()
                    && !q_want.is_zero()
                    && q_give == *add_amount
                    && q_want == *sub_amount
            });
            if let Some((pos, offer)) = matched {
                used[pos] = true;
                let fill = match fill_map.get(&offer.offer_id) {
                    Some((give, want)) => (word(give)?, word(want)?),
                    None => SwapFill::default(),
                };
                if !fill.0.is_zero() && !fill.1.is_zero() {
                    has_nonzero = true;
                }
                own_fills.push(fill);
            } else {
                own_fills.push(SwapFill::default());
            }
        }
        clauses.push(Token::Bytes(argument_tuple(&own_fills, &[])));
    }
    Ok(if has_nonzero {
        sanitized(ethabi::encode(&[Token::Array(clauses)]))
    } else {
        Vec::new()
    })
}

/// Preimages known for unrevealed `Payment` hashlocks in `body` whose on-chain
/// reveal window (`now_sec <= revealedUntilTimestamp`) is still open.
pub(crate) fn known_payment_reveal_secrets(
    body: &ProofBody,
    state: &EntityStateSlice,
    paybook: &PaybookChanges,
    counterparty: &str,
    clause_evaluator: [u8; 20],
    now_sec: u64,
) -> Result<Vec<Secret>, EntityKernelError> {
    let mut hashlocks = Vec::new();
    let now = U256::from(now_sec);
    for clause in &body.transformers {
        if clause.transformer_address != clause_evaluator {
            continue;
        }
        let batch = decode_list(&clause.encoded_batch, crate::cross_j::delta_batch_param())?;
        let Some(Token::Array(payments)) = batch.first() else {
            return Err(invalid("DISPUTE_ARGUMENT_PAYMENTS"));
        };
        for payment in payments {
            let Token::Tuple(fields) = payment else {
                return Err(invalid("DISPUTE_ARGUMENT_PAYMENT"));
            };
            let (Some(Token::Uint(revealed_until)), Some(Token::FixedBytes(hash))) =
                (fields.get(2), fields.get(3))
            else {
                return Err(invalid("DISPUTE_ARGUMENT_PAYMENT_FIELDS"));
            };
            if *revealed_until < now {
                continue;
            }
            let hashlock = hex(hash);
            if paybook
                .entry(state, &hashlock)?
                .is_some_and(|entry| !entry.revealed_on_chain)
            {
                hashlocks.push(hashlock);
            }
        }
    }
    if hashlocks.is_empty() {
        return Ok(Vec::new());
    }
    known_secrets(state, paybook, &hashlocks, counterparty)
}

/// The only reader of the frame overlay: a preimage learned earlier in this Entity
/// frame is still a Book intent, and this batch is the last one that can carry it.
pub(crate) fn refresh_broadcast_dispute_arguments(
    selected: &mut crate::JBatch,
    state: &EntityStateSlice,
    paybook: &PaybookChanges,
    views: &BTreeMap<String, LocalAccountFinancialView>,
) -> Result<(), EntityKernelError> {
    let Some(proof) = selected.dispute_finalizations.first_mut() else {
        return Ok(());
    };
    let counterparty = hex(&proof.counterentity);
    if proof.cooperative
        || proof.final_proofbody.transformers.is_empty()
        || (state.entity_id.to_ascii_lowercase() < counterparty.to_ascii_lowercase())
            == proof.started_by_left
    {
        return Ok(());
    }
    let transformer = views
        .get(&counterparty)
        .and_then(|view| view.dispute.as_ref())
        .and_then(|view| view.clause_evaluator)
        .ok_or_else(|| invalid("DISPUTE_ARGUMENT_ACCOUNT_MISSING"))?;
    let arguments = refresh_dispute_secret_arguments(
        &proof.final_proofbody,
        &proof.other_arguments,
        state,
        paybook,
        &counterparty,
        transformer,
    )?;
    proof.other_arguments = arguments;
    Ok(())
}

#[cfg(test)]
#[path = "dispute_arguments_tests.rs"]
mod tests;
