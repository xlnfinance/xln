//! Positional ClauseEvaluator evidence for one disputed Account: the exact
//! swap fills (TS `protocol/dispute/arguments.ts`).

use crate::EntityKernelError;
use crate::j_batch::ProofBody;
use ethabi::{ParamType, Token, ethereum_types::U256};
use num_bigint::BigInt;
use std::collections::BTreeMap;
use xln_rscore_batch::{PostPendingDisputeView, ResidentAccountDisputeView};

/// `J_BATCH_CONTRACT_LIMITS.maxDisputeStarterArgumentsBytes`.
pub(super) const MAX_ARGUMENT_BYTES: usize = 64 * 1024;

/// `(give, want)` of `ClauseEvaluator.SwapFill`.
type SwapFill = (U256, U256);

fn invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::local("dispute", detail.into())
}

fn clause_list_param() -> ParamType {
    ParamType::Array(Box::new(ParamType::Bytes))
}

pub(super) fn decode_list(
    encoded: &[u8],
    param: ParamType,
) -> Result<Vec<Token>, EntityKernelError> {
    if encoded.is_empty() {
        return Ok(Vec::new());
    }
    let decoded = ethabi::decode(&[param], encoded).map_err(|error| invalid(error.to_string()))?;
    match decoded.into_iter().next() {
        Some(Token::Array(items) | Token::Tuple(items)) => Ok(items),
        _ => Err(invalid("DISPUTE_ARGUMENT_TUPLE")),
    }
}

fn argument_tuple(fills: &[SwapFill]) -> Vec<u8> {
    ethabi::encode(&[Token::Tuple(vec![Token::Array(
        fills
            .iter()
            .map(|(give, want)| Token::Tuple(vec![Token::Uint(*give), Token::Uint(*want)]))
            .collect(),
    )])])
}

/// Optional evidence must never stop a dispute: what the contract would refuse
/// is sent as empty (TS `sanitizeOptionalDisputeArgument`).
pub(super) fn sanitized(arguments: Vec<u8>) -> Vec<u8> {
    let usable = arguments.len() <= MAX_ARGUMENT_BYTES
        && ethabi::decode(&[clause_list_param()], &arguments).is_ok();
    if usable { arguments } else { Vec::new() }
}

fn build_own_arguments(
    owner_is_left: bool,
    swap_offers: &[xln_rscore_engine::SwapOfferSnapshot],
    swap_fills: &BTreeMap<String, (BigInt, BigInt)>,
    proof: &xln_rscore_engine::DisputeProofBody,
) -> Result<Vec<u8>, EntityKernelError> {
    let word = |value: &BigInt| {
        crate::j_batch::nonnegative_u256(value, "swapFill")
            .map_err(|error| invalid(error.to_string()))
    };
    let mut offers = swap_offers
        .iter()
        .filter(|offer| offer.maker_is_left != owner_is_left)
        .collect::<Vec<_>>();
    offers.sort_by(|left, right| left.offer_id.cmp(&right.offer_id));
    let fills = offers
        .iter()
        .map(|offer| match swap_fills.get(&offer.offer_id) {
            Some((give, want)) => Ok((word(give)?, word(want)?)),
            None => Ok(SwapFill::default()),
        })
        .collect::<Result<Vec<_>, EntityKernelError>>()?;
    if fills.iter().all(|fill| *fill == SwapFill::default()) {
        return Ok(Vec::new());
    }
    let mut rest = fills.as_slice();
    let mut clauses = Vec::new();
    // Solidity restarts its swap index in every clause, so each clause gets
    // only the fills of its own swaps.
    for clause in &proof.transformers {
        let (_, left, right) = clause
            .argument_counts()
            .map_err(|error| invalid(error.to_string()))?;
        if left + right == 0 {
            clauses.push(Token::Bytes(Vec::new()));
            continue;
        }
        let (own, tail) = rest
            .split_at_checked(if owner_is_left { left } else { right })
            .ok_or_else(|| invalid("DISPUTE_ARGUMENT_SWAP_COUNT_MISMATCH"))?;
        rest = tail;
        clauses.push(Token::Bytes(argument_tuple(own)));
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
/// the peer made.
pub(super) fn own_arguments(
    dispute: &ResidentAccountDisputeView,
) -> Result<Vec<u8>, EntityKernelError> {
    let proof = dispute
        .proof_body
        .as_ref()
        .map_err(|error| invalid(error.to_string()))?;
    build_own_arguments(
        dispute.owner_is_left,
        &dispute.swap_offers,
        &dispute.pending_swap_fills,
        proof,
    )
}

/// The same for the ProofBody that our unanswered proposal signs. Only fills queued behind the
/// proposal count: the ones inside it are already in that body.
pub(super) fn arguments_after_own_proposal(
    owner_is_left: bool,
    next: &PostPendingDisputeView,
) -> Result<Vec<u8>, EntityKernelError> {
    let proof = next
        .proof_body
        .as_ref()
        .map_err(|error| invalid(error.to_string()))?;
    build_own_arguments(
        owner_is_left,
        &next.swap_offers,
        &next.mempool_swap_fills,
        proof,
    )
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
        .filter(|offer| offer.maker_is_left != view.owner_is_left)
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
                let (Ok(q_give), Ok(q_want)) = (word(&offer.give_amount), word(&offer.want_amount))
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
        clauses.push(Token::Bytes(argument_tuple(&own_fills)));
    }
    Ok(if has_nonzero {
        sanitized(ethabi::encode(&[Token::Array(clauses)]))
    } else {
        Vec::new()
    })
}

#[cfg(test)]
#[path = "dispute_arguments_tests.rs"]
mod tests;
