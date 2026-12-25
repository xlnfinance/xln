//! TS `deferPaymentsBlockedByLocalAccountQueues`: a payment waits while the funds that the committed
//! Account shows are taken by a frame without an ACK or by queued Account work.
//!
//! This decides when the proposer frames a payment, never whether a frame is valid. Replay selects
//! again, so the answer may depend only on State, on the queues and on the transactions themselves.

use num_bigint::BigInt;
use xln_rscore_batch::{AccountId, OwedPayments, PaymentLane};
use xln_rscore_engine::TokenId;
use xln_rscore_entity_kernel::LocalEntityFinancialTx;

use super::cross_j_commit_phase::CommitPhaseWorkSelection;
use super::failed_attempts::Deciders;
use super::*;

/// A peer that sends no ACK for this long stops no payment.
const MAX_HOLD_MS: u64 = 5_000;

type Debits = BTreeMap<(String, TokenId), BigInt>;

/// Board hash, board epoch and signer. TS `commandAuthorLaneKey`: a new board starts a new lane.
type Author = (String, u64, String);

struct Candidate {
    /// Requests of one author run in the order of their numbers.
    author: Option<Author>,
    /// `None`: the frame refuses it, so it need not wait.
    debits: Option<Debits>,
    disputes: bool,
    /// It can free capacity, or it must not wait for any.
    lifts: bool,
}

fn debits_of(txs: &[LocalEntityFinancialTx]) -> Option<Debits> {
    let zero = BigInt::from(0);
    let mut debits = Debits::new();
    for tx in txs {
        let (route, token) = match tx {
            LocalEntityFinancialTx::DirectPayment(tx) => (&tx.route, tx.token_id),
            LocalEntityFinancialTx::HtlcPayment(tx) => (&tx.route, tx.token_id),
            _ => continue,
        };
        // The handler refuses a payment without a next hop, and it reserves nothing.
        let Some(hop) = route.get(1) else { continue };
        let amount = match tx {
            LocalEntityFinancialTx::DirectPayment(tx) => tx.debit(),
            LocalEntityFinancialTx::HtlcPayment(tx) if tx.max_sender_debit < tx.amount => {
                return None;
            }
            LocalEntityFinancialTx::HtlcPayment(tx) if route.len() == 2 => Some(&tx.amount),
            // The fee of a hub comes from its live profile, which replay does not have.
            LocalEntityFinancialTx::HtlcPayment(tx) => Some(&tx.max_sender_debit),
            _ => None,
        };
        if let Some(amount) = amount.filter(|amount| **amount > zero) {
            *debits.entry((hop.to_lowercase(), token)).or_default() += amount;
        }
    }
    Some(debits)
}

fn candidates(
    slot: &EntityApplySlot,
    work: &CommitPhaseWorkSelection,
) -> Result<Vec<Candidate>, RuntimeMachineError> {
    let deciders = Deciders::of(slot);
    // This seat signs its requests for the board of now.
    let own = work
        .selected
        .iter()
        .any(|work| {
            matches!(
                work,
                EntityPendingWork::LocalBatch { .. } | EntityPendingWork::LocalOpenAccount(_)
            )
        })
        .then(|| command_board(slot))
        .transpose()?
        .map(|board| {
            (
                board.board_hash.to_lowercase(),
                board.board_epoch,
                slot.replica.signer_id.to_lowercase(),
            )
        });
    Ok(work
        .selected
        .iter()
        .map(|work| {
            let kinds = deciders.effective_kinds(work);
            let disputes = kinds.iter().any(|kind| {
                matches!(
                    *kind,
                    "prepareDispute"
                        | "disputeStart"
                        | "disputeFinalize"
                        | "crossJurisdictionForceSiblingDispute"
                        | "settle_execute"
                        | "settle_reject"
                )
            });
            let lifts = disputes
                || kinds.iter().any(|kind| {
                    matches!(
                        *kind,
                        "r2c"
                            | "extendCredit"
                            | "setAccountCreditPolicy"
                            | "requestCollateral"
                            | "settle_propose"
                            | "settle_approve"
                    )
                });
            Candidate {
                author: match work {
                    EntityPendingWork::Command { command, .. } => Some((
                        command.board_hash.to_lowercase(),
                        command.board_epoch,
                        command.author_signer_id.trim().to_lowercase(),
                    )),
                    EntityPendingWork::LocalBatch { .. }
                    | EntityPendingWork::LocalOpenAccount(_) => own.clone(),
                    _ => None,
                },
                debits: debits_of(&deciders.financial_txs(work)),
                disputes,
                lifts,
            }
        })
        .collect())
}

/// The Accounts that these payments leave from, with what the Paybook owes there already.
fn read_lanes(
    slot: &mut EntityApplySlot,
    candidates: &[Candidate],
) -> Result<BTreeMap<String, PaymentLane>, RuntimeMachineError> {
    let mut requests = BTreeMap::<String, OwedPayments>::new();
    for (hop, token) in candidates
        .iter()
        .filter_map(|candidate| candidate.debits.as_ref())
        .flat_map(BTreeMap::keys)
    {
        if slot.state.entity.known_accounts.contains(hop) {
            requests
                .entry(hop.clone())
                .or_default()
                .entry(*token)
                .or_default();
        }
    }
    if requests.is_empty() {
        return Ok(BTreeMap::new());
    }
    for (_, entry) in slot.state.entity.paybook.entries.iter() {
        if entry.outbound_settled || entry.secret.is_some() {
            continue;
        }
        let owed = entry
            .outbound_entity
            .as_ref()
            .and_then(|peer| requests.get_mut(&peer.to_lowercase()))
            .zip(entry.token_id)
            .and_then(|(tokens, id)| {
                tokens
                    .iter_mut()
                    .find_map(|(token, owed)| (token.get() == id).then_some(owed))
            });
        if let Some(owed) = owed {
            *owed.entry(entry.hashlock.to_lowercase()).or_default() +=
                xln_rscore_entity_kernel::paybook_outbound_obligation(entry);
        }
    }
    let requests = requests
        .into_iter()
        .map(|(peer, tokens)| {
            parse_hex32(&peer)
                .map(|id| (AccountId::from_bytes(id), tokens))
                .ok_or(RuntimeMachineError::EntityInputEntityIdInvalid(peer))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(slot
        .replica
        .accounts
        .payment_lanes(requests)?
        .into_iter()
        .map(|(id, lane)| (render_word(id.as_bytes()), lane))
        .collect())
}

fn at_least_zero(value: BigInt) -> BigInt {
    value.max(BigInt::from(0))
}

/// Returns whether a payment waits.
pub(super) fn hold_payments_behind_account_queues(
    slot: &mut EntityApplySlot,
    timestamp: u64,
    work: &mut CommitPhaseWorkSelection,
) -> Result<bool, RuntimeMachineError> {
    let candidates = candidates(slot, work)?;
    let lanes = read_lanes(slot, &candidates)?;
    if lanes.is_empty() {
        return Ok(false);
    }
    let mut last_lift = BTreeMap::<&Author, usize>::new();
    for (index, candidate) in candidates.iter().enumerate() {
        if let Some(author) = candidate.author.as_ref().filter(|_| candidate.lifts) {
            last_lift.insert(author, index);
        }
    }
    let now = timestamp.max(slot.state.entity.timestamp);
    let mut reserved = Debits::new();
    let mut held_authors = BTreeSet::<&Author>::new();
    let mut held = Vec::new();
    for (index, candidate) in candidates.iter().enumerate() {
        let author = candidate.author.as_ref();
        if author.is_some_and(|author| held_authors.contains(author)) {
            held.push(index);
            continue;
        }
        let Some(debits) = candidate
            .debits
            .as_ref()
            .filter(|debits| !debits.is_empty())
        else {
            continue;
        };
        let lifted = candidate.disputes
            || author
                .and_then(|author| last_lift.get(author))
                .is_some_and(|last| *last >= index);
        let (mut funded, mut blocked) = (true, false);
        let mut taken = Vec::new();
        for (key, amount) in debits {
            let lane = lanes.get(&key.0);
            let room = lane.and_then(|lane| lane.rooms.get(&key.1));
            let before = reserved.get(key).cloned().unwrap_or_default();
            let committed =
                at_least_zero(room.map_or_else(BigInt::default, |room| &room.committed - before));
            if committed < *amount {
                funded = false;
                continue;
            }
            taken.push((key, amount));
            let left = room
                .and_then(|room| room.queued.as_ref())
                .map_or_else(BigInt::default, |queued| at_least_zero(committed - queued));
            blocked |= left < *amount
                && lane.is_some_and(|lane| {
                    lane.active
                        && lane
                            .waits_since
                            .is_none_or(|since| now.saturating_sub(since) < MAX_HOLD_MS)
                });
        }
        if funded && blocked && !lifted {
            held.push(index);
            held_authors.extend(author);
            continue;
        }
        for (key, amount) in taken {
            *reserved.entry(key.clone()).or_default() += amount;
        }
    }
    for index in held.iter().rev() {
        work.defer_selected(*index)?;
    }
    Ok(!held.is_empty())
}
