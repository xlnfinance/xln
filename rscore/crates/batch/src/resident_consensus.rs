//! Canonical two-visit Account authority over permanently resident shards.
//!
//! The parent Entity calls this machine once with peer arrivals and once with
//! the Entity-derived admissions/proposal worklist. Account replicas and every
//! Patricia node below the three-nibble boundary stay in their owner worker;
//! only verdicts, effects, proposal envelopes, and compact shard commitments
//! cross back to the coordinator.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use num_bigint::{BigInt, Sign};
use xln_rscore_engine::{
    AccountConsensus, AccountProposalSelection, AccountTx, CanonicalValue, PullLockPreflight, Side,
    SigningIdentity, SwapMarketPolicy, SwapOfferSnapshot, TokenId, address_of_private_key,
    propose_account_frame_with_selection,
};
use xln_rscore_protocol::JS_MAX_SAFE_INTEGER;

use crate::checkpoint::{AccountCheckpointRows, AccountsCheckpoint, account_rows};
use crate::consensus::{
    AccountAdmissionResult, AccountAdmissionVerdict, AccountInputResult, AccountInputRow,
    ProposalRow, RebalanceWork, UpstreamHtlcResolutionRow, active, apply_one_without_mutation,
    build_signing_identity, frozen_input_verdict, inbound_genesis_account, inbound_genesis_refusal,
    leaf_root, outbound_ack_input, proposable, proposal_row, rebalance_work, response_directive,
    restore_checkpoint_account, restore_seed_account, retained_recovery_input, runnable,
    settlement_frozen, state_error, validate_genesis_seed, verdict_commits_genesis,
};
use crate::parallel::{OutboundContinuationKind, ResidentAccountAction, ResidentAccountForest};
use crate::round::{
    BatchAccountSelection, EntityInboundRequest, EntityOutboundRequest, EntityRoundResult,
    FailedHtlcFollowup,
};
use crate::{
    AccountId, AccountRestore, AccountSeed, BatchError, CheckpointToken, EngineGeneration,
    MAX_BATCH_WORKERS,
};

pub type HeadHtlcLockSides = BTreeMap<
    AccountId,
    (
        xln_rscore_engine::Side,
        BTreeMap<String, xln_rscore_engine::Side>,
    ),
>;

#[derive(Clone)]
struct InboundWork {
    rows: Vec<AccountInputRow>,
}

/// Every Account with rebalance work.
type RebalanceIndex = BTreeMap<AccountId, RebalanceWork>;

struct InboundOutcome {
    applied: Vec<AccountInputResult>,
    leaf: [u8; 32],
    created_checkpoint: Option<AccountCheckpointRows>,
    changed: bool,
    proposable: bool,
    rebalance_work: Option<RebalanceWork>,
    public_pinned: bool,
    lock_deadlines: Vec<(String, u64, u64)>,
    stale_settlement_hanko: Option<String>,
}

/// Borrow the resident head until an Account transition can actually mutate.
/// This keeps duplicate/stale/rejected inputs from deep-cloning the replica,
/// while preserving the existing owned candidate for rollback and Put.
enum CloneOnMutation<'a, T> {
    Borrowed(&'a T),
    Owned(T),
}

impl<'a, T> CloneOnMutation<'a, T> {
    fn as_ref(&self) -> &T {
        match self {
            Self::Borrowed(value) => value,
            Self::Owned(value) => value,
        }
    }

    fn make_mut(&mut self) -> &mut T
    where
        T: Clone,
    {
        if let Self::Borrowed(value) = self {
            *self = Self::Owned((*value).clone());
        }
        match self {
            Self::Borrowed(_) => unreachable!("borrowed candidate was promoted"),
            Self::Owned(value) => value,
        }
    }

    fn into_owned(self) -> Option<T> {
        match self {
            Self::Borrowed(_) => None,
            Self::Owned(value) => Some(value),
        }
    }
}

#[derive(Clone)]
struct OutboundWork {
    create: Option<AccountSeed>,
    envelope_updates: Vec<crate::AccountEnvelopeUpdate>,
    admissions: Vec<AccountTx>,
    /// `None` is envelope/admission-only work. Admissions are independent and
    /// always applied before this exact post-admission proposal selection.
    proposal_selection: Option<BatchAccountSelection>,
    /// Same-round response obligation only. It is never Account state.
    obligation: crate::AccountResponseObligation,
    seal: bool,
}

struct OutboundOutcome {
    proposal: Option<ProposalRow>,
    proposable: bool,
    rebalance_work: Option<RebalanceWork>,
    public_pinned: bool,
    lock_deadlines: Vec<(String, u64, u64)>,
}

/// Coordinator-side projection of every committed HTLC lock deadline,
/// `account → [(lockId, timelock)]` sorted by (timelock, lockId). Workers
/// report an Account's list whenever they seal it, so a wake reads deadlines
/// without a worker round-trip and without a hook map.
type LockDeadlines = BTreeMap<AccountId, Vec<(String, u64, u64)>>;
/// Free places for cross-market orders, and what each payer can still lock.
type OpeningRoom = (usize, BTreeMap<(TokenId, Side), BigInt>);

/// Earliest committed HTLC timelock plus the locks due at a wake timestamp,
/// `(accountId, lockId, timelock)` in (timelock, lockId) order.
pub type HtlcDeadlineView = (Option<u64>, Vec<(AccountId, String, u64)>);

struct MaterializedAccount {
    leaf: [u8; 32],
    checkpoint: Option<AccountCheckpointRows>,
}

/// First outbound Account wave retained only until the parent Entity resolves
/// actual failed hashlocks by point lookup. It never crosses process or WAL
/// boundaries and owns no copy of Account state.
pub struct PreparedEntityOutbound {
    owner: [u8; 32],
    identity: Arc<SigningIdentity>,
    identity_is_new: bool,
    timestamp: u64,
    j_height: u64,
    local_board_authority: Option<xln_rscore_engine::CertifiedBoardAuthority>,
    checkpoint_due: bool,
    post_accounts: bool,
    admissions: Vec<AccountAdmissionResult>,
    proposals: Vec<ProposalRow>,
    named: BTreeSet<AccountId>,
    round_leafs: BTreeMap<AccountId, [u8; 32]>,
}

/// One bootstrap-only projection of Account-owned orderbook authorization.
/// It is rebuilt from the resident Account head and is never persisted in the
/// Entity snapshot or committed as a second financial state.
pub struct ResidentOrderbookAccountSnapshot {
    pub account_id: AccountId,
    pub offers: Vec<SwapOfferSnapshot>,
    pub resolving_offer_ids: BTreeSet<String>,
}

impl PreparedEntityOutbound {
    pub fn proposals(&self) -> &[ProposalRow] {
        &self.proposals
    }
}

/// The only Account-state projection local Entity financial admission needs.
/// Account replicas and radix nodes remain resident on their owner workers;
/// the coordinator receives requested owner capacities and pending debit tokens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResidentAccountFinancialView {
    pub lending: xln_rscore_engine::lending::LendingAccountView,
    pub active: bool,
    /// Point-read signed Account clocks; this view is transient, never committed.
    pub dispute_config: xln_rscore_engine::AccountDisputeConfig,
    pub owner_side: xln_rscore_engine::Side,
    pub owner_in_capacity: BTreeMap<TokenId, BigInt>,
    pub owner_out_capacity: BTreeMap<TokenId, BigInt>,
    /// Requested tokens whose capacity may fall when the outstanding frame commits.
    pub pending_debit_tokens: BTreeSet<u32>,
    /// Txs held for this Account: mempool plus the un-ACKed frame.
    pub outstanding_txs: usize,
    /// Exact debits of requested tokens already queued in the Account mempool.
    pub queued_debits: BTreeMap<TokenId, BigInt>,
    /// Exact debits of requested tokens in our own un-ACKed pending frame.
    pub pending_debits: BTreeMap<TokenId, BigInt>,
    pub owner_own_credit_limit: BTreeMap<TokenId, BigInt>,
    pub owner_peer_credit_limit: BTreeMap<TokenId, BigInt>,
    pub settlement_workspace: Option<CanonicalValue>,
    pub settlement_transition_pending: bool,
    pub settlement_auto_approvable: Option<Result<bool, String>>,
    pub settlement_execution: Result<xln_rscore_engine::PreparedSettlementExecution, String>,
    pub auto_rebalance: Vec<xln_rscore_engine::credit_policy::RebalanceCandidate>,
    pub rebalance_active_quote: Option<CanonicalValue>,
    /// Tokens whose deposit this Hub has already handed to its J-batch.
    pub submitted_rebalance_tokens: Vec<u32>,
    pub htlc_locks: BTreeMap<String, xln_rscore_engine::HtlcLock>,
    pub pending_htlc_lock_ids: BTreeSet<String>,
    pub pulls: BTreeMap<String, CanonicalValue>,
    pub swap_offers: BTreeMap<String, SwapOfferSnapshot>,
    pub pending_cross_pull_close_ids: std::collections::BTreeSet<String>,
    /// Every requested lock with its verdict.
    pub pull_preflights: Vec<(CanonicalValue, Result<PullLockPreflight, String>)>,
    pub delta_token_ids: Vec<TokenId>,
    pub dispute: Option<ResidentAccountDisputeView>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResidentHubRebalanceFeeState {
    pub request_id: String,
    pub fee_paid_upfront: BigInt,
    pub policy_version: u64,
    pub requested_at: u64,
    pub refund: bool,
    pub refunded_amount: Option<BigInt>,
}

/// Bounded projection for the derived rebalance-work IDs only. It is read
/// from the current resident head and never persisted as scheduler state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResidentHubRebalanceAccountView {
    /// A disputed Account keeps its request for ever, and the chain refuses a deposit into it.
    pub active: bool,
    pub pending_frame: bool,
    pub settlement_transition_pending: bool,
    pub settlement_workspace: Option<CanonicalValue>,
    pub requested_rebalance: Vec<(TokenId, BigInt)>,
    pub requested_fee_state: Vec<(TokenId, ResidentHubRebalanceFeeState)>,
    pub submitted_at_by_token: Vec<(u32, u64)>,
    pub deltas: Vec<xln_rscore_engine::Delta>,
    pub owner_side: xln_rscore_engine::Side,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ResidentAccountFinancialViewRequest {
    /// Only local user policy changes need a point read of available requests.
    pub auto_rebalance_at: Option<u64>,
    pub rebalance_policy_tokens: Vec<u32>,
    pub token_ids: Vec<TokenId>,
    pub all_delta_token_ids: bool,
    pub htlc_lock_ids: Vec<String>,
    pub pull_ids: Vec<String>,
    pub swap_offer_ids: Vec<String>,
    /// Wire data of locks this Entity is about to queue here.
    pub pull_locks: Vec<CanonicalValue>,
    pub dispute: bool,
}

/// Exact pre-round Account facts needed by default-proposer cross-J
/// materialization. Values are point-read from the current resident head;
/// this is not a cache, index, replica copy, or committed state section.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResidentCrossJMaterializationView {
    pub pull_ids: BTreeSet<String>,
    pub swap_offer_ids: BTreeSet<String>,
    pub pending_cross_pull_close_ids: BTreeSet<String>,
    pub active: bool,
    pub disputed_with_active: bool,
}

/// Transient sibling-Account evidence used only while choosing an atomic
/// cross-J opening cohort. The worker returns no ordinary Account traffic and
/// Runtime never persists this projection beside a frame or checkpoint.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ResidentCrossJOpeningAccountView {
    pub counterparty_entity_id: String,
    pub mempool: Vec<AccountTx>,
    pub pending_frame_txs: Option<Vec<AccountTx>>,
    /// Pull ids of queued locks that cannot go now.
    pub blocked_pull_ids: BTreeSet<String>,
    /// The mempool holds work that waits for no sibling and can go now.
    pub has_other_work: bool,
    /// A queued close can go as soon as its sibling's close may go with it.
    pub closes_can_go: bool,
    /// A disputed Account never proposes again.
    pub active: bool,
}

fn is_cross_j_opening(tx: &AccountTx) -> bool {
    match tx {
        AccountTx::CrossPullLock { data } => {
            data.field("crossJurisdiction").is_some()
                && data.field("crossJurisdictionRoute").is_some()
        }
        AccountTx::SwapOffer {
            cross_jurisdiction, ..
        } => cross_jurisdiction.is_some(),
        _ => false,
    }
}

/// The approved workspace hash and, beside waiting legs, the closes that stay held.
type DeferredApprovalRequest = (String, Option<BTreeSet<String>>);
/// Bilateral Account frames named by height and state hash.
type FrameNames = Vec<(u64, [u8; 32])>;
type ResidentCrossJFrames = BTreeMap<AccountId, Vec<Option<ResidentCrossJFrame>>>;

/// One Account frame's cross-market work, as the owner holds it.
pub struct ResidentCrossJFrame {
    pub committed: bool,
    pub txs: Vec<AccountTx>,
}

pub fn cross_j_close_order_id(tx: &AccountTx) -> Option<&str> {
    let AccountTx::CrossPullClose { data } = tx else {
        return None;
    };
    match data.field("proof")?.field("orderId")? {
        CanonicalValue::String(order_id) => Some(order_id),
        _ => None,
    }
}

fn is_cross_j_leg(tx: &AccountTx) -> bool {
    is_cross_j_opening(tx) || cross_j_close_order_id(tx).is_some()
}

pub fn cross_j_leg_txs(txs: &[AccountTx]) -> Vec<AccountTx> {
    txs.iter()
        .filter(|tx| is_cross_j_leg(tx))
        .cloned()
        .collect()
}

/// An opening that waits for its sibling leg, or a close that its sibling does not carry yet.
fn is_held_leg(tx: &AccountTx, held_closes: &BTreeSet<String>) -> bool {
    is_cross_j_opening(tx)
        || cross_j_close_order_id(tx).is_some_and(|order_id| held_closes.contains(order_id))
}

/// Cross-market orders this Account can still open beside its committed ones and those in `uncommitted`.
fn free_opening_places<'a>(
    account: &AccountConsensus,
    uncommitted: impl Iterator<Item = &'a AccountTx>,
) -> usize {
    let coming = uncommitted
        .filter(|tx| {
            matches!(tx, AccountTx::CrossPullLock { data } if data.field("crossJurisdiction").is_some())
        })
        .count();
    xln_rscore_engine::cross_j_free_places(account.replica()).saturating_sub(coming)
}

/// Admission saw room for these locks, but the payer may spend or revoke it before the proposal.
/// Admission never queues a lock without a funded row, so a missing row is not that race.
/// A signed settlement freezes every opening, and only its submission, queued behind, ends that.
/// A disputed Account never proposes again, and a frame on its way to the peer already spends its debits.
/// Openings commit one by one, so an earlier one, even still on its way to the peer, may take the last place.
fn blocked_pull_ids(
    account: &AccountConsensus,
    opening: &[AccountTx],
) -> Result<BTreeSet<String>, BatchError> {
    let pending = account
        .pending()
        .map_or(&[][..], |pending| &pending.frame.txs[..]);
    let closed = settlement_frozen(account)
        || !active(account)?
        || free_opening_places(account, pending.iter()) == 0;
    Ok(opening
        .iter()
        .filter_map(|tx| {
            if let AccountTx::SwapOffer {
                offer_id,
                cross_jurisdiction: Some(route),
                ..
            } = tx
            {
                let CanonicalValue::String(pull_id) = route.field("sourcePull")?.field("pullId")?
                else {
                    return None;
                };
                let place = xln_rscore_engine::cross_j_offer_has_place(account.replica(), offer_id);
                return (!place).then(|| pull_id.clone());
            }
            let AccountTx::CrossPullLock { data } = tx else {
                return None;
            };
            let CanonicalValue::String(pull_id) = data.field("pullId")? else {
                return None;
            };
            if closed
                || xln_rscore_engine::validate_new_pull_slot(account.replica(), pull_id).is_err()
            {
                return Some(pull_id.clone());
            }
            let (token, amount) = cross_pull_terms(data)?;
            let payer = cross_pull_payer(amount);
            let token = TokenId::new(token).ok()?;
            let capacity = account.replica().state().delta(token)?.perspective(payer);
            let room = capacity.out_capacity - token_debit(account, pending, token, payer);
            (BigInt::from(amount.magnitude().clone()) > room).then(|| pull_id.clone())
        })
        .collect())
}

/// Mirrors outboundDebit in core/entity/tx/handlers/account/orderbook/same/pass.ts:
/// the most our outbound tx can take from the owner's out capacity.
/// The caller resolves an offer against the Account head that owns the tx.
/// Only a cross-j lock names its payer; every other tx debits the Account owner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OrderbookDebit<'a> {
    Token(u32, Cow<'a, BigInt>),
    /// Debits the want token of a resting offer. `None` leaves the amount unbounded.
    Offer(&'a str, Option<Cow<'a, BigInt>>),
    /// The tx data bounds neither the token nor the amount.
    All,
}

pub fn orderbook_debit(tx: &AccountTx, payer_is_left: bool) -> Option<OrderbookDebit<'_>> {
    use AccountTx::*;
    use OrderbookDebit::*;

    let zero = || Cow::Owned(BigInt::default());
    let exact = |token: &TokenId, amount| Token(u32::from(token.get()), amount);
    Some(match tx {
        DirectPayment {
            token_id, amount, ..
        }
        | LendingFund {
            token_id, amount, ..
        }
        | LendingDisburse {
            token_id, amount, ..
        }
        | LendingClosePayout {
            token_id, amount, ..
        }
        | LendingRepay {
            token_id, amount, ..
        } => exact(token_id, Cow::Borrowed(amount)),
        RequestCollateral {
            token_id,
            fee_amount,
            ..
        } => exact(token_id, Cow::Borrowed(fee_amount)),
        SetCreditLimit { token_id, .. } => exact(token_id, zero()),
        HtlcLock(lock) => exact(&lock.token_id, Cow::Borrowed(&lock.amount)),
        CrossPullLock { data } => cross_pull_debit(data, payer_is_left)?,
        SwapOffer {
            give_token_id,
            give_amount,
            cross_jurisdiction,
            ..
        } => Token(
            *give_token_id,
            // The cross-j source lock already holds its offer's funds.
            if cross_jurisdiction.is_some() {
                zero()
            } else {
                Cow::Borrowed(give_amount)
            },
        ),
        SwapResolve {
            offer_id,
            fill_ratio,
            execution_want_amount,
            ..
        } => Offer(
            offer_id,
            if *fill_ratio == 0 {
                Some(zero())
            } else {
                execution_want_amount.as_ref().map(Cow::Borrowed)
            },
        ),
        SettleTransition { .. } => All,
        JEventClaim(_)
        | AddDelta { .. }
        | RebalancePolicy { .. }
        | SwapCancelRequest { .. }
        | LendingRate { .. }
        | LendingBorrowRequest { .. }
        | LendingCloseRequest { .. }
        | CreditRequest { .. }
        | RebalanceRefund { .. }
        | CrossPullClose { .. }
        | HtlcResolve(_) => return None,
    })
}

fn cross_pull_terms(data: &CanonicalValue) -> Option<(u32, &BigInt)> {
    let (CanonicalValue::Number(token), CanonicalValue::BigInt(amount)) =
        (data.field("tokenId")?, data.field("amount")?)
    else {
        return None;
    };
    Some((token.as_str().parse().ok()?, amount))
}

/// A negative lock amount names the left side as the payer.
fn cross_pull_payer(amount: &BigInt) -> Side {
    if amount.sign() == Sign::Minus {
        Side::Left
    } else {
        Side::Right
    }
}

fn cross_pull_debit(data: &CanonicalValue, payer_is_left: bool) -> Option<OrderbookDebit<'_>> {
    let (token, amount) = cross_pull_terms(data)?;
    let pays = (cross_pull_payer(amount) == Side::Left) == payer_is_left;
    let amount = pays.then(|| BigInt::from(amount.magnitude().clone()));
    Some(OrderbookDebit::Token(
        token,
        Cow::Owned(amount.unwrap_or_default()),
    ))
}

/// What `payer` owes in order; `None` means a debit that can fall on any token.
fn resolved_debits<'a>(
    account: &'a AccountConsensus,
    txs: &'a [AccountTx],
    payer: Side,
) -> impl Iterator<Item = Option<(u32, Cow<'a, BigInt>)>> {
    let owner_pays = account.replica().owner_side() == payer;
    txs.iter()
        .filter(move |tx| owner_pays || matches!(tx, AccountTx::CrossPullLock { .. }))
        .filter_map(move |tx| orderbook_debit(tx, payer == Side::Left))
        .map(|debit| match debit {
            OrderbookDebit::Token(token, amount) => Some((token, amount)),
            OrderbookDebit::Offer(id, amount) => {
                let offer = account.replica().state().swap_offer(id)?;
                Some((offer.want_token_id(), amount?))
            }
            OrderbookDebit::All => None,
        })
}

fn token_debit(
    account: &AccountConsensus,
    txs: &[AccountTx],
    token_id: TokenId,
    payer: Side,
) -> BigInt {
    resolved_debits(account, txs, payer)
        .flatten()
        .filter(|(token, _)| *token == u32::from(token_id.get()))
        .map(|(_, amount)| amount.into_owned())
        .sum()
}

/// What everything uncommitted on this Account can still take from `payer` in one token.
fn uncommitted_debit(account: &AccountConsensus, token_id: TokenId, payer: Side) -> BigInt {
    let pending = account
        .pending()
        .map_or(&[][..], |pending| &pending.frame.txs[..]);
    token_debit(account, pending, token_id, payer)
        + token_debit(account, account.mempool(), token_id, payer)
}

/// The committed admission verdict, with everything uncommitted already taken.
fn pull_preflight(
    account_id: AccountId,
    account: &AccountConsensus,
    lock: &CanonicalValue,
) -> Result<Result<PullLockPreflight, String>, BatchError> {
    let preflight = xln_rscore_engine::pull_lock_preflight(account.replica(), lock)
        .map_err(|error| state_error(account_id, &error))?;
    Ok(preflight.map(|mut preflight| {
        preflight.available -= uncommitted_debit(account, preflight.token_id, preflight.payer);
        preflight
    }))
}

fn pending_debit_tokens(account: &AccountConsensus, requested: &[TokenId]) -> BTreeSet<u32> {
    let mut tokens = BTreeSet::new();
    let Some(pending) = account.pending().filter(|_| !requested.is_empty()) else {
        return tokens;
    };
    // Only a proposed frame awaits the peer's ACK. The mempool has no such authority.
    let owner = account.replica().owner_side();
    for debit in resolved_debits(account, &pending.frame.txs, owner) {
        let Some((token, _)) = debit else {
            return requested.iter().map(|id| u32::from(id.get())).collect();
        };
        if requested.iter().any(|id| u32::from(id.get()) == token) {
            tokens.insert(token);
        }
    }
    tokens
}

/// Our own later debit applies behind everything already in this mempool.
fn queued_debits(account: &AccountConsensus, requested: &[TokenId]) -> BTreeMap<TokenId, BigInt> {
    let mut queued = BTreeMap::new();
    if requested.is_empty() {
        return queued;
    }
    let owner = account.replica().owner_side();
    for (token, amount) in resolved_debits(account, account.mempool(), owner).flatten() {
        if let Some(id) = requested.iter().find(|id| u32::from(id.get()) == token) {
            *queued.entry(*id).or_default() += amount.as_ref();
        }
    }
    queued
}

fn has_pending_htlc_lock(account: &AccountConsensus, id: &str) -> bool {
    account.pending().is_some_and(|pending| {
        pending.frame.txs.iter().any(|tx| {
            matches!(tx,
                AccountTx::HtlcLock(lock) if lock.lock_id == id && lock.hashlock.as_str() == id
            )
        })
    })
}

fn pending_cross_pull_close_ids(account: &AccountConsensus) -> BTreeSet<String> {
    let canonical_text = |value: &CanonicalValue, name: &str| match value {
        CanonicalValue::Object(fields) => fields.iter().find_map(|(key, value)| {
            (key == name)
                .then_some(value)
                .and_then(|value| match value {
                    CanonicalValue::String(value) => Some(value.clone()),
                    _ => None,
                })
        }),
        _ => None,
    };
    let mut pending_cross_pull_close_ids = BTreeSet::new();
    let mut collect = |txs: &[AccountTx]| {
        for tx in txs {
            if let AccountTx::CrossPullClose { data } = tx
                && let Some(pull_id) = canonical_text(data, "pullId")
            {
                pending_cross_pull_close_ids.insert(pull_id);
            }
        }
    };
    if let Some(pending) = account.pending() {
        collect(&pending.frame.txs);
    }
    collect(account.mempool());
    pending_cross_pull_close_ids
}

/// What decides when a known secret of one Account must act (TS `secretDueAt`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SecretDueAccount {
    /// The Account is active and has no dispute: its peer owes the ACK.
    pub owes_ack: bool,
    pub dispute_on_chain: bool,
    /// Committed locks by hashlock. A queued or signed-pending resolve does not
    /// release one: a withholding peer must still leave time for enforcement.
    pub timelocks: BTreeMap<String, u64>,
}

/// Binding metadata for one committed lending covenant on a disputed Account
/// so Entity retirement enforces counterparty, token, and role equality.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DisputedLendingClaim {
    pub id: String,
    pub kind: String,
    pub token_id: u32,
    pub creditor_is_left: bool,
}

/// Point projection for one explicitly disputed Account.  The worker remains
/// the sole owner of Account state; Entity receives only the exact evidence it
/// must place in JBatch and the bounded order/argument plan derived from that
/// same frozen head.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PostPendingDisputeView {
    pub proof_body: Result<xln_rscore_engine::DisputeProofBody, String>,
    pub payment_hashlocks: Vec<String>,
    pub swap_offers: Vec<SwapOfferSnapshot>,
    pub mempool_swap_fills: BTreeMap<String, (BigInt, BigInt)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResidentAccountDisputeView {
    pub lending_claims: Vec<DisputedLendingClaim>,
    pub status: String,
    pub dispute_prepare: Option<CanonicalValue>,
    pub active_dispute: Option<CanonicalValue>,
    pub local_dispute: Option<xln_rscore_engine::DisputeDraft>,
    pub pending_dispute: Option<xln_rscore_engine::DisputeDraft>,
    /// Chain and Depository that every dispute Hanko of this Account names.
    pub domain: xln_rscore_engine::AccountDomain,
    pub counterparty_dispute: Option<xln_rscore_engine::CounterpartyDispute>,
    /// The newer proof of the peer that a signed settlement holds.
    pub post_settlement_dispute: Option<xln_rscore_engine::CounterpartyDispute>,
    pub current_height: u64,
    /// Certified board epoch whose peer Hankos cover the committed frame.
    pub counterparty_refresh_epoch: u64,
    pub proof_body: Result<xln_rscore_engine::DisputeProofBody, String>,
    pub j_nonce: u64,
    pub settlement_workspace: bool,
    /// A settlement step waits in the Account mempool.
    pub queued_settlement: bool,
    pub owner_is_left: bool,
    pub clause_evaluator: Option<[u8; 20]>,
    pub payment_hashlocks: Vec<String>,
    pub pull_ids: Vec<String>,
    pub pull_count: usize,
    pub swap_offers: Vec<SwapOfferSnapshot>,
    /// Exact `(give, want)` the ClauseEvaluator may execute per offer.
    pub pending_swap_fills: BTreeMap<String, (BigInt, BigInt)>,
    /// Post-`pendingFrame` candidate state used when a dispute selects or may
    /// counter with our unACKed proposal (H1 starterCounterArguments + H2 swap exit).
    pub post_pending: Option<PostPendingDisputeView>,
}

/// A resolve this Account has signed or queued but not committed is the only
/// evidence of its fill in a dispute. The first usable one per offer counts:
/// a later fill cannot apply before it (TS `buildPendingSwapFills`).
fn pending_swap_fills<'a>(
    state: &xln_rscore_engine::AccountState,
    owner_is_left: bool,
    txs: impl Iterator<Item = &'a AccountTx>,
) -> BTreeMap<String, (BigInt, BigInt)> {
    let zero = BigInt::from(0);
    let full = BigInt::from(u16::MAX);
    let mut fills = BTreeMap::new();
    for tx in txs {
        let AccountTx::SwapResolve {
            offer_id,
            fill_ratio,
            execution_give_amount,
            execution_want_amount,
            ..
        } = tx
        else {
            continue;
        };
        if fills.contains_key(offer_id) {
            continue;
        }
        let Some(offer) = state.swap_offer(offer_id) else {
            continue;
        };
        if offer.cross_jurisdiction().is_some() || offer.maker_is_left() == owner_is_left {
            continue;
        }
        let (max_give, max_want) = (offer.quantized_give(), offer.quantized_want());
        let (give, want) = match (execution_give_amount, execution_want_amount) {
            (Some(give), Some(want)) if give <= &zero || want <= &zero || give > max_give => {
                continue;
            }
            // The signed offer caps what the peer allowed to leave.
            (Some(give), Some(want)) => (give.clone(), want.min(max_want).clone()),
            _ if *fill_ratio == 0 || *fill_ratio > u32::from(u16::MAX) => continue,
            _ => (
                max_give * fill_ratio / &full,
                (max_want * fill_ratio + &full - 1) / &full,
            ),
        };
        if give > zero && want > zero {
            fills.insert(offer_id.clone(), (give, want));
        }
    }
    fills
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingSettlementHankoDraft {
    pub account_id: AccountId,
    pub draft: xln_rscore_engine::SettlementHankoDraft,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeferredSettlementApproval {
    Wait { account_id: AccountId },
    Invalid { account_id: AccountId },
    Ready(Box<PendingSettlementHankoDraft>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CertifiedSettlementHankoDraft {
    pub pending: PendingSettlementHankoDraft,
    pub settlement_hanko: Option<Vec<u8>>,
    pub dispute_hanko: Option<Vec<u8>>,
}

/// Per-token committed (inbound, outbound) capacities in the resident owner perspective.
pub type ResidentAccountCapacities = BTreeMap<TokenId, (BigInt, BigInt)>;

pub type ResidentHtlcCapacityRequest = (AccountId, (Vec<TokenId>, Vec<String>));
pub type ResidentHtlcCapacityView = (
    AccountId,
    (bool, ResidentAccountCapacities, BTreeSet<String>),
);

/// The sender evidence needed to retire a proposal in a committed outbox.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProposalHead {
    pub current_height: u64,
    pub pending: Option<(u64, [u8; 32])>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResidentAccountStatusView {
    pub status: String,
    pub active: bool,
    pub dispute_observed_on_chain: bool,
    pub dispute_observed_block_number: Option<u64>,
    pub settlement_workspace_hash: Option<String>,
    pub settlement_workspace_status: Option<String>,
    pub j_nonce: u64,
    pub current_height: u64,
    pub pending_frame_height: Option<u64>,
    pub pending_frame_state_hash: Option<[u8; 32]>,
    pub mempool_len: usize,
    pub tokens: BTreeMap<TokenId, Option<xln_rscore_engine::Delta>>,
    pub owner_out_capacity: BTreeMap<TokenId, BigInt>,
    pub owner_own_credit_limit: BTreeMap<TokenId, BigInt>,
    pub owner_peer_credit_limit: BTreeMap<TokenId, BigInt>,
}

/// The production Account authority: one value-owning forest, not an adapter
/// around the legacy shared map.
pub struct ResidentConsensusEngine {
    credit: Arc<CreditContexts>,
    engine_generation: EngineGeneration,
    forest: ResidentAccountForest<AccountConsensus>,
    private_key: [u8; 32],
    signer_id: Arc<str>,
    identities: BTreeMap<[u8; 32], Arc<SigningIdentity>>,
    swap_market: Arc<SwapMarketPolicy>,
    round_owner: Option<[u8; 32]>,
    base_proposable: BTreeSet<AccountId>,
    inbound_proposable: Option<BTreeSet<AccountId>>,
    candidate_proposable: Option<BTreeSet<AccountId>>,
    base_rebalance_work: RebalanceIndex,
    inbound_rebalance_work: Option<RebalanceIndex>,
    candidate_rebalance_work: Option<RebalanceIndex>,
    base_lock_deadlines: LockDeadlines,
    inbound_lock_deadlines: Option<LockDeadlines>,
    candidate_lock_deadlines: Option<LockDeadlines>,
    base_public_pinned: BTreeSet<AccountId>,
    inbound_public_pinned: Option<BTreeSet<AccountId>>,
    candidate_public_pinned: Option<BTreeSet<AccountId>>,
    /// RAM-only owner projection of every accepted Account, maintained
    /// incrementally so checkpoint metadata never rescans resident workers.
    /// Owners are written exactly once at genesis and never change, so the
    /// projection follows the same accept/rollback lifecycle as the
    /// proposable sets: pending adds merge on candidate acceptance and drop
    /// on base rollback. Derived state: a restart rebuilds it from restore.
    signer_owners: BTreeMap<AccountId, [u8; 32]>,
    inbound_owner_adds: BTreeMap<AccountId, [u8; 32]>,
    candidate_owner_adds: BTreeMap<AccountId, [u8; 32]>,
    /// Identity inserted only for the currently open Entity frame. It is
    /// removed if a later Books/proposal step aborts that frame.
    round_identity_added: Option<[u8; 32]>,
    round_abort_armed: bool,
}

#[derive(Clone, Copy)]
enum SeedRestoreMode {
    Durable { revision: u64 },
    OfflineImport,
}

type CreditContexts = BTreeMap<AccountId, Arc<xln_rscore_engine::credit_policy::CreditorContext>>;

impl ResidentConsensusEngine {
    /// Replace the entire per-wave view. An absent row removes any previous cap.
    pub fn set_credit_contexts(&mut self, contexts: CreditContexts) {
        self.credit = Arc::new(contexts);
    }

    /// Identity shared with the parent Entity signer. Runtime verifies this
    /// once, allowing Account-worker signatures to enter the Entity manifest
    /// without a hot-path ECDSA recovery.
    pub fn local_signer_binding(&self) -> Result<(&str, [u8; 20]), BatchError> {
        let address = address_of_private_key(&self.private_key)
            .ok_or_else(|| BatchError::Signing("address".to_string()))?;
        Ok((&self.signer_id, address))
    }

    /// Restore every Account exactly once and move it into its permanent
    /// worker-owned shard and reconstruct the canonical Account forest root.
    pub fn restore(
        engine_generation: EngineGeneration,
        worker_count: usize,
        revision: u64,
        private_key: [u8; 32],
        signer_id: String,
        swap_market: Arc<SwapMarketPolicy>,
        seeds: Vec<AccountSeed>,
    ) -> Result<Self, BatchError> {
        Self::restore_seeded(
            engine_generation,
            worker_count,
            private_key,
            signer_id,
            swap_market,
            seeds,
            SeedRestoreMode::Durable { revision },
        )
    }

    /// Import a pre-authority Account forest exactly once. Unlike an exact
    /// durable restore, every seeded Account is dirty against an empty
    /// checkpoint baseline so the first Runtime checkpoint persists the full
    /// authority before a signed Runtime frame may reference it.
    pub fn import_existing(
        engine_generation: EngineGeneration,
        worker_count: usize,
        private_key: [u8; 32],
        signer_id: String,
        swap_market: Arc<SwapMarketPolicy>,
        seeds: Vec<AccountSeed>,
    ) -> Result<Self, BatchError> {
        Self::restore_seeded(
            engine_generation,
            worker_count,
            private_key,
            signer_id,
            swap_market,
            seeds,
            SeedRestoreMode::OfflineImport,
        )
    }

    fn restore_seeded(
        engine_generation: EngineGeneration,
        worker_count: usize,
        private_key: [u8; 32],
        signer_id: String,
        swap_market: Arc<SwapMarketPolicy>,
        seeds: Vec<AccountSeed>,
        mode: SeedRestoreMode,
    ) -> Result<Self, BatchError> {
        if worker_count == 0 || worker_count > MAX_BATCH_WORKERS {
            return Err(BatchError::InvalidWorkerCount(worker_count));
        }
        if private_key == [0; 32] || signer_id.is_empty() {
            return Err(BatchError::SignerRequired);
        }
        let mut identities = BTreeMap::new();
        for seed in &seeds {
            let owner = *seed.replica.owner().as_bytes();
            if let std::collections::btree_map::Entry::Vacant(entry) = identities.entry(owner) {
                entry.insert(Arc::new(build_signing_identity(
                    owner,
                    private_key,
                    &signer_id,
                )?));
            }
        }
        let entries = seeds
            .into_iter()
            .map(|seed| restore_seed_account(seed, &swap_market))
            .collect::<Result<Vec<_>, _>>()?;
        let base_proposable = proposable_from_entries(&entries)?;
        let base_rebalance_work = rebalance_work_from_entries(&entries)?;
        let base_lock_deadlines = lock_deadlines_from_entries(&entries)?;
        let base_public_pinned = public_pinned_from_entries(&entries);
        let signer_owners = entries
            .iter()
            .map(|(account_id, account, _)| (*account_id, *account.replica().owner().as_bytes()))
            .collect::<BTreeMap<_, _>>();
        let forest = match mode {
            SeedRestoreMode::Durable { revision } => {
                ResidentAccountForest::restore(worker_count, revision, entries)?
            }
            SeedRestoreMode::OfflineImport => {
                ResidentAccountForest::import_existing(worker_count, entries)?
            }
        };
        Ok(Self {
            engine_generation,
            forest,
            private_key,
            signer_id: Arc::from(signer_id),
            identities,
            swap_market,
            round_owner: None,
            base_proposable,
            credit: Arc::default(),
            inbound_proposable: None,
            candidate_proposable: None,
            base_rebalance_work,
            inbound_rebalance_work: None,
            candidate_rebalance_work: None,
            base_lock_deadlines,
            inbound_lock_deadlines: None,
            candidate_lock_deadlines: None,
            base_public_pinned,
            inbound_public_pinned: None,
            candidate_public_pinned: None,
            signer_owners,
            inbound_owner_adds: BTreeMap::new(),
            candidate_owner_adds: BTreeMap::new(),
            round_identity_added: None,
            round_abort_armed: false,
        })
    }

    /// Restore the exact durable Account authority directly into resident
    /// worker shards. Every check completes before an engine is returned; no
    /// legacy forest or second live copy of the Account values is constructed.
    pub fn restore_exact(
        engine_generation: EngineGeneration,
        worker_count: usize,
        private_key: [u8; 32],
        default_signer_id: String,
        swap_market: Arc<SwapMarketPolicy>,
        expected: CheckpointToken,
        rows: Vec<AccountRestore>,
    ) -> Result<Self, BatchError> {
        if worker_count == 0 || worker_count > MAX_BATCH_WORKERS {
            return Err(BatchError::InvalidWorkerCount(worker_count));
        }
        if private_key == [0; 32] || default_signer_id.is_empty() {
            return Err(BatchError::SignerRequired);
        }
        if rows.len() != expected.account_count {
            return Err(BatchError::CheckpointIncomplete {
                actual: rows.len(),
                expected: expected.account_count,
            });
        }

        let mut seen = BTreeSet::new();
        let mut identities = BTreeMap::new();
        let mut signer_rows = Vec::with_capacity(rows.len());
        let mut entries = Vec::with_capacity(rows.len());
        for row in rows {
            if !seen.insert(row.account_id) {
                return Err(BatchError::DuplicateAccount(row.account_id));
            }
            let owner = *row.replica.owner().as_bytes();
            if row.signer_id != default_signer_id {
                return Err(BatchError::SignerRebind {
                    entity_id: root_hex(owner),
                    actual: row.signer_id,
                    expected: default_signer_id.clone(),
                });
            }
            if let std::collections::btree_map::Entry::Vacant(entry) = identities.entry(owner) {
                entry.insert(Arc::new(build_signing_identity(
                    owner,
                    private_key,
                    &default_signer_id,
                )?));
            }
            let restored = restore_checkpoint_account(row, &swap_market)?;
            signer_rows.push((restored.account_id, restored.owner, restored.signer_id));
            entries.push((restored.account_id, restored.account, restored.leaf));
        }

        let base_proposable = proposable_from_entries(&entries)?;
        let base_rebalance_work = rebalance_work_from_entries(&entries)?;
        let base_lock_deadlines = lock_deadlines_from_entries(&entries)?;
        let base_public_pinned = public_pinned_from_entries(&entries);
        let forest = ResidentAccountForest::restore(worker_count, expected.revision, entries)?;
        if forest.len() != expected.account_count {
            return Err(BatchError::CheckpointIncomplete {
                actual: forest.len(),
                expected: expected.account_count,
            });
        }
        if forest.revision() != expected.revision {
            return Err(BatchError::CheckpointRevision {
                actual: forest.revision(),
                expected: expected.revision,
            });
        }
        let root = forest.accounts_root();
        if root != expected.accounts_root {
            return Err(BatchError::CheckpointRoot {
                actual: root_hex(root),
                expected: root_hex(expected.accounts_root),
            });
        }
        let digest = crate::checkpoint::signer_digest(
            signer_rows
                .iter()
                .map(|(account_id, owner, signer_id)| (*account_id, *owner, signer_id.as_str())),
        );
        if digest != expected.signer_digest {
            return Err(BatchError::CheckpointSignerDigest {
                actual: root_hex(digest),
                expected: root_hex(expected.signer_digest),
            });
        }
        Ok(Self {
            engine_generation,
            forest,
            private_key,
            signer_id: Arc::from(default_signer_id),
            identities,
            swap_market,
            round_owner: None,
            base_proposable,
            credit: Arc::default(),
            inbound_proposable: None,
            candidate_proposable: None,
            base_rebalance_work,
            inbound_rebalance_work: None,
            candidate_rebalance_work: None,
            base_lock_deadlines,
            inbound_lock_deadlines: None,
            candidate_lock_deadlines: None,
            base_public_pinned,
            inbound_public_pinned: None,
            candidate_public_pinned: None,
            signer_owners: signer_rows
                .iter()
                .map(|(account_id, owner, _)| (*account_id, *owner))
                .collect(),
            inbound_owner_adds: BTreeMap::new(),
            candidate_owner_adds: BTreeMap::new(),
            round_identity_added: None,
            round_abort_armed: false,
        })
    }

    pub const fn engine_generation(&self) -> EngineGeneration {
        self.engine_generation
    }

    pub fn worker_count(&self) -> usize {
        self.forest.worker_count()
    }

    /// Abort the current in-memory Entity frame, finished or not: until the
    /// next round starts, a cross-market pair may still withdraw it. The
    /// parent-selected Account head remains the base; no durable state or
    /// alternate root is introduced.
    pub fn abort_entity_round(&mut self) -> Result<(), BatchError> {
        if !self.round_abort_armed {
            return Ok(());
        }
        self.forest.abort_entity_round()?;
        self.inbound_proposable = None;
        self.candidate_proposable = None;
        self.inbound_rebalance_work = None;
        self.candidate_rebalance_work = None;
        self.inbound_lock_deadlines = None;
        self.candidate_lock_deadlines = None;
        self.inbound_public_pinned = None;
        self.candidate_public_pinned = None;
        self.inbound_owner_adds.clear();
        self.candidate_owner_adds.clear();
        self.round_owner = None;
        if let Some(owner) = self.round_identity_added.take() {
            self.identities.remove(&owner);
        }
        self.round_abort_armed = false;
        Ok(())
    }

    pub fn complete_entity_round(&mut self) {
        self.round_identity_added = None;
        self.round_abort_armed = false;
    }

    /// Reuse the configured resident worker set for pure, ordered batches
    /// that precede an Account phase. The callback cannot access worker state.
    pub fn map_stateless_ordered<T, R, F>(
        &mut self,
        items: Vec<T>,
        apply: F,
    ) -> Result<Vec<R>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: Fn(T) -> R + Send + Sync + 'static,
    {
        self.forest.map_stateless_ordered(items, apply)
    }

    pub fn map_entity_stage_ordered<T, R, F>(
        &mut self,
        items: Vec<T>,
        apply: F,
    ) -> Result<Vec<R>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: Fn(T) -> R + Send + Sync + 'static,
    {
        self.forest.map_entity_stage_ordered(items, apply)
    }

    pub fn revision(&self) -> u64 {
        self.forest.revision()
    }

    pub fn accounts_root(&self) -> [u8; 32] {
        self.forest.accounts_root()
    }

    pub fn account_count(&self) -> usize {
        self.forest.len()
    }

    pub fn contains_account(&self, account_id: AccountId) -> bool {
        self.signer_owners.contains_key(&account_id)
    }

    /// Rebuild the RAM-only matcher authorization index from the canonical
    /// Account heads. This single bounded scan is used only at Entity
    /// bootstrap/recovery; live frames update the index from committed Account
    /// outputs and never rescan the forest.
    pub fn orderbook_account_snapshots(
        &mut self,
    ) -> Result<Vec<ResidentOrderbookAccountSnapshot>, BatchError> {
        self.forest
            .read_all(|account_id, account| {
                let identity = account.replica().state().identity();
                let offers = account
                    .replica()
                    .state()
                    .swap_offers()
                    .map(|offer| {
                        offer.snapshot(identity.left().to_string(), identity.right().to_string())
                    })
                    .collect();
                let mut resolving_offer_ids = BTreeSet::new();
                let mut collect = |txs: &[AccountTx]| {
                    for tx in txs {
                        if let AccountTx::SwapResolve { offer_id, .. } = tx {
                            resolving_offer_ids.insert(offer_id.clone());
                        }
                    }
                };
                if let Some(pending) = account.pending() {
                    collect(&pending.frame.txs);
                }
                collect(account.mempool());
                Ok(ResidentOrderbookAccountSnapshot {
                    account_id,
                    offers,
                    resolving_offer_ids,
                })
            })
            .map(|rows| rows.into_iter().map(|(_, row)| row).collect())
    }

    /// Export the exact dirty Account rows only after the parent Entity has
    /// attached every fresh witness to the resident candidate.
    pub fn export_checkpoint(&mut self) -> Result<AccountsCheckpoint, BatchError> {
        let signer_digest = self.checkpoint_signer_digest()?;
        let account_count = self.forest.len();
        let signer_id = Arc::clone(&self.signer_id);
        let exported =
            self.forest
                .export_checkpoint_dirty(move |account_id, account, previous| {
                    let leaf = leaf_root(account_id, account)?;
                    account_rows(account_id, account, previous, leaf, &signer_id)
                        .map_err(|error| state_error(account_id, &error))
                })?;
        Ok(AccountsCheckpoint {
            token: CheckpointToken {
                base_revision: exported.base_revision,
                revision: exported.revision,
                accounts_root: exported.accounts_root,
                signer_digest,
                account_count,
            },
            accounts: exported
                .rows
                .into_iter()
                .map(|(_, account)| account)
                .collect(),
            removed: exported.removed,
        })
    }

    pub fn account_shard_metrics(&self) -> Vec<crate::AccountShardMetric> {
        self.forest.metrics()
    }

    /// Accumulated wall-clock observability per resident phase kind.
    /// Timing-only: never influences committed roots or replay parity.
    pub fn account_phase_metrics(&self) -> Vec<crate::AccountPhaseMetric> {
        self.forest.phase_metrics()
    }

    pub fn entity_worker_metrics(&self) -> (&[u64], &[u64]) {
        self.forest.entity_worker_metrics()
    }

    pub fn entity_stage_invocations(&self) -> u64 {
        self.forest.entity_stage_invocations()
    }

    /// Exact resident worklist before Entity adds same-round transactions.
    /// Values stay inside their owner workers; only matching Account ids cross
    /// back to the coordinator.
    pub fn proposable_account_ids(&self) -> Result<Vec<AccountId>, BatchError> {
        Ok(self.active_proposable()?.iter().copied().collect())
    }

    /// Exact pre-round worklist selected by the parent Account root.
    ///
    /// The live envelope may still hold both a base and prior candidate. A
    /// caller assembling positional Entity outputs must select the same branch
    /// as inbound before recording the frame-start work prefix.
    pub fn selected_proposable_account_ids(
        &self,
        expected_accounts_root: [u8; 32],
    ) -> Result<Vec<AccountId>, BatchError> {
        // TS primes the frame worklist after the inbound Account stage
        // (application.ts prepare → primeEntityFrameAccountWork), so an ACK
        // admitted this frame already made its Account proposable. Once the
        // inbound phase ran, its set is the canonical frame-start prefix; the
        // branch check only matters before any inbound work exists.
        if let Some(inbound) = self.inbound_proposable.as_ref() {
            return Ok(inbound.iter().copied().collect());
        }
        let selected = if self
            .forest
            .expected_uses_candidate(expected_accounts_root)?
        {
            self.candidate_proposable
                .as_ref()
                .ok_or(BatchError::EntityRoundMissing)?
        } else {
            &self.base_proposable
        };
        Ok(selected.iter().copied().collect())
    }

    pub fn has_proposable_accounts(&self) -> Result<bool, BatchError> {
        Ok(!self.active_proposable()?.is_empty())
    }

    pub fn rebalance_account_ids(&self) -> Result<Vec<AccountId>, BatchError> {
        Ok(self.active_rebalance_work()?.keys().copied().collect())
    }

    pub fn has_rebalance_work(&self) -> Result<bool, BatchError> {
        Ok(!self.active_rebalance_work()?.is_empty())
    }

    pub fn hub_rebalance_views(
        &mut self,
        account_ids: Vec<AccountId>,
    ) -> Result<Vec<(AccountId, ResidentHubRebalanceAccountView)>, BatchError> {
        self.forest.read_outbound(
            account_ids
                .into_iter()
                .map(|account_id| (account_id, ()))
                .collect(),
            |account_id, account, _, ()| {
                let state = account.replica().state();
                let settlement_transition_pending = account
                    .mempool()
                    .iter()
                    .chain(
                        account
                            .pending()
                            .into_iter()
                            .flat_map(|pending| pending.frame.txs.iter()),
                    )
                    .any(|tx| matches!(tx, AccountTx::SettleTransition { .. }));
                let requested_rebalance = state
                    .requested_rebalance_entries()
                    .map_err(|error| state_error(account_id, &error))?;
                let requested_fee_state = state
                    .requested_rebalance_fee_entries()
                    .map_err(|error| state_error(account_id, &error))?
                    .into_iter()
                    .map(|(token_id, fee)| {
                        (
                            token_id,
                            ResidentHubRebalanceFeeState {
                                request_id: fee.request_id,
                                fee_paid_upfront: fee.fee_paid_upfront,
                                policy_version: fee.policy_version,
                                requested_at: fee.requested_at,
                                refund: fee.refund.is_some(),
                                refunded_amount: fee
                                    .refund
                                    .as_ref()
                                    .map(|refund| refund.refunded_amount.clone()),
                            },
                        )
                    })
                    .collect();
                Ok(ResidentHubRebalanceAccountView {
                    active: crate::consensus::active(account)?,
                    pending_frame: account.pending().is_some(),
                    settlement_transition_pending,
                    settlement_workspace: state.settlement_workspace().cloned(),
                    requested_rebalance,
                    requested_fee_state,
                    submitted_at_by_token: account
                        .replica()
                        .envelope()
                        .rebalance_shadow_submitted_rows(),
                    deltas: state.deltas().cloned().collect(),
                    owner_side: account.replica().owner_side(),
                })
            },
        )
    }

    /// Whether a periodic tick can move an Account of the committed root that the parent Runtime
    /// selected, read before it derives an on-demand scheduled wake.
    pub fn selected_needs_rebalance_tick(
        &self,
        expected_accounts_root: [u8; 32],
    ) -> Result<bool, BatchError> {
        let selected = if self
            .forest
            .expected_uses_candidate(expected_accounts_root)?
        {
            self.candidate_rebalance_work
                .as_ref()
                .ok_or(BatchError::EntityRoundMissing)?
        } else {
            &self.base_rebalance_work
        };
        Ok(selected.values().any(|work| *work == RebalanceWork::Tick))
    }

    /// TS `collectDerivedDeadlines` over Account locks, on the same base or
    /// candidate view `selected_needs_rebalance_tick` uses: the earliest committed
    /// HTLC timelock and every lock due at or before `now`, in (timelock,
    /// lockId) order. Coordinator-local; no worker round-trip.
    pub fn selected_htlc_deadlines(
        &self,
        expected_accounts_root: [u8; 32],
        now: u64,
        j_clock: Option<(u64, u64, u64)>,
    ) -> Result<HtlcDeadlineView, BatchError> {
        let selected = if self
            .forest
            .expected_uses_candidate(expected_accounts_root)?
        {
            self.candidate_lock_deadlines
                .as_ref()
                .ok_or(BatchError::EntityRoundMissing)?
        } else {
            &self.base_lock_deadlines
        };
        Ok(htlc_deadlines(selected, now, j_clock))
    }

    /// Every HTLC lock due at or before `now` on the round's active Account
    /// view, in (timelock, lockId) order.
    pub fn expired_htlc_locks(
        &self,
        now: u64,
        j_clock: Option<(u64, u64, u64)>,
    ) -> Result<Vec<(AccountId, String, u64)>, BatchError> {
        Ok(htlc_deadlines(self.active_lock_deadlines()?, now, j_clock).1)
    }

    /// Read only the source peers selected by Entity. Runtime uses its committed
    /// parent root, while execution uses the Account round active at this wake.
    pub fn source_claim_pulls(
        &mut self,
        peers: Vec<AccountId>,
        selected_root: Option<[u8; 32]>,
    ) -> Result<Vec<(AccountId, Vec<CanonicalValue>)>, BatchError> {
        if peers.is_empty() {
            return Ok(Vec::new());
        }
        let requests = peers.into_iter().map(|id| (id, ())).collect();
        let read = |account: &AccountConsensus| {
            if !active(account)? {
                return Ok(Vec::new());
            }
            Ok(account
                .replica()
                .state()
                .pulls()
                .map(|(_, value)| value.clone())
                .collect())
        };
        match selected_root {
            Some(root) => self
                .forest
                .read_selected(root, requests, move |_, account, ()| read(account)),
            None => self
                .forest
                .read_outbound(requests, move |_, account, _, ()| read(account)),
        }
    }

    /// Read what decides when a known secret must act, for the named committed
    /// inbound locks. Runtime selects its parent root; Entity reads its round.
    pub fn secret_due_accounts(
        &mut self,
        requests: Vec<(AccountId, Vec<String>)>,
        selected_root: Option<[u8; 32]>,
    ) -> Result<BTreeMap<AccountId, SecretDueAccount>, BatchError> {
        let read = |account: &AccountConsensus, hashlocks: Vec<String>| {
            let replica = account.replica();
            let dispute = replica.envelope().field("activeDispute");
            let timelock = |id: String| {
                let lock = replica.state().htlc_lock(&id)?;
                Some((id, u64::try_from(lock.timelock()).unwrap_or(u64::MAX)))
            };
            Ok(SecretDueAccount {
                owes_ack: active(account)? && dispute.is_none(),
                dispute_on_chain: dispute
                    .is_some_and(|value| value.bool_field("observedOnChain") == Some(true)),
                timelocks: hashlocks.into_iter().filter_map(timelock).collect(),
            })
        };
        let rows = match selected_root {
            Some(root) => self
                .forest
                .read_selected(root, requests, move |_, account, ids| read(account, ids))?,
            None => self
                .forest
                .read_outbound(requests, move |_, account, _, ids| read(account, ids))?,
        };
        Ok(rows.into_iter().collect())
    }

    /// Read the committed active/inactive bit only for Accounts named by one
    /// authenticated J-event range. This stays shard-parallel and never scans
    /// the forest or materializes Account replicas at the coordinator.
    pub fn active_account_ids(
        &mut self,
        account_ids: Vec<AccountId>,
    ) -> Result<BTreeSet<AccountId>, BatchError> {
        let rows = self.forest.read_outbound(
            account_ids
                .into_iter()
                .map(|account_id| (account_id, ()))
                .collect(),
            |_, account, _, ()| active(account),
        )?;
        Ok(rows
            .into_iter()
            .filter_map(|(account_id, active)| active.then_some(account_id))
            .collect())
    }

    /// Accounts whose peer locked a payment to the owner under this hashlock.
    pub fn inbound_htlc_lock_accounts(
        &mut self,
        hashlock: &str,
    ) -> Result<Vec<AccountId>, BatchError> {
        let hashlock = hashlock.to_string();
        let rows = self.forest.read_all(move |_, account| {
            let replica = account.replica();
            Ok(replica
                .state()
                .htlc_lock(&hashlock)
                .is_some_and(|lock| lock.sender() != replica.owner_side()))
        })?;
        Ok(rows
            .into_iter()
            .filter_map(|(account_id, inbound)| inbound.then_some(account_id))
            .collect())
    }

    /// Point-read only the pre-round Account facts used to materialize a
    /// cross-J setup/clear command. The Runtime seed never enters workers;
    /// workers return only membership in the explicitly requested ids.
    pub fn cross_j_materialization_views(
        &mut self,
        requests: Vec<(AccountId, ResidentAccountFinancialViewRequest)>,
    ) -> Result<Vec<(AccountId, ResidentCrossJMaterializationView)>, BatchError> {
        self.forest.read_head(requests, |_, account, request| {
            let pulls = request
                .pull_ids
                .into_iter()
                .filter(|pull_id| account.replica().state().pull(pull_id).is_some())
                .collect();
            let swap_offers = request
                .swap_offer_ids
                .into_iter()
                .filter(|offer_id| account.replica().state().swap_offer(offer_id).is_some())
                .collect();
            let pending_cross_pull_close_ids = pending_cross_pull_close_ids(account);
            let status = account
                .replica()
                .envelope()
                .field("status")
                .and_then(|value| match value {
                    CanonicalValue::String(value) => Some(value.as_str()),
                    _ => None,
                })
                .unwrap_or("active");
            let active = status == "active";
            let disputed_with_active = status == "disputed"
                && account
                    .replica()
                    .envelope()
                    .field("activeDispute")
                    .is_some();
            Ok(ResidentCrossJMaterializationView {
                pull_ids: pulls,
                swap_offer_ids: swap_offers,
                pending_cross_pull_close_ids,
                active,
                disputed_with_active,
            })
        })
    }

    /// Free places, and what each payer can still lock, once everything uncommitted is taken.
    pub fn cross_j_opening_room(
        &mut self,
        requests: Vec<(AccountId, BTreeSet<(TokenId, Side)>)>,
    ) -> Result<Vec<(AccountId, OpeningRoom)>, BatchError> {
        self.forest.read_head(requests, |_, account, legs| {
            let pending = account.pending().into_iter();
            let uncommitted = pending
                .flat_map(|pending| &pending.frame.txs)
                .chain(account.mempool());
            let places = free_opening_places(account, uncommitted);
            let room = legs
                .into_iter()
                .map(|(token_id, payer)| {
                    let committed = account
                        .replica()
                        .state()
                        .delta(token_id)
                        .map(|delta| delta.perspective(payer).out_capacity)
                        .unwrap_or_default();
                    let room = committed - uncommitted_debit(account, token_id, payer);
                    ((token_id, payer), room)
                })
                .collect();
            Ok((places, room))
        })
    }

    /// Point-read the cross-market legs for the exact positional worklist:
    /// queued ones and those of the frame on its way to the peer. Missing ids
    /// fail loudly instead of being omitted from the returned vector.
    pub fn cross_j_opening_account_views(
        &mut self,
        requests: Vec<(AccountId, Vec<AccountTx>)>,
    ) -> Result<Vec<ResidentCrossJOpeningAccountView>, BatchError> {
        self.forest
            .read_head(requests, |account_id, account, staged_legs| {
                let mut mempool = cross_j_leg_txs(account.mempool());
                mempool.extend(staged_legs);
                let runnable = runnable(account);
                Ok(ResidentCrossJOpeningAccountView {
                    counterparty_entity_id: format!("0x{}", root_hex(*account_id.as_bytes())),
                    blocked_pull_ids: blocked_pull_ids(account, &mempool)?,
                    has_other_work: account
                        .mempool()
                        .iter()
                        .any(|tx| !is_cross_j_leg(tx) && runnable(tx)),
                    closes_can_go: !settlement_frozen(account),
                    active: active(account)?,
                    mempool,
                    pending_frame_txs: account
                        .pending()
                        .map(|pending| cross_j_leg_txs(&pending.frame.txs)),
                })
            })
            .map(|rows| rows.into_iter().map(|(_, view)| view).collect())
    }

    /// The cross-market work of the Account frames named by height and hash: our
    /// open proposal, or the committed head. `None` when neither matches.
    pub fn cross_j_frames(
        &mut self,
        mut requests: Vec<(AccountId, FrameNames)>,
    ) -> Result<ResidentCrossJFrames, BatchError> {
        requests.retain(|(account_id, _)| self.signer_owners.contains_key(account_id));
        Ok(self
            .forest
            .read_head(requests, |_, account, names| {
                Ok(names
                    .into_iter()
                    .map(|(height, hash)| {
                        let pending = account
                            .pending()
                            .map(|pending| (&pending.frame, pending.state_hash, false));
                        let current = account
                            .current()
                            .map(|current| (&current.frame, current.state_hash, true));
                        pending
                            .into_iter()
                            .chain(current)
                            .find(|(frame, state_hash, _)| {
                                frame.height == height && *state_hash == hash
                            })
                            .map(|(frame, _, committed)| ResidentCrossJFrame {
                                committed,
                                txs: frame
                                    .txs
                                    .iter()
                                    .filter(|tx| {
                                        matches!(
                                            tx,
                                            AccountTx::CrossPullLock { .. }
                                                | AccountTx::CrossPullClose { .. }
                                        )
                                    })
                                    .cloned()
                                    .collect(),
                            })
                    })
                    .collect())
            })?
            .into_iter()
            .collect())
    }

    /// Read canonical Account availability and owner-perspective capacities
    /// after the inbound visit. This mirrors the narrow fields consulted by
    /// TypeScript's `validatePreparedHtlcPayment`; it never materializes or
    /// copies an Account replica at the Entity coordinator.
    /// Pre-ingress point reads for the parent Entity's routed-refund guard.
    pub fn committed_outbound_htlc_lock_ids(
        &mut self,
        requests: Vec<(AccountId, Vec<String>)>,
    ) -> Result<BTreeMap<AccountId, BTreeSet<String>>, BatchError> {
        Ok(self
            .forest
            .read_head(requests, |_, account, ids| {
                let owner = account.replica().owner_side();
                let locks = ids
                    .into_iter()
                    .filter(|id| {
                        account
                            .replica()
                            .state()
                            .htlc_lock(id)
                            .or_else(|| {
                                account
                                    .replica()
                                    .state()
                                    .htlc_lock(&id.to_ascii_lowercase())
                            })
                            .is_some_and(|lock| lock.sender() == owner)
                    })
                    .map(|id| id.to_ascii_lowercase())
                    .collect();
                Ok(locks)
            })?
            .into_iter()
            .collect())
    }

    pub fn head_htlc_locks(
        &mut self,
        requests: Vec<(AccountId, Vec<String>)>,
    ) -> Result<HeadHtlcLockSides, BatchError> {
        Ok(self
            .forest
            .read_head(requests, |_, account, ids| {
                let locks = ids
                    .into_iter()
                    .filter_map(|id| {
                        account
                            .replica()
                            .state()
                            .htlc_lock(&id)
                            .or_else(|| {
                                account
                                    .replica()
                                    .state()
                                    .htlc_lock(&id.to_ascii_lowercase())
                            })
                            .map(xln_rscore_engine::HtlcLock::sender)
                            .or_else(|| {
                                // Bob can hold this signed obligation while his ACK
                                // is lost; committed locks alone cannot guard Alice.
                                has_pending_htlc_lock(account, &id)
                                    .then_some(account.replica().owner_side())
                            })
                            .map(|sender| (id, sender))
                    })
                    .collect();
                Ok((account.replica().owner_side(), locks))
            })?
            .into_iter()
            .collect())
    }

    pub fn local_financial_views(
        &mut self,
        requests: Vec<(AccountId, ResidentAccountFinancialViewRequest)>,
    ) -> Result<Vec<(AccountId, ResidentAccountFinancialView)>, BatchError> {
        self.forest
            .read_outbound(requests, |account_id, account, _, request| {
                let ResidentAccountFinancialViewRequest {
                    auto_rebalance_at,
                    rebalance_policy_tokens,
                    token_ids,
                    all_delta_token_ids,
                    htlc_lock_ids,
                    pull_ids,
                    swap_offer_ids,
                    pull_locks,
                    dispute,
                } = request;
                let active = match account
                    .replica()
                    .envelope()
                    .fields()
                    .iter()
                    .find(|(name, _)| name == "status")
                    .map(|(_, value)| value)
                {
                    None => true,
                    Some(CanonicalValue::String(value)) => value == "active",
                    Some(_) => false,
                };
                let owner_side = account.replica().owner_side();
                let pending_htlc_lock_ids = htlc_lock_ids
                    .iter()
                    .filter(|id| has_pending_htlc_lock(account, id))
                    .cloned()
                    .collect();
                let htlc_locks = htlc_lock_ids
                    .into_iter()
                    .filter_map(|lock_id| {
                        account
                            .replica()
                            .state()
                            .htlc_lock(&lock_id)
                            .or_else(|| {
                                account
                                    .replica()
                                    .state()
                                    .htlc_lock(&lock_id.to_ascii_lowercase())
                            })
                            .cloned()
                            .map(|lock| (lock_id, lock))
                    })
                    .collect();
                let settlement_transition_pending = account.pending().is_some_and(|pending| {
                    pending
                        .frame
                        .txs
                        .iter()
                        .any(|tx| matches!(tx, AccountTx::SettleTransition { .. }))
                }) || account
                    .mempool()
                    .iter()
                    .any(|tx| matches!(tx, AccountTx::SettleTransition { .. }));
                let pending_debit_tokens = pending_debit_tokens(account, &token_ids);
                let queued_debits = queued_debits(account, &token_ids);
                let pending_debits = {
                    let mut debits = BTreeMap::new();
                    if let Some(pending) = account.pending() {
                        for &token_id in &token_ids {
                            let amount =
                                token_debit(account, &pending.frame.txs, token_id, owner_side);
                            if amount > BigInt::from(0) {
                                debits.insert(token_id, amount);
                            }
                        }
                    }
                    debits
                };
                let mut owner_in_capacity = BTreeMap::new();
                let mut owner_out_capacity = BTreeMap::new();
                let mut owner_own_credit_limit = BTreeMap::new();
                let mut owner_peer_credit_limit = BTreeMap::new();
                for token_id in token_ids {
                    let Some(delta) = account.replica().state().delta(token_id) else {
                        continue;
                    };
                    let perspective = delta.perspective(owner_side);
                    owner_in_capacity.insert(token_id, perspective.in_capacity);
                    owner_out_capacity.insert(token_id, perspective.out_capacity);
                    owner_own_credit_limit.insert(token_id, perspective.own_credit_limit);
                    let mut projected = perspective.peer_credit_limit;
                    let project = |txs: &[AccountTx], projected: &mut BigInt| {
                        for tx in txs {
                            match tx {
                                AccountTx::SetCreditLimit {
                                    token_id: tx_token,
                                    amount,
                                } if tx_token == &token_id => *projected = amount.clone(),
                                _ => {}
                            }
                        }
                    };
                    if let Some(pending) = account.pending() {
                        project(&pending.frame.txs, &mut projected);
                    }
                    project(account.mempool(), &mut projected);
                    owner_peer_credit_limit.insert(token_id, projected);
                }
                let state = account.replica().state();
                let delta_token_ids = if all_delta_token_ids {
                    let mut ids: Vec<TokenId> =
                        state.deltas().map(|delta| delta.token_id()).collect();
                    ids.sort_by_key(|id| id.get());
                    ids
                } else {
                    Vec::new()
                };
                let pulls = pull_ids
                    .into_iter()
                    .filter_map(|pull_id| state.pull(&pull_id).cloned().map(|pull| (pull_id, pull)))
                    .collect();
                let left = state.identity().left().as_hex();
                let right = state.identity().right().as_hex();
                let swap_offers = swap_offer_ids
                    .into_iter()
                    .filter_map(|offer_id| {
                        state
                            .swap_offer(&offer_id)
                            .map(|offer| (offer_id, offer.snapshot(left.clone(), right.clone())))
                    })
                    .collect();
                let pending_cross_pull_close_ids = pending_cross_pull_close_ids(account);
                let dispute = dispute
                    .then(|| -> Result<ResidentAccountDisputeView, BatchError> {
                        let replica = account.replica();
                        let state = replica.state();
                        let left = state.identity().left().as_hex();
                        let right = state.identity().right().as_hex();
                        let swap_offers = state
                            .swap_offers()
                            .map(|offer| offer.snapshot(left.clone(), right.clone()))
                            .collect();
                        let payment_hashlocks = state
                            .htlc_locks()
                            .map(|lock| lock.hashlock().as_str().to_string())
                            .collect();
                        let pending = account.pending().map(|pending| &pending.frame.txs);
                        let owner_is_left = replica.owner_side() == xln_rscore_engine::Side::Left;
                        let pending_swap_fills = pending_swap_fills(
                            state,
                            owner_is_left,
                            pending.into_iter().flatten().chain(account.mempool()),
                        );
                        let clause_evaluator = replica.clause_evaluator().copied();
                        let post_pending = account.pending().map(|pending_frame| {
                            let candidate_replica = pending_frame.candidate();
                            let candidate_state = candidate_replica.state();
                            let candidate_left = candidate_state.identity().left().as_hex();
                            let candidate_right = candidate_state.identity().right().as_hex();
                            let candidate_swap_offers = candidate_state
                                .swap_offers()
                                .map(|offer| {
                                    offer.snapshot(candidate_left.clone(), candidate_right.clone())
                                })
                                .collect();
                            let candidate_hashlocks = candidate_state
                                .htlc_locks()
                                .map(|lock| lock.hashlock().as_str().to_string())
                                .collect();
                            let mempool_swap_fills = self::pending_swap_fills(
                                candidate_state,
                                owner_is_left,
                                account.mempool().iter(),
                            );
                            let candidate_proof_body = clause_evaluator
                                .ok_or_else(|| "CLAUSE_EVALUATOR_MISSING".to_string())
                                .and_then(|address| {
                                    xln_rscore_engine::build_dispute_proof_body(
                                        candidate_replica,
                                        &address,
                                    )
                                    .map_err(|error| error.to_string())
                                });
                            PostPendingDisputeView {
                                proof_body: candidate_proof_body,
                                payment_hashlocks: candidate_hashlocks,
                                swap_offers: candidate_swap_offers,
                                mempool_swap_fills,
                            }
                        });
                        Ok(ResidentAccountDisputeView {
                            lending_claims: state
                                .lending_claims()
                                .map_err(|e| BatchError::FinancialView(e.to_string()))?
                                .into_iter()
                                .map(|(id, claim)| DisputedLendingClaim {
                                    id,
                                    kind: claim.kind,
                                    token_id: claim.token_id,
                                    creditor_is_left: claim.creditor_is_left,
                                })
                                .collect(),
                            status: replica
                                .envelope()
                                .field("status")
                                .and_then(|value| match value {
                                    CanonicalValue::String(value) => Some(value.clone()),
                                    _ => None,
                                })
                                .unwrap_or_else(|| "active".into()),
                            dispute_prepare: replica.envelope().field("disputePrepare").cloned(),
                            active_dispute: replica.envelope().field("activeDispute").cloned(),
                            local_dispute: account.dispute().cloned(),
                            pending_dispute: account
                                .pending()
                                .and_then(|pending| pending.proposal_dispute())
                                .cloned(),
                            domain: state.identity().domain().clone(),
                            counterparty_dispute: account.counterparty_dispute().cloned(),
                            post_settlement_dispute: account
                                .post_settlement_dispute()
                                .map_err(|error| BatchError::FinancialView(error.to_string()))?,
                            current_height: account.current_height(),
                            counterparty_refresh_epoch:
                                xln_rscore_engine::counterparty_refresh_epoch(account)
                                    .map_err(|error| BatchError::FinancialView(error.to_string()))?,
                            proof_body: clause_evaluator
                                .ok_or_else(|| "CLAUSE_EVALUATOR_MISSING".to_string())
                                .and_then(|address| {
                                    xln_rscore_engine::build_dispute_proof_body(replica, &address)
                                        .map_err(|error| error.to_string())
                                }),
                            j_nonce: state.j_nonce(),
                            settlement_workspace: state.settlement_workspace().is_some(),
                            queued_settlement: account
                                .mempool()
                                .iter()
                                .any(|tx| matches!(tx, AccountTx::SettleTransition { .. })),
                            owner_is_left: replica.owner_side() == xln_rscore_engine::Side::Left,
                            clause_evaluator,
                            payment_hashlocks,
                            pull_ids: state
                                .pull_ids()
                                .map_err(|error| BatchError::FinancialView(error.to_string()))?,
                            pull_count: state.pull_count(),
                            swap_offers,
                            pending_swap_fills,
                            post_pending,
                        })
                    })
                    .transpose()?;
                Ok(ResidentAccountFinancialView {
                    lending: {
                        let mut view = account
                            .replica()
                            .lending_view()
                            .map_err(|e| BatchError::FinancialView(e.to_string()))?;
                        view.busy = account.pending().is_some() || !account.mempool().is_empty();
                        view
                    },
                    active,
                    dispute_config: state.dispute_config(),
                    owner_side,
                    owner_in_capacity,
                    owner_out_capacity,
                    pending_debit_tokens,
                    outstanding_txs: account.mempool().len()
                        + account
                            .pending()
                            .map_or(0, |pending| pending.frame.txs.len()),
                    queued_debits,
                    pending_debits,
                    owner_own_credit_limit,
                    owner_peer_credit_limit,
                    settlement_workspace: account.replica().state().settlement_workspace().cloned(),
                    settlement_transition_pending,
                    settlement_auto_approvable: account
                        .replica()
                        .state()
                        .settlement_workspace()
                        .map(|_| {
                            xln_rscore_engine::can_auto_approve_settlement_workspace(
                                account.replica(),
                                owner_side == xln_rscore_engine::Side::Left,
                            )
                        }),
                    settlement_execution: xln_rscore_engine::prepare_settlement_execution(
                        account.replica(),
                    ),
                    submitted_rebalance_tokens: account
                        .replica()
                        .envelope()
                        .rebalance_shadow_submitted_rows()
                        .into_iter()
                        .map(|(token_id, _)| token_id)
                        .collect(),
                    auto_rebalance: match auto_rebalance_at {
                        Some(now) => account
                            .auto_rebalance_candidates(now, &rebalance_policy_tokens)
                            .map_err(|error| crate::consensus::state_error(account_id, &error))?,
                        None => Vec::new(),
                    },
                    rebalance_active_quote: account
                        .replica()
                        .envelope()
                        .rebalance_active_quote()
                        .map_err(|error| BatchError::AccountsTree {
                        account_id,
                        detail: error.to_string(),
                    })?,
                    htlc_locks,
                    pending_htlc_lock_ids,
                    pulls,
                    swap_offers,
                    pending_cross_pull_close_ids,
                    pull_preflights: pull_locks
                        .into_iter()
                        .map(|lock| {
                            let verdict = pull_preflight(account_id, account, &lock)?;
                            Ok::<_, BatchError>((lock, verdict))
                        })
                        .collect::<Result<_, _>>()?,
                    delta_token_ids,
                    dispute,
                })
            })
    }

    pub fn deferred_settlement_approvals(
        &mut self,
        requests: Vec<(AccountId, DeferredApprovalRequest)>,
    ) -> Result<Vec<DeferredSettlementApproval>, BatchError> {
        Ok(self
            .forest
            .read_outbound(
                requests,
                |account_id, account, _, (approved_hash, held_closes)| {
                    let mut account = account.clone();
                    account.drop_stale_settlement_hankos();
                    let transition_queued = account
                        .mempool()
                        .iter()
                        .any(|tx| matches!(tx, AccountTx::SettleTransition { .. }));
                    if account.pending().is_some() || transition_queued {
                        return Ok(DeferredSettlementApproval::Wait { account_id });
                    }
                    let Some(CanonicalValue::Object(workspace)) =
                        account.replica().state().settlement_workspace()
                    else {
                        return Ok(DeferredSettlementApproval::Invalid { account_id });
                    };
                    let get = |name: &str| {
                        workspace
                            .iter()
                            .find_map(|(key, value)| (key == name).then_some(value))
                    };
                    let Some(CanonicalValue::String(current_hash)) = get("workspaceHash") else {
                        return Err(BatchError::AccountsTree {
                            account_id,
                            detail: "SETTLEMENT_WORKSPACE_HASH_INVALID".into(),
                        });
                    };
                    let Some(CanonicalValue::String(status)) = get("status") else {
                        return Err(BatchError::AccountsTree {
                            account_id,
                            detail: "SETTLEMENT_WORKSPACE_STATUS_INVALID".into(),
                        });
                    };
                    if current_hash != &approved_hash || status == "submitted" {
                        return Ok(DeferredSettlementApproval::Invalid { account_id });
                    }
                    let proof_pinned = [
                        "settlementHash",
                        "leftHanko",
                        "rightHanko",
                        "postSettlementDisputeProof",
                    ]
                    .iter()
                    .any(|name| get(name).is_some());
                    // Work that cannot go now does not drain, so nothing waits for it. Only an
                    // active Account moves at all.
                    let runnable = runnable(&account);
                    let drains = !active(&account)?
                        || account.mempool().iter().any(|tx| {
                            runnable(tx)
                                && !held_closes
                                    .as_ref()
                                    .is_some_and(|held| is_held_leg(tx, held))
                        });
                    if !account.mempool().is_empty() && drains && !proof_pinned {
                        return Ok(DeferredSettlementApproval::Wait { account_id });
                    }
                    let draft = account
                        .settlement_hanko_draft()
                        .map_err(|error| state_error(account_id, &error))?;
                    Ok(DeferredSettlementApproval::Ready(Box::new(
                        PendingSettlementHankoDraft { account_id, draft },
                    )))
                },
            )?
            .into_iter()
            .map(|(_, disposition)| disposition)
            .collect())
    }

    /// Attach witnesses produced by the just-certified Entity frame and admit
    /// the now-complete Hanko transitions to the existing outbound candidate.
    /// Account tx hashing excludes these post-commit witnesses, so every leaf
    /// and the already-certified accounts root remain byte-identical.
    pub fn attach_certified_settlement_hankos(
        &mut self,
        drafts: Vec<CertifiedSettlementHankoDraft>,
    ) -> Result<(), BatchError> {
        if drafts.is_empty() {
            return Ok(());
        }
        let account_ids = drafts
            .iter()
            .map(|draft| draft.pending.account_id)
            .collect::<Vec<_>>();
        self.forest.apply_outbound_continue(
            OutboundContinuationKind::SettlementHankoAttach,
            drafts
                .into_iter()
                .map(|draft| (draft.pending.account_id, draft))
                .collect(),
            |account_id, current, certified| {
                let mut account = current
                    .ok_or(BatchError::CandidateAccountNotFound(account_id))?
                    .clone();
                let before = leaf_root(account_id, &account)?;
                account
                    .attach_certified_settlement_hanko(
                        certified.pending.draft,
                        certified.settlement_hanko.as_deref(),
                        certified.dispute_hanko.as_deref(),
                    )
                    .map_err(|error| state_error(account_id, &error))?;
                let after = leaf_root(account_id, &account)?;
                if before != after {
                    return Err(BatchError::AccountsTree {
                        account_id,
                        detail: "SETTLEMENT_POST_COMMIT_WITNESS_MOVED_ACCOUNT_LEAF".into(),
                    });
                }
                Ok(ResidentAccountAction::Put {
                    value: account,
                    value_digest: after,
                    result: (),
                })
            },
        )?;
        if let Some(proposable) = &mut self.candidate_proposable {
            proposable.extend(account_ids);
        }
        Ok(())
    }

    /// Canonical on-demand operator projection for one Account. The Account
    /// stays resident on its shard worker and only the requested token rows
    /// cross the boundary; no full forest scan or durable read model exists.
    /// Explicit bounded view of finalized heads; never read an outbound candidate.
    pub fn read_account_views(
        &mut self,
        account_ids: Vec<AccountId>,
        project: fn(&AccountConsensus) -> Result<CanonicalValue, xln_rscore_engine::StateError>,
    ) -> Result<Vec<(AccountId, CanonicalValue)>, BatchError> {
        self.forest.read_head(
            account_ids.into_iter().map(|id| (id, ())).collect(),
            move |id, account, ()| {
                project(account).map_err(|error| crate::consensus::state_error(id, &error))
            },
        )
    }

    /// Preflight HTLC observations read committed heads, before any Entity round exists.
    pub fn read_head_capacities(
        &mut self,
        requests: Vec<(AccountId, Vec<TokenId>)>,
    ) -> Result<Vec<(AccountId, ResidentAccountCapacities)>, BatchError> {
        self.forest.read_head(requests, |_, account, tokens| {
            Ok(tokens
                .into_iter()
                .filter_map(|token| {
                    account.replica().state().delta(token).map(|delta| {
                        let view = delta.perspective(account.replica().owner_side());
                        (token, (view.in_capacity, view.out_capacity))
                    })
                })
                .collect())
        })
    }

    /// Preflight HTLC capacity views including active status and committed
    /// outbound HTLC locks so uncommitted Paybook obligations are never
    /// double-counted.
    pub fn read_head_htlc_capacity_views(
        &mut self,
        requests: Vec<ResidentHtlcCapacityRequest>,
    ) -> Result<Vec<ResidentHtlcCapacityView>, BatchError> {
        self.forest
            .read_head(requests, |_, account, (tokens, lock_ids)| {
                let active = match account
                    .replica()
                    .envelope()
                    .fields()
                    .iter()
                    .find(|(name, _)| name == "status")
                    .map(|(_, value)| value)
                {
                    None => true,
                    Some(CanonicalValue::String(value)) => value == "active",
                    Some(_) => false,
                };
                let owner_side = account.replica().owner_side();
                let capacities = tokens
                    .into_iter()
                    .filter_map(|token| {
                        account.replica().state().delta(token).map(|delta| {
                            let view = delta.perspective(owner_side);
                            (token, (view.in_capacity, view.out_capacity))
                        })
                    })
                    .collect();
                let committed_locks = lock_ids
                    .into_iter()
                    .filter(|lock_id| {
                        let state = account.replica().state();
                        let lower = lock_id.to_ascii_lowercase();
                        state
                            .htlc_lock(lock_id)
                            .is_some_and(|lock| lock.sender() == owner_side)
                            || state
                                .htlc_lock(&lower)
                                .is_some_and(|lock| lock.sender() == owner_side)
                            || state.htlc_locks().any(|lock| {
                                lock.sender() == owner_side
                                    && lock.hashlock().as_str().eq_ignore_ascii_case(&lower)
                            })
                    })
                    .collect();
                Ok((active, capacities, committed_locks))
            })
    }

    /// Read exactly the Account root selected by the certified Entity.
    /// The previous round's signer index cannot answer this question: it
    /// omits Accounts created by the selected candidate until its promotion.
    pub fn proposal_heads_at(
        &mut self,
        root: [u8; 32],
        accounts: &BTreeSet<AccountId>,
    ) -> Result<Vec<(AccountId, ProposalHead)>, BatchError> {
        let requests = accounts.iter().map(|id| (*id, ())).collect();
        self.forest.read_selected(root, requests, |_, account, ()| {
            Ok(ProposalHead {
                current_height: account.current_height(),
                pending: account.pending().map(|p| (p.frame.height, p.state_hash)),
            })
        })
    }

    /// Recover only the sealed proposal of the paired source Account. The
    /// projection must not synthesize a new proposal or read another root.
    pub fn retained_opening_at(
        &mut self,
        root: [u8; 32],
        id: AccountId,
    ) -> Result<Option<crate::AccountInput>, BatchError> {
        let rows = self
            .forest
            .read_selected(root, vec![(id, ())], |_, account, ()| {
                Ok(account
                    .pending()
                    .and_then(|_| retained_recovery_input(account)))
            })?;
        Ok(rows.into_iter().next().and_then(|(_, input)| input))
    }

    pub fn retrying_target_at(
        &mut self,
        root: [u8; 32],
        id: AccountId,
        ack_hash: [u8; 32],
    ) -> Result<bool, BatchError> {
        let rows = self
            .forest
            .read_selected(root, vec![(id, ack_hash)], |_, account, hash| {
                Ok(account.retrying_refused_target(&hash))
            })?;
        Ok(rows.into_iter().any(|(_, retry)| retry))
    }

    pub fn account_status(
        &mut self,
        account_id: AccountId,
        token_ids: Vec<TokenId>,
    ) -> Result<Option<ResidentAccountStatusView>, BatchError> {
        if !self.signer_owners.contains_key(&account_id) {
            return Ok(None);
        }
        let mut rows =
            self.forest
                .read_head(vec![(account_id, token_ids)], |_, account, token_ids| {
                    let envelope = account.replica().envelope();
                    let field = |wanted: &str| {
                        envelope
                            .fields()
                            .iter()
                            .find_map(|(name, value)| (name == wanted).then_some(value))
                    };
                    let status = match field("status") {
                        None => "active".to_string(),
                        Some(CanonicalValue::String(value)) => value.clone(),
                        Some(_) => "invalid".to_string(),
                    };
                    let active_dispute = match field("activeDispute") {
                        Some(CanonicalValue::Object(fields)) => Some(fields),
                        _ => None,
                    };
                    let dispute_field = |wanted: &str| {
                        active_dispute.and_then(|fields| {
                            fields
                                .iter()
                                .find_map(|(name, value)| (name == wanted).then_some(value))
                        })
                    };
                    let settlement_workspace =
                        match account.replica().state().settlement_workspace() {
                            Some(CanonicalValue::Object(fields)) => Some(fields),
                            _ => None,
                        };
                    let settlement_text = |wanted: &str| {
                        settlement_workspace.and_then(|fields| {
                            fields.iter().find_map(|(name, value)| {
                                (name == wanted)
                                    .then_some(value)
                                    .and_then(|value| match value {
                                        CanonicalValue::String(value) => Some(value.clone()),
                                        _ => None,
                                    })
                            })
                        })
                    };
                    let owner_side = account.replica().owner_side();
                    let mut tokens = BTreeMap::new();
                    let mut owner_out_capacity = BTreeMap::new();
                    let mut owner_own_credit_limit = BTreeMap::new();
                    let mut owner_peer_credit_limit = BTreeMap::new();
                    for token_id in token_ids {
                        let delta = account.replica().state().delta(token_id).cloned();
                        if let Some(delta) = delta.as_ref() {
                            let perspective = delta.perspective(owner_side);
                            owner_out_capacity.insert(token_id, perspective.out_capacity);
                            owner_own_credit_limit.insert(token_id, perspective.own_credit_limit);
                            owner_peer_credit_limit.insert(token_id, perspective.peer_credit_limit);
                        }
                        tokens.insert(token_id, delta);
                    }
                    Ok(ResidentAccountStatusView {
                        active: status == "active",
                        status,
                        dispute_observed_on_chain: matches!(
                            dispute_field("observedOnChain"),
                            Some(CanonicalValue::Bool(true))
                        ),
                        dispute_observed_block_number: match dispute_field("observedBlockNumber") {
                            Some(CanonicalValue::Number(value)) => value.as_str().parse().ok(),
                            _ => None,
                        },
                        settlement_workspace_hash: settlement_text("workspaceHash"),
                        settlement_workspace_status: settlement_text("status"),
                        j_nonce: account.replica().state().j_nonce(),
                        current_height: account.current_height(),
                        pending_frame_height: account.pending().map(|pending| pending.frame.height),
                        pending_frame_state_hash: account
                            .pending()
                            .map(|pending| pending.state_hash),
                        mempool_len: account.mempool().len(),
                        tokens,
                        owner_out_capacity,
                        owner_own_credit_limit,
                        owner_peer_credit_limit,
                    })
                })?;
        Ok(rows.pop().map(|(_, status)| status))
    }

    /// Diagnostic read of one Account's projected leaf fields: the exact
    /// values hashed into its Entity account leaf. Replay mismatch reporting only;
    /// no durable read model and no full forest scan.
    pub fn account_envelope_fields(
        &mut self,
        account_id: AccountId,
    ) -> Result<Option<Vec<(String, CanonicalValue)>>, BatchError> {
        if !self.signer_owners.contains_key(&account_id) {
            return Ok(None);
        }
        let mut rows =
            self.forest
                .read_head(vec![(account_id, ())], |account_id, account, ()| {
                    account
                        .projected_leaf_fields()
                        .map_err(|error| crate::consensus::state_error(account_id, &error))
                })?;
        Ok(rows.pop().map(|(_, fields)| fields))
    }

    fn active_proposable(&self) -> Result<&BTreeSet<AccountId>, BatchError> {
        Ok(self
            .candidate_proposable
            .as_ref()
            .or(self.inbound_proposable.as_ref())
            .unwrap_or(&self.base_proposable))
    }

    fn active_rebalance_work(&self) -> Result<&RebalanceIndex, BatchError> {
        Ok(self
            .candidate_rebalance_work
            .as_ref()
            .or(self.inbound_rebalance_work.as_ref())
            .unwrap_or(&self.base_rebalance_work))
    }

    pub fn active_public_pinned_accounts(&self) -> &BTreeSet<AccountId> {
        self.candidate_public_pinned
            .as_ref()
            .or(self.inbound_public_pinned.as_ref())
            .unwrap_or(&self.base_public_pinned)
    }

    fn active_lock_deadlines(&self) -> Result<&LockDeadlines, BatchError> {
        Ok(self
            .candidate_lock_deadlines
            .as_ref()
            .or(self.inbound_lock_deadlines.as_ref())
            .unwrap_or(&self.base_lock_deadlines))
    }

    /// First and only inward visit for one Entity input.
    pub fn entity_inbound(
        &mut self,
        request: EntityInboundRequest,
    ) -> Result<EntityRoundResult, BatchError> {
        self.entity_inbound_inner(request, BTreeSet::new(), false, true)
    }

    /// Resident Entity-frame ingress. Intermediate Account commitments are
    /// intentionally not requested; the final proposal phase seals the union
    /// of all dirty Account shards once. A `withheld` row runs on no Account: it
    /// comes back as dropped, and the Entity decides whether that stands.
    pub fn entity_inbound_unsealed(
        &mut self,
        request: EntityInboundRequest,
        withheld: BTreeSet<u64>,
        continue_inbound: bool,
    ) -> Result<EntityRoundResult, BatchError> {
        self.entity_inbound_inner(request, withheld, continue_inbound, false)
    }

    fn entity_inbound_inner(
        &mut self,
        request: EntityInboundRequest,
        withheld: BTreeSet<u64>,
        continue_inbound: bool,
        need_accounts_root: bool,
    ) -> Result<EntityRoundResult, BatchError> {
        let post_accounts = request.post_accounts;
        let owning_entity_is_hub = request.owning_entity_is_hub;
        let uses_candidate = if continue_inbound {
            if self.inbound_proposable.is_none()
                || self.inbound_rebalance_work.is_none()
                || self.inbound_lock_deadlines.is_none()
                || self.round_owner != Some(request.owner_entity_id)
            {
                return Err(BatchError::EntityRoundMissing);
            }
            false
        } else {
            let uses_candidate = self
                .forest
                .expected_uses_candidate(request.expected_accounts_root)?;
            if uses_candidate
                && (self.candidate_proposable.is_none() || self.candidate_rebalance_work.is_none())
            {
                return Err(BatchError::EntityRoundMissing);
            }
            uses_candidate
        };
        if !continue_inbound {
            // The prior frame completed successfully if its identity survived
            // until another parent-selected inbound began.
            self.round_identity_added = None;
        }
        validate_operation_indices(&request.rows)?;
        for row in &request.rows {
            let refusal = row.genesis_policy.as_ref().and_then(|policy| {
                inbound_genesis_refusal(row.account_id, request.owner_entity_id, &row.input, policy)
            });
            if let Some(detail) = refusal {
                return Err(BatchError::InboundGenesisRefused {
                    operation_index: row.operation_index,
                    detail,
                });
            }
        }
        let applied_count = request.rows.len();
        let mut grouped = BTreeMap::<AccountId, Vec<AccountInputRow>>::new();
        for row in request.rows {
            grouped.entry(row.account_id).or_default().push(row);
        }
        let entries = grouped
            .into_iter()
            .map(|(account_id, rows)| (account_id, InboundWork { rows }))
            .collect();
        let owner = request.owner_entity_id;
        let (identity, identity_is_new) = self.identity_candidate(owner, true)?;
        let worker_identity = Arc::clone(&identity);
        let market = Arc::clone(&self.swap_market);
        let credit = Arc::clone(&self.credit);
        let signer_id = Arc::clone(&self.signer_id);
        let clock = request.clock;
        let apply = move |account_id, current: Option<&AccountConsensus>, work: InboundWork| {
            let created = current.is_none();
            let mut account = match current {
                Some(account) => {
                    if work.rows.iter().any(|row| row.genesis_policy.is_some()) {
                        return Err(BatchError::InboundGenesis {
                            account_id,
                            detail: "POLICY_FOR_EXISTING".to_string(),
                        });
                    }
                    CloneOnMutation::Borrowed(account)
                }
                None => {
                    let first = work.rows.first().ok_or(BatchError::InboundGenesis {
                        account_id,
                        detail: "INPUT_REQUIRED".to_string(),
                    })?;
                    let policy =
                        first
                            .genesis_policy
                            .as_ref()
                            .ok_or(BatchError::InboundGenesis {
                                account_id,
                                detail: "POLICY_REQUIRED".to_string(),
                            })?;
                    if work
                        .rows
                        .iter()
                        .skip(1)
                        .any(|row| row.genesis_policy.is_some())
                    {
                        return Err(BatchError::InboundGenesis {
                            account_id,
                            detail: "POLICY_NOT_FIRST_ONLY".to_string(),
                        });
                    }
                    CloneOnMutation::Owned(inbound_genesis_account(
                        account_id,
                        owner,
                        &first.input,
                        policy,
                    )?)
                }
            };
            assert_account_owner(account_id, account.as_ref(), owner)?;
            let mut applied = Vec::with_capacity(work.rows.len());
            let mut created_checkpoint = None;
            let mut changed = created;
            for (row_index, row) in work.rows.into_iter().enumerate() {
                let authority = row.certified_board_authority.certified()?;
                let local_authority = row.local_certified_board_authority.certified()?;
                let pure_ack = matches!(&row.input.kind, crate::AccountInputKind::Ack(_));
                let security = xln_rscore_engine::IncomingFrameSecurityContext {
                    clock,
                    owning_entity_is_hub,
                    peer_certified_board_authority: authority,
                    local_certified_board_authority: local_authority,
                };
                let unchanged = if withheld.contains(&row.operation_index) {
                    Some(frozen_input_verdict(account.as_ref(), &row.input))
                } else {
                    apply_one_without_mutation(
                        account_id,
                        account.as_ref(),
                        &worker_identity,
                        &row.input,
                        security,
                    )
                };
                let (verdict, row_changed) = match unchanged {
                    Some(verdict) => (verdict, false),
                    None => {
                        let candidate = account.make_mut();
                        candidate.set_creditor_context(credit.get(&account_id).cloned());
                        let result = crate::consensus::apply_one_after_precheck(
                            candidate,
                            &worker_identity,
                            row.input,
                            security,
                            &market,
                        );
                        candidate.set_creditor_context(None);
                        result
                    }
                };
                if created && row_index == 0 && verdict_commits_genesis(&verdict) {
                    let genesis_leaf = leaf_root(account_id, account.as_ref())?;
                    created_checkpoint = Some(
                        account_rows(account_id, account.as_ref(), None, genesis_leaf, &signer_id)
                            .map_err(|error| state_error(account_id, &error))?,
                    );
                }
                changed |= row_changed;
                applied.push(AccountInputResult {
                    operation_index: row.operation_index,
                    account_id,
                    rebalance_work_after_input: rebalance_work(account.as_ref())?.is_some(),
                    response: response_directive(account.as_ref(), pure_ack, &verdict),
                    verdict,
                });
            }
            let leaf = if need_accounts_root || post_accounts || created {
                leaf_root(account_id, account.as_ref())?
            } else {
                // The resident Entity path consumes only the touched Account
                // id before outbound. Its final leaf is sealed once after all
                // Entity-derived proposals have run.
                [0; 32]
            };
            let result = InboundOutcome {
                applied,
                leaf,
                created_checkpoint,
                changed,
                proposable: proposable(account.as_ref())?,
                rebalance_work: rebalance_work(account.as_ref())?,
                public_pinned: account_public_pinned(account.as_ref()),
                lock_deadlines: lock_deadlines(account.as_ref())?,
                stale_settlement_hanko: account.as_ref().stale_settlement_hanko(),
            };
            if changed && !need_accounts_root && !created {
                Ok(ResidentAccountAction::PutUnsealed {
                    value: account
                        .into_owned()
                        .ok_or_else(|| BatchError::AccountsTree {
                            account_id,
                            detail: "ACCOUNT_CHANGED_WITHOUT_CANDIDATE".to_string(),
                        })?,
                    result,
                })
            } else if changed {
                Ok(ResidentAccountAction::Put {
                    value: account
                        .into_owned()
                        .ok_or_else(|| BatchError::AccountsTree {
                            account_id,
                            detail: "ACCOUNT_CHANGED_WITHOUT_CANDIDATE".to_string(),
                        })?,
                    value_digest: leaf,
                    result,
                })
            } else {
                Ok(ResidentAccountAction::Keep(result))
            }
        };
        let (batch_revision, batch_accounts_root, batch_rows) = if need_accounts_root {
            let batch =
                self.forest
                    .apply_inbound(request.expected_accounts_root, entries, apply)?;
            (batch.revision, Some(batch.accounts_root), batch.rows)
        } else if continue_inbound {
            let batch = self
                .forest
                .apply_inbound_continue_unsealed(entries, apply)?;
            (batch.revision, None, batch.rows)
        } else {
            let batch = self.forest.apply_inbound_unsealed(
                request.expected_accounts_root,
                entries,
                apply,
            )?;
            (batch.revision, None, batch.rows)
        };
        self.round_abort_armed = true;
        // The parent named the candidate (or the base) and the workers already
        // reconciled to it, so promotion is a move: one clone seeds the new
        // inbound worklist instead of the previous clone-clone-move dance.
        let mut inbound_proposable = if continue_inbound {
            self.inbound_proposable
                .take()
                .ok_or(BatchError::EntityRoundMissing)?
        } else if uses_candidate {
            let promoted = self
                .candidate_proposable
                .take()
                .ok_or(BatchError::EntityRoundMissing)?;
            self.base_proposable = promoted.clone();
            self.signer_owners.append(&mut self.inbound_owner_adds);
            self.signer_owners.append(&mut self.candidate_owner_adds);
            promoted
        } else {
            self.inbound_owner_adds.clear();
            self.candidate_owner_adds.clear();
            self.base_proposable.clone()
        };
        let mut inbound_rebalance_work = if continue_inbound {
            self.inbound_rebalance_work
                .take()
                .ok_or(BatchError::EntityRoundMissing)?
        } else if uses_candidate {
            let promoted = self
                .candidate_rebalance_work
                .take()
                .ok_or(BatchError::EntityRoundMissing)?;
            self.base_rebalance_work = promoted.clone();
            promoted
        } else {
            self.base_rebalance_work.clone()
        };
        let mut inbound_lock_deadlines = if continue_inbound {
            self.inbound_lock_deadlines
                .take()
                .ok_or(BatchError::EntityRoundMissing)?
        } else if uses_candidate {
            let promoted = self
                .candidate_lock_deadlines
                .take()
                .ok_or(BatchError::EntityRoundMissing)?;
            self.base_lock_deadlines = promoted.clone();
            promoted
        } else {
            self.base_lock_deadlines.clone()
        };
        let mut inbound_public_pinned = if continue_inbound {
            self.inbound_public_pinned
                .take()
                .ok_or(BatchError::EntityRoundMissing)?
        } else if uses_candidate {
            let promoted = self
                .candidate_public_pinned
                .take()
                .ok_or(BatchError::EntityRoundMissing)?;
            self.base_public_pinned = promoted.clone();
            promoted
        } else {
            self.base_public_pinned.clone()
        };
        let mut result = EntityRoundResult {
            revision: batch_revision,
            // Unsealed callers must never consume this pre-round root as a
            // post-ingress commitment. It exists only because the public
            // round result remains shared with the sealed direct API.
            accounts_root: batch_accounts_root.unwrap_or(request.expected_accounts_root),
            ..EntityRoundResult::default()
        };
        let mut created_any = false;
        let mut changed_account_ids = BTreeSet::new();
        let mut applied_by_position = std::iter::repeat_with(|| None)
            .take(applied_count)
            .collect::<Vec<Option<AccountInputResult>>>();
        for (account_id, _leaf, outcome) in batch_rows {
            if outcome.changed {
                changed_account_ids.insert(account_id);
            }
            set_proposable(&mut inbound_proposable, account_id, outcome.proposable);
            set_rebalance_work(
                &mut inbound_rebalance_work,
                account_id,
                outcome.rebalance_work,
            );
            set_work_membership(
                &mut inbound_public_pinned,
                account_id,
                outcome.public_pinned,
            );
            set_lock_deadlines(
                &mut inbound_lock_deadlines,
                account_id,
                outcome.lock_deadlines,
            );
            for applied in outcome.applied {
                let index = usize::try_from(applied.operation_index).map_err(|_| {
                    BatchError::OperationIndex {
                        actual: applied.operation_index,
                        after: None,
                    }
                })?;
                let slot =
                    applied_by_position
                        .get_mut(index)
                        .ok_or(BatchError::OperationIndex {
                            actual: applied.operation_index,
                            after: None,
                        })?;
                if slot.replace(applied).is_some() {
                    return Err(BatchError::OperationIndex {
                        actual: index as u64,
                        after: None,
                    });
                }
            }
            result.touched.push((account_id, outcome.leaf));
            if let Some(workspace_hash) = outcome.stale_settlement_hanko {
                result
                    .stale_settlement_hankos
                    .push((account_id, workspace_hash));
            }
            if let Some(created) = outcome.created_checkpoint {
                created_any = true;
                self.inbound_owner_adds.insert(account_id, owner);
                result.created_accounts.push(created);
            }
        }
        if post_accounts {
            result.post_accounts = self
                .materialize(changed_account_ids, true)?
                .into_iter()
                .map(|(account_id, row)| {
                    row.checkpoint.ok_or(BatchError::AccountsTree {
                        account_id,
                        detail: "INBOUND_POST_ACCOUNT_MISSING".to_string(),
                    })
                })
                .collect::<Result<Vec<_>, _>>()?;
        }
        result.applied = applied_by_position
            .into_iter()
            .collect::<Option<Vec<_>>>()
            .ok_or(BatchError::OperationIndex {
                actual: u64::try_from(applied_count).unwrap_or(u64::MAX),
                after: None,
            })?;
        // An exact empty checkpoint still belongs to one Entity authority.
        // Its empty inbound half has no Account row from which to retain the
        // derived signer, but the matching checkpoint-only outbound half must
        // be able to commit the empty forest. Non-empty forests still require
        // a real created Account before admitting a new owner binding.
        if identity_is_new && (created_any || self.forest.len() == 0) {
            self.identities.insert(owner, identity);
            self.round_identity_added = Some(owner);
        }
        self.inbound_proposable = Some(inbound_proposable);
        self.candidate_proposable = None;
        self.inbound_rebalance_work = Some(inbound_rebalance_work);
        self.candidate_rebalance_work = None;
        self.inbound_lock_deadlines = Some(inbound_lock_deadlines);
        self.candidate_lock_deadlines = None;
        self.inbound_public_pinned = Some(inbound_public_pinned);
        self.candidate_public_pinned = None;
        self.round_owner = Some(owner);
        Ok(result)
    }

    /// Ordinary outward visit. The resident Entity path uses the explicit
    /// prepare/finish pair below so only actual failed hashlocks trigger one
    /// batched continuation; direct process callers finish with none.
    pub fn entity_outbound(
        &mut self,
        request: EntityOutboundRequest,
    ) -> Result<EntityRoundResult, BatchError> {
        let prepared = self.prepare_entity_outbound(request)?;
        self.finish_entity_outbound(prepared, Vec::new())
    }

    pub fn prepare_entity_outbound(
        &mut self,
        request: EntityOutboundRequest,
    ) -> Result<PreparedEntityOutbound, BatchError> {
        let outcome = self.prepare_entity_outbound_attempt(request);
        if outcome.is_err() {
            self.reset_outbound_candidate()?;
        }
        outcome
    }

    fn prepare_entity_outbound_attempt(
        &mut self,
        mut request: EntityOutboundRequest,
    ) -> Result<PreparedEntityOutbound, BatchError> {
        let owner = request.owner_entity_id;
        let local_board_authority = request
            .local_certified_board_authority
            .certified()?
            .copied();
        let expected_owner = self.round_owner.ok_or(BatchError::EntityRoundMissing)?;
        if owner != expected_owner {
            return Err(BatchError::EntityRoundOwner {
                actual: root_hex(owner),
                expected: root_hex(expected_owner),
            });
        }
        let (identity, identity_is_new) =
            self.identity_candidate(owner, !request.creates.is_empty())?;
        let original_admissions = admission_results(&request.proposal_work);
        let (fast_entries, named, proposal_order) = outbound_work(&mut request)?;

        let mut round_leafs = BTreeMap::new();
        let mut fast = self.run_outbound(
            false,
            fast_entries,
            owner,
            Arc::clone(&identity),
            request.timestamp,
            request.j_height,
            local_board_authority,
            &mut round_leafs,
        )?;
        let proposals = proposals_from(&mut fast.rows, &proposal_order);
        Ok(PreparedEntityOutbound {
            owner,
            identity,
            identity_is_new,
            timestamp: request.timestamp,
            j_height: request.j_height,
            local_board_authority,
            checkpoint_due: request.checkpoint_due,
            post_accounts: request.post_accounts,
            admissions: original_admissions,
            proposals,
            named,
            round_leafs,
        })
    }

    pub fn finish_entity_outbound(
        &mut self,
        prepared: PreparedEntityOutbound,
        followups: Vec<FailedHtlcFollowup>,
    ) -> Result<EntityRoundResult, BatchError> {
        let outcome = self.finish_entity_outbound_attempt(prepared, followups);
        if outcome.is_err() {
            self.reset_outbound_candidate()?;
        }
        outcome
    }

    fn finish_entity_outbound_attempt(
        &mut self,
        mut prepared: PreparedEntityOutbound,
        followups: Vec<FailedHtlcFollowup>,
    ) -> Result<EntityRoundResult, BatchError> {
        let mut grouped = BTreeMap::<AccountId, Vec<AccountTx>>::new();
        let mut follow_order = Vec::new();
        let mut seen = BTreeSet::new();
        for followup in followups {
            let hashlock = format!("0x{}", root_hex(followup.hashlock));
            let valid_tx = matches!(
                &followup.tx,
                AccountTx::HtlcResolve(resolve)
                    if resolve.lock_id == hashlock
                        && matches!(
                            &resolve.outcome,
                            xln_rscore_engine::HtlcResolveOutcome::Error { reason: Some(reason) }
                                if reason == &followup.reason
                        )
            );
            if !valid_tx {
                return Err(BatchError::HtlcFollowupTx {
                    account_id: followup.upstream_account_id,
                    hashlock,
                });
            }
            if !seen.insert((followup.failed_account_id, followup.hashlock)) {
                return Err(BatchError::HtlcFollowupUnmatched {
                    account_id: followup.failed_account_id,
                    hashlock,
                });
            }
            let failed = prepared
                .proposals
                .iter_mut()
                .find(|proposal| proposal.account_id == followup.failed_account_id)
                .and_then(|proposal| {
                    proposal
                        .failed_htlc_locks
                        .iter_mut()
                        .find(|failed| failed.hashlock == followup.hashlock)
                })
                .filter(|failed| failed.upstream_resolution.is_none())
                .ok_or_else(|| BatchError::HtlcFollowupUnmatched {
                    account_id: followup.failed_account_id,
                    hashlock: hashlock.clone(),
                })?;
            failed.upstream_resolution = Some(UpstreamHtlcResolutionRow {
                account_id: followup.upstream_account_id,
                lock_id: hashlock,
                reason: followup.reason,
            });
            prepared.admissions.push(AccountAdmissionResult {
                operation_index: prepared.admissions.len() as u64,
                account_id: followup.upstream_account_id,
                verdict: AccountAdmissionVerdict::Admitted { count: 1 },
            });
            if !grouped.contains_key(&followup.upstream_account_id) {
                follow_order.push(followup.upstream_account_id);
            }
            grouped
                .entry(followup.upstream_account_id)
                .or_default()
                .push(followup.tx);
            prepared.named.insert(followup.upstream_account_id);
        }
        if !grouped.is_empty() {
            let entries = follow_order
                .iter()
                .map(|account_id| {
                    let txs = grouped
                        .remove(account_id)
                        .expect("follow-up account is ordered");
                    (
                        *account_id,
                        OutboundWork {
                            create: None,
                            envelope_updates: Vec::new(),
                            admissions: txs.clone(),
                            proposal_selection: Some(BatchAccountSelection::Selected(txs)),
                            obligation: crate::AccountResponseObligation::default(),
                            seal: true,
                        },
                    )
                })
                .collect();
            let mut batch = self.run_outbound(
                true,
                entries,
                prepared.owner,
                Arc::clone(&prepared.identity),
                prepared.timestamp,
                prepared.j_height,
                prepared.local_board_authority,
                &mut prepared.round_leafs,
            )?;
            let continued = proposals_from(&mut batch.rows, &follow_order);
            if let Some((proposal, failed)) = continued.iter().find_map(|proposal| {
                proposal
                    .failed_htlc_locks
                    .first()
                    .map(|failed| (proposal, failed))
            }) {
                return Err(BatchError::HtlcFollowupCascade {
                    account_id: proposal.account_id,
                    hashlock: root_hex(failed.hashlock),
                });
            }
            prepared.proposals.extend(continued);
        }
        // Every named Account was applied by an outbound phase this round, so
        // its exact post-round leaf is already in the worker replies. Reading
        // the values again would repeat the same visit and the same hash;
        // only `post_accounts` still needs full checkpoint-row encoding.
        let materialized = if prepared.post_accounts {
            self.materialize(prepared.named, true)?
        } else {
            prepared
                .named
                .iter()
                .map(|account_id| {
                    prepared
                        .round_leafs
                        .get(account_id)
                        .copied()
                        .map(|leaf| {
                            (
                                *account_id,
                                MaterializedAccount {
                                    leaf,
                                    checkpoint: None,
                                },
                            )
                        })
                        .ok_or(BatchError::CandidateAccountNotFound(*account_id))
                })
                .collect::<Result<Vec<_>, _>>()?
        };
        let checkpoint = if prepared.checkpoint_due {
            Some(self.export_checkpoint()?)
        } else {
            None
        };
        let mut result = EntityRoundResult {
            revision: checkpoint
                .as_ref()
                .map_or_else(|| self.forest.revision(), AccountsCheckpoint::revision),
            accounts_root: checkpoint.as_ref().map_or_else(
                || self.forest.accounts_root(),
                AccountsCheckpoint::accounts_root,
            ),
            admissions: prepared.admissions,
            proposals: prepared.proposals,
            checkpoint,
            ..EntityRoundResult::default()
        };
        for (account_id, row) in materialized {
            result.touched.push((account_id, row.leaf));
            if let Some(checkpoint) = row.checkpoint {
                result.post_accounts.push(checkpoint);
            }
        }
        if prepared.identity_is_new {
            self.identities.insert(prepared.owner, prepared.identity);
        }
        Ok(result)
    }

    fn reset_outbound_candidate(&mut self) -> Result<(), BatchError> {
        self.forest
            .apply_outbound::<(), (), _>(Vec::new(), |account_id, _, ()| {
                Err(BatchError::AccountNotFound {
                    input_index: 0,
                    account_id,
                })
            })?;
        self.candidate_proposable = None;
        self.candidate_rebalance_work = None;
        self.candidate_lock_deadlines = None;
        self.candidate_public_pinned = None;
        self.candidate_owner_adds.clear();
        Ok(())
    }

    // One internal dispatch point for every outbound wave phase; the extra
    // round-leaf sink argument is cheaper than a context struct rebuilt per
    // phase.
    #[allow(clippy::too_many_arguments)]
    fn run_outbound(
        &mut self,
        continue_candidate: bool,
        entries: Vec<(AccountId, OutboundWork)>,
        owner: [u8; 32],
        identity: Arc<SigningIdentity>,
        timestamp: u64,
        j_height: u64,
        local_board_authority: Option<xln_rscore_engine::CertifiedBoardAuthority>,
        round_leafs: &mut BTreeMap<AccountId, [u8; 32]>,
    ) -> Result<crate::parallel::ResidentAccountBatch<OutboundOutcome>, BatchError> {
        let context = OutboundApplyContext {
            owner,
            identity,
            timestamp,
            j_height,
            local_board_authority,
            credit: Arc::clone(&self.credit),
            swap_market: Arc::clone(&self.swap_market),
        };
        let apply =
            move |account_id: AccountId, current: Option<&AccountConsensus>, work: OutboundWork| {
                apply_outbound_work(account_id, current, work, &context)
            };
        // Continuation owns the candidate set: on any error this round the
        // caller resets to the inbound snapshot anyway, so moving instead of
        // cloning cannot leave a live set behind. The inbound set itself must
        // survive every retry and is therefore the only clone left.
        let mut next_proposable = if continue_candidate {
            self.candidate_proposable
                .take()
                .or_else(|| self.inbound_proposable.clone())
                .ok_or(BatchError::EntityRoundMissing)?
        } else {
            self.inbound_proposable
                .clone()
                .ok_or(BatchError::EntityRoundMissing)?
        };
        let mut next_rebalance_work = if continue_candidate {
            self.candidate_rebalance_work
                .take()
                .or_else(|| self.inbound_rebalance_work.clone())
                .ok_or(BatchError::EntityRoundMissing)?
        } else {
            self.inbound_rebalance_work
                .clone()
                .ok_or(BatchError::EntityRoundMissing)?
        };
        let mut next_lock_deadlines = if continue_candidate {
            self.candidate_lock_deadlines
                .take()
                .or_else(|| self.inbound_lock_deadlines.clone())
                .ok_or(BatchError::EntityRoundMissing)?
        } else {
            self.inbound_lock_deadlines
                .clone()
                .ok_or(BatchError::EntityRoundMissing)?
        };
        let mut next_public_pinned = if continue_candidate {
            self.candidate_public_pinned
                .take()
                .or_else(|| self.inbound_public_pinned.clone())
                .ok_or(BatchError::EntityRoundMissing)?
        } else {
            self.inbound_public_pinned
                .clone()
                .ok_or(BatchError::EntityRoundMissing)?
        };
        let created_ids = entries
            .iter()
            .filter(|(_, work)| work.create.is_some())
            .map(|(account_id, _)| *account_id)
            .collect::<Vec<_>>();
        let batch = if continue_candidate {
            self.forest.apply_outbound_continue(
                OutboundContinuationKind::FailedHtlcFollowup,
                entries,
                apply,
            )?
        } else {
            // A reset discards the previous candidate together with any
            // Accounts only that candidate created.
            self.candidate_owner_adds.clear();
            self.forest.apply_outbound(entries, apply)?
        };
        for account_id in created_ids {
            self.candidate_owner_adds.insert(account_id, owner);
        }
        for (account_id, leaf, outcome) in &batch.rows {
            set_proposable(&mut next_proposable, *account_id, outcome.proposable);
            set_rebalance_work(
                &mut next_rebalance_work,
                *account_id,
                outcome.rebalance_work,
            );
            set_work_membership(&mut next_public_pinned, *account_id, outcome.public_pinned);
            set_lock_deadlines(
                &mut next_lock_deadlines,
                *account_id,
                outcome.lock_deadlines.clone(),
            );
            // The worker already sealed this exact leaf while applying the
            // phase; a later within-round phase overwrites it, so the final
            // map entry is always the round's closing commitment.
            round_leafs.insert(*account_id, *leaf);
        }
        self.candidate_proposable = Some(next_proposable);
        self.candidate_rebalance_work = Some(next_rebalance_work);
        self.candidate_lock_deadlines = Some(next_lock_deadlines);
        self.candidate_public_pinned = Some(next_public_pinned);
        Ok(batch)
    }

    fn materialize(
        &mut self,
        account_ids: BTreeSet<AccountId>,
        include_checkpoint: bool,
    ) -> Result<Vec<(AccountId, MaterializedAccount)>, BatchError> {
        let signer_id = Arc::clone(&self.signer_id);
        self.forest.read_outbound(
            account_ids
                .into_iter()
                .map(|account_id| (account_id, ()))
                .collect(),
            move |account_id, account, base, ()| {
                let leaf = leaf_root(account_id, account)?;
                let checkpoint = include_checkpoint
                    .then(|| {
                        account_rows(account_id, account, base, leaf, &signer_id)
                            .map_err(|error| state_error(account_id, &error))
                    })
                    .transpose()?;
                Ok(MaterializedAccount { leaf, checkpoint })
            },
        )
    }

    fn identity_candidate(
        &self,
        owner: [u8; 32],
        creating: bool,
    ) -> Result<(Arc<SigningIdentity>, bool), BatchError> {
        if let Some(identity) = self.identities.get(&owner) {
            return Ok((Arc::clone(identity), false));
        }
        if !creating {
            return Err(BatchError::SignerRequired);
        }
        let identity = Arc::new(build_signing_identity(
            owner,
            self.private_key,
            &self.signer_id,
        )?);
        Ok((identity, true))
    }

    /// Checkpoint signer metadata from the incremental RAM owner projection.
    /// The digest formula and row order are unchanged: rows are every Account
    /// at the active head sorted by id, exactly what a full resident scan
    /// produced. Debug builds still run that scan as an oracle.
    fn checkpoint_signer_digest(&mut self) -> Result<[u8; 32], BatchError> {
        let pending = self
            .inbound_owner_adds
            .iter()
            .chain(self.candidate_owner_adds.iter())
            .map(|(account_id, owner)| (*account_id, *owner))
            .collect::<BTreeMap<_, _>>();
        let total = self.signer_owners.len() + pending.len();
        if total != self.forest.len() {
            return Err(BatchError::CheckpointIncomplete {
                actual: total,
                expected: self.forest.len(),
            });
        }
        let mut rows = Vec::with_capacity(total);
        {
            let mut base = self.signer_owners.iter().peekable();
            let mut adds = pending.iter().peekable();
            loop {
                let take_base = match (base.peek(), adds.peek()) {
                    (Some((left, _)), Some((right, _))) => left < right,
                    (Some(_), None) => true,
                    (None, Some(_)) => false,
                    (None, None) => break,
                };
                let (account_id, owner) = if take_base {
                    base.next().expect("peeked base row")
                } else {
                    adds.next().expect("peeked pending row")
                };
                rows.push((*account_id, *owner));
            }
        }
        let signer_id = Arc::clone(&self.signer_id);
        let digest = crate::checkpoint::signer_digest(
            rows.iter()
                .map(|(account_id, owner)| (*account_id, *owner, signer_id.as_ref())),
        );
        #[cfg(debug_assertions)]
        {
            let scanned = self
                .forest
                .read_all(|_, account| Ok(*account.replica().owner().as_bytes()))?;
            let oracle = crate::checkpoint::signer_digest(
                scanned
                    .iter()
                    .map(|(account_id, owner)| (*account_id, *owner, signer_id.as_ref())),
            );
            assert_eq!(digest, oracle, "RSCORE_SIGNER_DIGEST_PROJECTION_DIVERGED");
        }
        Ok(digest)
    }
}

struct OutboundApplyContext {
    credit: Arc<CreditContexts>,
    owner: [u8; 32],
    identity: Arc<SigningIdentity>,
    timestamp: u64,
    j_height: u64,
    local_board_authority: Option<xln_rscore_engine::CertifiedBoardAuthority>,
    swap_market: Arc<SwapMarketPolicy>,
}

fn apply_outbound_work(
    account_id: AccountId,
    current: Option<&AccountConsensus>,
    work: OutboundWork,
    context: &OutboundApplyContext,
) -> Result<ResidentAccountAction<AccountConsensus, OutboundOutcome>, BatchError> {
    let mut changed = false;
    let mut account = match (current, work.create) {
        (Some(_), Some(_)) => return Err(BatchError::WaveCreateExisting(account_id)),
        (Some(account), None) => account.clone(),
        (None, Some(seed)) => {
            changed = true;
            validate_genesis_seed(context.owner, &seed)?
        }
        (None, None) => {
            return Err(BatchError::AccountNotFound {
                input_index: 0,
                account_id,
            });
        }
    };
    assert_account_owner(account_id, &account, context.owner)?;
    account.set_local_board_authority(context.local_board_authority);
    if account.stale_settlement_hanko().is_some() {
        account.drop_stale_settlement_hankos();
        changed = true;
    }
    if !work.admissions.is_empty() {
        account
            .admit_txs(work.admissions, "rscoreConsensus:admit")
            .map_err(|error| match error {
                xln_rscore_engine::StateError::MempoolAdmissionRejected { index, maximum } => {
                    BatchError::AccountMempoolAdmissionRejected {
                        account_id,
                        tx_index: index,
                        maximum,
                    }
                }
                error => state_error(account_id, &error),
            })?;
        changed = true;
    }
    for update in work.envelope_updates {
        match update {
            crate::AccountEnvelopeUpdate::PinPublicAccount => {
                account
                    .pin_public_account()
                    .map_err(|error| state_error(account_id, &error))?;
                changed = true;
            }
            crate::AccountEnvelopeUpdate::ClearRebalanceActiveQuote => {
                account
                    .clear_rebalance_active_quote()
                    .map_err(|error| state_error(account_id, &error))?;
                changed = true;
            }
            crate::AccountEnvelopeUpdate::SetRejectedFrameEvidence {
                reason,
                frame_hash,
                frame_hanko,
            } => {
                account
                    .set_entity_rejected_frame_evidence(reason, frame_hash, frame_hanko)
                    .map_err(|error| state_error(account_id, &error))?;
                changed = true;
            }
            crate::AccountEnvelopeUpdate::SetRebalancePolicy { token_id, policy } => {
                let token_id =
                    TokenId::new(token_id).map_err(|error| BatchError::AccountsTree {
                        account_id,
                        detail: error.to_string(),
                    })?;
                account
                    .set_rebalance_shadow_policy(token_id, policy)
                    .map_err(|error| state_error(account_id, &error))?;
                changed = true;
            }
            crate::AccountEnvelopeUpdate::SetRebalanceSubmittedAt {
                token_id,
                submitted_at,
            } => {
                let token_id =
                    TokenId::new(token_id).map_err(|error| BatchError::AccountsTree {
                        account_id,
                        detail: error.to_string(),
                    })?;
                account
                    .set_rebalance_submitted_at(token_id, submitted_at)
                    .map_err(|error| state_error(account_id, &error))?;
                changed = true;
            }
            crate::AccountEnvelopeUpdate::AdoptPostSettlementDispute => {
                account
                    .adopt_post_settlement_dispute()
                    .map_err(|error| state_error(account_id, &error))?;
                changed = true;
            }
            crate::AccountEnvelopeUpdate::ReplaceDisputeLifecycle {
                status,
                dispute_prepare,
                active_dispute,
            } => {
                account
                    .replace_entity_dispute_lifecycle(&status, dispute_prepare, active_dispute)
                    .map_err(|error| state_error(account_id, &error))?;
                changed = true;
            }
            crate::AccountEnvelopeUpdate::ApplyDisputeStarted(finality) => {
                account
                    .apply_entity_dispute_started(finality)
                    .map_err(|error| state_error(account_id, &error))?;
                changed = true;
            }
            crate::AccountEnvelopeUpdate::ApplyDisputeFinality(finality) => {
                account
                    .apply_entity_dispute_finality(finality)
                    .map_err(|error| state_error(account_id, &error))?;
                changed = true;
            }
            crate::AccountEnvelopeUpdate::ConfirmDisputeBookRemoval { order_id } => {
                account
                    .confirm_dispute_book_removal(&order_id)
                    .map_err(|error| state_error(account_id, &error))?;
                changed = true;
            }
        }
    }
    let selection = match work.proposal_selection {
        None | Some(BatchAccountSelection::Defer) => None,
        Some(BatchAccountSelection::WholeMempool) => Some(AccountProposalSelection::WholeMempool),
        Some(BatchAccountSelection::Selected(txs)) => Some(AccountProposalSelection::Selected(txs)),
        Some(BatchAccountSelection::WithoutHeldLegs(held_closes)) => {
            let free = account
                .mempool()
                .iter()
                .filter(|tx| !is_held_leg(tx, &held_closes))
                .cloned()
                .collect::<Vec<_>>();
            (!free.is_empty()).then_some(AccountProposalSelection::Selected(free))
        }
    };
    let proposal = if let (true, Some(selection)) = (proposable(&account)?, selection) {
        account.set_creditor_context(context.credit.get(&account_id).cloned());
        let outcome_result = propose_account_frame_with_selection(
            &mut account,
            &context.identity,
            context.timestamp,
            context.j_height,
            selection,
            &context.swap_market,
        );
        account.set_creditor_context(None);
        let outcome = outcome_result.map_err(|error| state_error(account_id, &error))?;
        changed = true;
        let mut row = proposal_row(account_id, outcome, &account)?;
        if work.obligation.ack && row.outbound_input.is_none() {
            row.outbound_input =
                Some(
                    outbound_ack_input(&account).ok_or_else(|| BatchError::AccountsTree {
                        account_id,
                        detail: "ACCOUNT_FORCE_ACK_STATE_MISSING".to_string(),
                    })?,
                );
        }
        if work.obligation.ack
            && !row.outbound_input.as_ref().is_some_and(|input| {
                matches!(
                    &input.kind,
                    crate::AccountInputKind::Ack(_)
                        | crate::AccountInputKind::AckFrame { ack: Some(_), .. }
                )
            })
        {
            return Err(BatchError::AccountsTree {
                account_id,
                detail: "ACCOUNT_FORCE_ACK_NOT_BUNDLED".to_string(),
            });
        }
        // A frame proposed in this very round supersedes any retained
        // recovery bytes, exactly as the TypeScript flush prefers its fresh
        // `proposal.accountInput` over the forced response.
        if work.obligation.resend_pending_proposal && row.outbound_input.is_none() {
            row.outbound_input = retained_recovery_input(&account);
        }
        Some(row)
    } else if work.obligation.ack {
        Some(ProposalRow {
            account_id,
            outbound_input: Some(outbound_ack_input(&account).ok_or_else(|| {
                BatchError::AccountsTree {
                    account_id,
                    detail: "ACCOUNT_FORCE_ACK_STATE_MISSING".to_string(),
                }
            })?),
            proposed: None,
            dropped: Vec::new(),
            failed_htlc_locks: Vec::new(),
            failed_direct_payments: Vec::new(),
        })
    } else if work.obligation.resend_pending_proposal {
        // `proposeAccountsNow` recovery: an Account that retains nothing owes
        // nothing. TS logs the skip and emits no work; a missing retained
        // proposal is never an error here either.
        retained_recovery_input(&account).map(|input| ProposalRow {
            account_id,
            outbound_input: Some(input),
            proposed: None,
            dropped: Vec::new(),
            failed_htlc_locks: Vec::new(),
            failed_direct_payments: Vec::new(),
        })
    } else {
        None
    };
    let result = OutboundOutcome {
        proposal,
        proposable: proposable(&account)?,
        rebalance_work: rebalance_work(&account)?,
        public_pinned: account_public_pinned(&account),
        lock_deadlines: lock_deadlines(&account)?,
    };
    if changed || work.seal {
        let leaf = leaf_root(account_id, &account)?;
        Ok(ResidentAccountAction::Put {
            value: account,
            value_digest: leaf,
            result,
        })
    } else {
        Ok(ResidentAccountAction::Keep(result))
    }
}

fn admission_results(
    admits: &[(
        AccountId,
        Vec<AccountTx>,
        BatchAccountSelection,
        crate::AccountResponseObligation,
    )],
) -> Vec<AccountAdmissionResult> {
    admits
        .iter()
        .filter(|(_, txs, _, _)| !txs.is_empty())
        .enumerate()
        .map(|(index, (account_id, txs, _, _))| AccountAdmissionResult {
            operation_index: index as u64,
            account_id: *account_id,
            verdict: AccountAdmissionVerdict::Admitted { count: txs.len() },
        })
        .collect()
}

fn proposable_from_entries(
    entries: &[(AccountId, AccountConsensus, [u8; 32])],
) -> Result<BTreeSet<AccountId>, BatchError> {
    let mut ready = BTreeSet::new();
    for (account_id, account, _) in entries {
        if proposable(account)? {
            ready.insert(*account_id);
        }
    }
    Ok(ready)
}

/// An inactive Account or an already queued/proposed resolve cannot act on a
/// timeout. Re-arming that deadline would create a signed no-op wake each tick.
fn lock_deadlines(account: &AccountConsensus) -> Result<Vec<(String, u64, u64)>, BatchError> {
    if !active(account)? {
        return Ok(Vec::new());
    }
    let queued_resolves = account
        .mempool()
        .iter()
        .chain(
            account
                .pending()
                .into_iter()
                .flat_map(|pending| pending.frame.txs.iter()),
        )
        .filter_map(|tx| match tx {
            AccountTx::HtlcResolve(resolve) => Some(resolve.lock_id.as_str()),
            _ => None,
        })
        .collect::<BTreeSet<_>>();
    let mut deadlines = account
        .replica()
        .state()
        .htlc_locks()
        .filter(|lock| !queued_resolves.contains(lock.lock_id()))
        .filter_map(|lock| {
            u64::try_from(lock.timelock())
                .ok()
                .filter(|value| *value > 0 && *value <= JS_MAX_SAFE_INTEGER)
                .map(|timelock| {
                    (
                        lock.lock_id().to_string(),
                        timelock,
                        lock.reveal_before_height(),
                    )
                })
        })
        .collect::<Vec<_>>();
    deadlines.sort_by(|left, right| left.1.cmp(&right.1).then_with(|| left.0.cmp(&right.0)));
    Ok(deadlines)
}

fn lock_deadlines_from_entries(
    entries: &[(AccountId, AccountConsensus, [u8; 32])],
) -> Result<LockDeadlines, BatchError> {
    let mut deadlines = LockDeadlines::new();
    for (account_id, account, _) in entries {
        set_lock_deadlines(&mut deadlines, *account_id, lock_deadlines(account)?);
    }
    Ok(deadlines)
}

fn set_lock_deadlines(
    deadlines: &mut LockDeadlines,
    account_id: AccountId,
    next: Vec<(String, u64, u64)>,
) {
    if next.is_empty() {
        deadlines.remove(&account_id);
    } else {
        deadlines.insert(account_id, next);
    }
}

/// Earliest deadline over every Account plus the locks due at or before
/// `now`, in (timelock, lockId) order across Accounts.
fn htlc_deadlines(
    deadlines: &LockDeadlines,
    now: u64,
    _j_clock: Option<(u64, u64, u64)>,
) -> HtlcDeadlineView {
    let mut earliest = None::<u64>;
    let mut due = Vec::new();
    for (account_id, locks) in deadlines {
        for (lock_id, timelock, _reveal_height) in locks {
            let trigger = *timelock;
            earliest = Some(earliest.map_or(trigger, |current| current.min(trigger)));
            if trigger <= now {
                due.push((*account_id, lock_id.clone(), trigger));
            }
        }
    }
    due.sort_by(|left, right| left.2.cmp(&right.2).then_with(|| left.1.cmp(&right.1)));
    (earliest, due)
}

fn account_public_pinned(account: &AccountConsensus) -> bool {
    account
        .replica()
        .envelope()
        .fields()
        .iter()
        .any(|(key, value)| key == "publicPinned" && value == &CanonicalValue::Bool(true))
}

fn public_pinned_from_entries(
    entries: &[(AccountId, AccountConsensus, [u8; 32])],
) -> BTreeSet<AccountId> {
    entries
        .iter()
        .filter(|(_, account, _)| account_public_pinned(account))
        .map(|(account_id, _, _)| *account_id)
        .collect()
}

fn rebalance_work_from_entries(
    entries: &[(AccountId, AccountConsensus, [u8; 32])],
) -> Result<RebalanceIndex, BatchError> {
    let mut index = RebalanceIndex::new();
    for (account_id, account, _) in entries {
        set_rebalance_work(&mut index, *account_id, rebalance_work(account)?);
    }
    Ok(index)
}

fn set_rebalance_work(
    index: &mut RebalanceIndex,
    account_id: AccountId,
    work: Option<RebalanceWork>,
) {
    match work {
        Some(work) => index.insert(account_id, work),
        None => index.remove(&account_id),
    };
}

fn set_proposable(accounts: &mut BTreeSet<AccountId>, account_id: AccountId, ready: bool) {
    if ready {
        accounts.insert(account_id);
    } else {
        accounts.remove(&account_id);
    }
}

fn set_work_membership(accounts: &mut BTreeSet<AccountId>, account_id: AccountId, ready: bool) {
    if ready {
        accounts.insert(account_id);
    } else {
        accounts.remove(&account_id);
    }
}

type OutboundWorkSet = (
    Vec<(AccountId, OutboundWork)>,
    BTreeSet<AccountId>,
    Vec<AccountId>,
);

fn outbound_work(request: &mut EntityOutboundRequest) -> Result<OutboundWorkSet, BatchError> {
    let mut grouped = BTreeMap::<AccountId, OutboundWork>::new();
    for seed in &request.creates {
        if grouped
            .insert(
                seed.account_id,
                OutboundWork {
                    create: Some(seed.clone()),
                    envelope_updates: Vec::new(),
                    admissions: Vec::new(),
                    proposal_selection: None,
                    obligation: crate::AccountResponseObligation::default(),
                    seal: true,
                },
            )
            .is_some()
        {
            return Err(BatchError::DuplicateAccount(seed.account_id));
        }
    }
    let mut selected = BTreeSet::new();
    let mut proposal_order = Vec::with_capacity(request.proposal_work.len());
    for (account_id, txs, selection, obligation) in std::mem::take(&mut request.proposal_work) {
        if !selected.insert(account_id) {
            return Err(BatchError::DuplicateAccount(account_id));
        }
        proposal_order.push(account_id);
        let work = grouped.entry(account_id).or_insert(OutboundWork {
            create: None,
            envelope_updates: Vec::new(),
            admissions: Vec::new(),
            proposal_selection: None,
            obligation,
            seal: true,
        });
        work.admissions.extend(txs);
        work.proposal_selection = Some(selection);
        work.obligation.merge(obligation);
    }
    for (account_id, updates) in std::mem::take(&mut request.envelope_updates) {
        grouped
            .entry(account_id)
            .or_insert(OutboundWork {
                create: None,
                envelope_updates: Vec::new(),
                admissions: Vec::new(),
                proposal_selection: None,
                obligation: crate::AccountResponseObligation::default(),
                seal: true,
            })
            .envelope_updates
            .extend(updates);
    }
    let named = grouped.keys().copied().collect::<BTreeSet<_>>();
    Ok((grouped.into_iter().collect(), named, proposal_order))
}

fn proposals_from(
    rows: &mut [(AccountId, [u8; 32], OutboundOutcome)],
    order: &[AccountId],
) -> Vec<ProposalRow> {
    let mut by_account = rows
        .iter_mut()
        .filter_map(|(account_id, _, outcome)| {
            outcome.proposal.take().map(|row| (*account_id, row))
        })
        .collect::<BTreeMap<_, _>>();
    order
        .iter()
        .filter_map(|account_id| by_account.remove(account_id))
        .collect()
}

fn validate_operation_indices(rows: &[AccountInputRow]) -> Result<(), BatchError> {
    for (expected, row) in rows.iter().enumerate() {
        let expected = u64::try_from(expected).map_err(|_| BatchError::OperationIndex {
            actual: row.operation_index,
            after: None,
        })?;
        if row.operation_index != expected {
            return Err(BatchError::OperationIndex {
                actual: row.operation_index,
                after: expected.checked_sub(1),
            });
        }
    }
    Ok(())
}

fn assert_account_owner(
    account_id: AccountId,
    account: &AccountConsensus,
    owner: [u8; 32],
) -> Result<(), BatchError> {
    if account.replica().owner().as_bytes() == &owner {
        return Ok(());
    }
    Err(BatchError::WaveAccountOwner {
        account_id,
        entity_id: root_hex(owner),
    })
}

fn root_hex(bytes: [u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(64);
    for byte in bytes {
        text.push(HEX[usize::from(byte >> 4)] as char);
        text.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    text
}

#[cfg(test)]
mod clone_on_mutation_tests {
    use super::{CloneOnMutation, cross_j_leg_txs};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use xln_rscore_engine::{AccountTx, CanonicalValue, TokenId};

    struct CloneProbe {
        value: u64,
        clones: Arc<AtomicUsize>,
    }

    impl Clone for CloneProbe {
        fn clone(&self) -> Self {
            self.clones.fetch_add(1, Ordering::Relaxed);
            Self {
                value: self.value,
                clones: Arc::clone(&self.clones),
            }
        }
    }

    #[test]
    fn borrowed_candidate_clones_only_when_mutation_is_requested() {
        let clones = Arc::new(AtomicUsize::new(0));
        let resident = CloneProbe {
            value: 7,
            clones: Arc::clone(&clones),
        };
        let candidate = CloneOnMutation::Borrowed(&resident);

        // Read-only classification and Keep consume only the borrowed head.
        assert_eq!(candidate.as_ref().value, 7);
        assert!(candidate.into_owned().is_none());
        assert_eq!(clones.load(Ordering::Relaxed), 0);

        let mut candidate = CloneOnMutation::Borrowed(&resident);
        candidate.make_mut().value = 8;
        assert_eq!(candidate.as_ref().value, 8);
        assert_eq!(clones.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn cross_j_opening_projection_excludes_ordinary_and_incomplete_txs() {
        let opening = AccountTx::CrossPullLock {
            data: CanonicalValue::Object(vec![
                (
                    "crossJurisdiction".into(),
                    CanonicalValue::Object(Vec::new()),
                ),
                (
                    "crossJurisdictionRoute".into(),
                    CanonicalValue::Object(Vec::new()),
                ),
            ]),
        };
        let incomplete = AccountTx::CrossPullLock {
            data: CanonicalValue::Object(vec![(
                "crossJurisdiction".into(),
                CanonicalValue::Object(Vec::new()),
            )]),
        };
        let ordinary = AccountTx::AddDelta {
            token_id: TokenId::new(1).expect("token"),
        };
        assert_eq!(
            cross_j_leg_txs(&[ordinary, incomplete, opening.clone()]),
            vec![opening]
        );
    }
}

#[cfg(test)]
mod lock_deadline_tests {
    use super::{LockDeadlines, htlc_deadlines, set_lock_deadlines};
    use crate::AccountId;

    /// Same fixture as core/__tests__/entity/scheduler/derived-deadlines.test.ts:
    /// (timelock, lockId) order across Accounts, ties broken by lockId text.
    fn deadline_fixture() -> LockDeadlines {
        let mut deadlines = LockDeadlines::new();
        set_lock_deadlines(
            &mut deadlines,
            AccountId::from_bytes([0xaa; 32]),
            vec![
                ("lock-z".to_string(), 100, 100),
                ("lock-b".to_string(), 200, 100),
            ],
        );
        set_lock_deadlines(
            &mut deadlines,
            AccountId::from_bytes([0xbb; 32]),
            vec![("lock-a".to_string(), 200, 100)],
        );
        set_lock_deadlines(
            &mut deadlines,
            AccountId::from_bytes([0xcc; 32]),
            Vec::new(),
        );
        deadlines
    }

    #[test]
    fn htlc_expiry_ignores_finalized_height_until_timelock() {
        let deadlines = LockDeadlines::from([(
            AccountId::from_bytes([0xaa; 32]),
            vec![("lock".into(), 86_400_000, 100)],
        )]);
        let (earliest, due) = htlc_deadlines(&deadlines, 1000, Some((1000, 101, 3000)));
        assert_eq!(earliest, Some(86_400_000));
        assert!(due.is_empty());
    }

    #[test]
    fn htlc_deadlines_order_by_timelock_then_lock_id_across_accounts() {
        let (earliest, due) = htlc_deadlines(&deadline_fixture(), u64::MAX, None);
        assert_eq!(earliest, Some(100));
        assert_eq!(
            due.iter()
                .map(|(_, lock_id, timelock)| (*timelock, lock_id.as_str()))
                .collect::<Vec<_>>(),
            vec![(100, "lock-z"), (200, "lock-a"), (200, "lock-b")]
        );
        assert!(!deadline_fixture().contains_key(&AccountId::from_bytes([0xcc; 32])));
    }

    #[test]
    fn htlc_deadline_minus_one_is_not_due_and_deadline_is() {
        let fixture = deadline_fixture();
        let due_ids = |now: u64| {
            htlc_deadlines(&fixture, now, None)
                .1
                .into_iter()
                .map(|(_, lock_id, _)| lock_id)
                .collect::<Vec<_>>()
        };
        assert!(due_ids(99).is_empty());
        assert_eq!(due_ids(100), vec!["lock-z"]);
        assert_eq!(due_ids(199), vec!["lock-z"]);
        assert_eq!(due_ids(200).len(), 3);
        assert_eq!(due_ids(201).len(), 3);
        assert_eq!(htlc_deadlines(&LockDeadlines::new(), 1, None).0, None);
    }

    #[test]
    fn identical_lock_id_and_deadline_are_preserved_for_distinct_accounts() {
        let mut deadlines = LockDeadlines::new();
        let left = AccountId::from_bytes([0xaa; 32]);
        let right = AccountId::from_bytes([0xbb; 32]);
        for account_id in [left, right] {
            set_lock_deadlines(
                &mut deadlines,
                account_id,
                vec![("shared-lock".to_string(), 200, 100)],
            );
        }

        let (_, due) = htlc_deadlines(&deadlines, 200, None);
        assert_eq!(
            due,
            vec![
                (left, "shared-lock".to_string(), 200),
                (right, "shared-lock".to_string(), 200),
            ]
        );
    }
}
