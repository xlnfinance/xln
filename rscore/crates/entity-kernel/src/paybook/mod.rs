use std::collections::{BTreeMap, BTreeSet};

use num_bigint::BigInt;
use sha3::{Digest as _, Keccak256};
use xln_rscore_batch::{AccountId, SecretDueAccount};
use xln_rscore_engine::{
    ACCOUNT_MEMPOOL_SIZE, AccountOutput, AccountTx, DeliveryMode, HtlcLockTx, HtlcResolveOutcome,
    HtlcResolveTx,
};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;
use xln_rscore_protocol::{PersistentRadixMutation, SlotWork, hex_util::decode_hex_array_ascii};

use crate::commitment::{canonical_paybook_entry, consensus_digest_bytes};
use crate::types::{
    EntityKernelOutput, EntityStateSlice, HtlcPreparedOutcome, PaybookEntry, PaybookState,
    TargetedAccountTx,
};
use crate::{DeterministicContext, EntityKernelError, OrderedAccountCommit};

pub(crate) const SECRET_ACK_TIMEOUT_MS: u64 = 120_000;

/// Canonical outbound capacity obligation of one unsettled Paybook entry.
///
/// Mirrors TS `paybookOutboundObligation` (core/books/pay/outbound-capacity.ts).
pub fn paybook_outbound_obligation(entry: &PaybookEntry) -> BigInt {
    if entry.originated {
        entry
            .sender_lock_amount
            .as_ref()
            .or(entry.amount.as_ref())
            .cloned()
            .unwrap_or_default()
    } else {
        let amount = entry.amount.clone().unwrap_or_default();
        let pending_fee = entry.pending_fee.clone().unwrap_or_default();
        let net = amount - pending_fee;
        if net > BigInt::from(0) {
            net
        } else {
            BigInt::from(0)
        }
    }
}

/// Tier 1 — Consensus & Replay Safe.
///
/// Remaining outbound capacity for `(account_id, token_id)` from committed
/// Entity state plus frame-local `PaybookChanges` overlay and same-frame
/// direct-payment debits in `view.staged` and `earlier_account_txs`.
///
/// Invariant: `view.staged` holds ONLY earlier local transactions of the
/// current Entity frame (`kernel.rs` calls `apply_local_entity_financial_txs`
/// one tx at a time and moves prior `local_account_txs` into `view.staged`),
/// never `account.mempool`, and never overlaps `earlier_account_txs`.
pub(crate) fn committed_available_outbound_capacity(
    state: &EntityStateSlice,
    paybook: Option<&PaybookChanges>,
    account_id: &str,
    token_id: xln_rscore_engine::TokenId,
    view: &crate::LocalAccountFinancialView,
    earlier_account_txs: &[(String, AccountTx)],
) -> BigInt {
    let base = view
        .owner_out_capacity
        .get(&token_id)
        .cloned()
        .unwrap_or_default();
    let target_token = token_id.get();
    let mut uncommitted = BigInt::from(0);
    let mut add_entry = |entry: &PaybookEntry| {
        let same_peer = entry
            .outbound_entity
            .as_deref()
            .is_some_and(|peer| peer.eq_ignore_ascii_case(account_id));
        if !same_peer
            || entry.token_id != Some(target_token)
            || entry.outbound_settled
            || entry.secret.is_some()
        {
            return;
        }
        let lower_hashlock = entry.hashlock.to_ascii_lowercase();
        let committed_lock = view
            .htlc_locks
            .get(&lower_hashlock)
            .or_else(|| view.htlc_locks.get(&entry.hashlock));
        if committed_lock.is_some_and(|lock| lock.sender() == view.owner_side)
            || view
                .stage1_settled_outbound_lock_ids
                .contains(&lower_hashlock)
        {
            return;
        }
        uncommitted += paybook_outbound_obligation(entry);
    };
    match paybook {
        Some(changes) => {
            for entry in changes.entries(state) {
                add_entry(entry);
            }
        }
        None => {
            for (_, entry) in state.paybook.entries.iter() {
                add_entry(entry);
            }
        }
    }
    let mut frame_debit = BigInt::from(0);
    for staged_tx in &view.staged {
        if let AccountTx::DirectPayment {
            token_id: staged_token,
            amount,
            ..
        } = staged_tx
            && *staged_token == token_id
        {
            frame_debit += amount;
        }
    }
    for (peer, earlier_tx) in earlier_account_txs {
        if peer.eq_ignore_ascii_case(account_id)
            && let AccountTx::DirectPayment {
                token_id: earlier_token,
                amount,
                ..
            } = earlier_tx
            && *earlier_token == token_id
        {
            frame_debit += amount;
        }
    }
    let remaining = base - uncommitted - frame_debit;
    if remaining > BigInt::from(0) {
        remaining
    } else {
        BigInt::from(0)
    }
}

/// Whether this Entity must not sign a timeout for the lock now.
///
/// Parity target: `paymentTimeoutHoldReason` (core/books/pay/lifecycle.ts). The
/// payer of a lock never signs one, neither the originator nor a hub that
/// forwards: its peer may still wait for a silent recipient and must then
/// refuse, so the frame would stay pending and block the Account. That peer
/// cancels by its own wake once it owes nothing downstream. A routed inbound
/// refund waits for complete downstream reveal coverage.
pub fn payment_timeout_held(
    route: &PaybookEntry,
    counterparty: &str,
    outbound_lock_live: bool,
) -> bool {
    // Registry expiry is timestamp-based, while certified J coverage has only
    // height. Never infer that the on-chain reveal window closed from height.
    route.outbound_entity.as_deref() == Some(counterparty)
        || (route.inbound_entity.as_deref() == Some(counterparty)
            && (route.secret.is_some() || outbound_lock_live))
}

/// Same derived wake as TS: a withheld ACK cannot spend the signed lock's reserve.
fn secret_ack_trigger_at(
    deadline: u64,
    started_at: u64,
    timelock: Option<u64>,
    reserve_ms: u64,
) -> u64 {
    timelock.map_or(deadline, |expires| {
        deadline
            .min(expires.saturating_sub(reserve_ms))
            .max(started_at)
    })
}

/// A known secret that must act, and when.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DueSecret {
    pub trigger_at: u64,
    pub hashlock: String,
    pub(crate) counterparty: String,
    pub(crate) action: SecretAction,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SecretAction {
    /// The lock is gone: the route ends.
    Terminate,
    /// The peer withholds its ACK.
    Dispute,
    /// The dispute counts this payment only if its secret is on chain in time.
    Reveal([u8; 32]),
}

/// An inbound payment whose secret we know and whose peer has not answered yet
/// (TS `isSecretAckPendingPayment`).
struct SecretAckWait<'a> {
    peer: &'a str,
    secret: &'a str,
    started_at: u64,
    deadline: u64,
}

impl<'a> SecretAckWait<'a> {
    fn of(entry: &'a PaybookEntry) -> Option<Self> {
        let wait = Self {
            peer: entry.inbound_entity.as_deref()?,
            secret: entry.secret.as_deref()?,
            started_at: entry.secret_ack_started_at?,
            deadline: entry.secret_ack_deadline_at?,
        };
        (entry.secret_ack_pending && !entry.inbound_settled && wait.deadline >= wait.started_at)
            .then_some(wait)
    }

    /// TS `secretDueAt`. An Account frozen for a dispute reveals at once: the start need not be
    /// observed or even sent, because the registry keeps the reveal for it. The secret leaves
    /// this set once its reveal is underway, so each one is paid for once and nothing polls.
    fn due(
        &self,
        state: &EntityStateSlice,
        entry: &PaybookEntry,
        account: &SecretDueAccount,
        reserve_ms: u64,
    ) -> Result<Option<(u64, SecretAction)>, EntityKernelError> {
        let timelock = account.timelocks.get(&entry.hashlock).copied();
        if account.owes_ack {
            let at = secret_ack_trigger_at(self.deadline, self.started_at, timelock, reserve_ms);
            let action = match timelock {
                Some(_) => SecretAction::Dispute,
                None => SecretAction::Terminate,
            };
            return Ok(Some((at, action)));
        }
        if entry.revealed_on_chain
            || timelock.is_none_or(|timelock| {
                timelock == 0 || state.timestamp / 1_000 > (timelock - 1) / 1_000
            })
        {
            return Ok(None);
        }
        let secret = decode_hex_array_ascii::<32>(&self.secret.to_ascii_lowercase())
            .ok_or_else(|| EntityKernelError::htlc("PAYBOOK_SECRET_INVALID"))?;
        let queued = state
            .j_batch_state
            .as_ref()
            .is_some_and(|j_state| j_state.is_secret_reveal_underway(&secret));
        Ok((!queued).then_some((self.started_at, SecretAction::Reveal(secret))))
    }
}

/// The inbound locks whose Accounts decide what the waiting secrets must do.
pub fn waiting_secret_locks(
    state: &EntityStateSlice,
) -> Result<Vec<(AccountId, Vec<String>)>, EntityKernelError> {
    PaybookChanges::default().waiting_secret_locks(state)
}

/// The inbound lock that each secret of the batch claims, by Account. The secret pays only until that
/// lock ends. TS `evidenceDeadlines`.
pub fn locks_of_reveals(
    state: &EntityStateSlice,
    batch: &crate::JBatch,
) -> Result<Vec<(AccountId, Vec<String>)>, EntityKernelError> {
    let mut locks = BTreeMap::<AccountId, Vec<String>>::new();
    for reveal in &batch.reveal_secrets {
        let hashlock = encode_hex_prefixed(&Keccak256::digest(reveal.secret));
        let entry = state.paybook.entry(&hashlock)?;
        let Some(peer) = entry
            .and_then(|entry| entry.inbound_entity.as_deref())
            .filter(|peer| state.known_accounts.contains(peer))
        else {
            continue;
        };
        let account = locks.entry(peer_account(peer)?).or_default();
        account.push(hashlock);
    }
    Ok(locks.into_iter().collect())
}

/// Secrets of the committed Paybook that must act at or before `now`.
pub fn due_secrets(
    state: &EntityStateSlice,
    now: u64,
    accounts: &BTreeMap<AccountId, SecretDueAccount>,
    reserve_ms: u64,
) -> Result<Vec<DueSecret>, EntityKernelError> {
    PaybookChanges::default().due_secrets(state, now, accounts, reserve_ms)
}

fn peer_account(peer: &str) -> Result<AccountId, EntityKernelError> {
    decode_hex_array_ascii::<32>(peer)
        .map(AccountId::from_bytes)
        .ok_or_else(|| EntityKernelError::htlc("PAYBOOK_INBOUND_ENTITY_INVALID"))
}

/// Paybook paths are the raw 32-byte hashlock. A length-prefixed text key puts
/// every canonical `0x…` hashlock under the same Patricia prefix and defeats
/// physical sharding even though the financial identifier itself is uniform.
fn paybook_key(hashlock: &str) -> Result<Vec<u8>, EntityKernelError> {
    xln_rscore_protocol::hex_util::decode_canonical_hex_array::<32>(hashlock)
        .map(Vec::from)
        .ok_or_else(|| EntityKernelError::htlc("PAYBOOK_HASHLOCK_INVALID"))
}

pub(crate) struct PaybookEffects<'a> {
    pub account_txs: &'a mut Vec<TargetedAccountTx>,
    pub outputs: &'a mut Vec<EntityKernelOutput>,
}

/// Transient, frame-local overlay over the canonical Paybook radix map.
/// Reads observe prior writes in transaction order; only the final value of
/// each hashlock is encoded and committed once after Entity execution.
#[derive(Clone, Default)]
pub(crate) struct PaybookChanges {
    pending: BTreeMap<Vec<u8>, Option<PaybookEntry>>,
}

pub(crate) type PendingPaybookMutation = (Vec<u8>, Option<PaybookEntry>);

impl PaybookChanges {
    pub(crate) fn mutation_count(&self) -> usize {
        self.pending.len()
    }

    pub(crate) fn entry<'a>(
        &'a self,
        state: &'a EntityStateSlice,
        hashlock: &str,
    ) -> Result<Option<&'a PaybookEntry>, EntityKernelError> {
        let key = paybook_key(hashlock)?;
        Ok(match self.pending.get(&key) {
            Some(entry) => entry.as_ref(),
            None => state.paybook.entries.get(&key),
        })
    }

    pub(crate) fn put(&mut self, entry: PaybookEntry) -> Result<(), EntityKernelError> {
        self.pending
            .insert(paybook_key(&entry.hashlock)?, Some(entry));
        Ok(())
    }

    pub(crate) fn remove(
        &mut self,
        state: &EntityStateSlice,
        hashlock: &str,
    ) -> Result<Option<PaybookEntry>, EntityKernelError> {
        let key = paybook_key(hashlock)?;
        let entry = match self.pending.get(&key) {
            Some(entry) => entry.clone(),
            None => state.paybook.entries.get(&key).cloned(),
        };
        if entry.is_some() {
            self.pending.insert(key, None);
        }
        Ok(entry)
    }

    /// Every entry with the writes of this frame.
    fn entries<'a>(
        &'a self,
        state: &'a EntityStateSlice,
    ) -> impl Iterator<Item = &'a PaybookEntry> {
        state
            .paybook
            .entries
            .iter()
            .filter(|(key, _)| !self.pending.contains_key(*key))
            .map(|(_, entry)| entry)
            .chain(self.pending.values().flatten())
    }

    pub(crate) fn waiting_secret_locks(
        &self,
        state: &EntityStateSlice,
    ) -> Result<Vec<(AccountId, Vec<String>)>, EntityKernelError> {
        let mut locks = BTreeMap::<AccountId, Vec<String>>::new();
        for entry in self.entries(state) {
            let Some(wait) = SecretAckWait::of(entry) else {
                continue;
            };
            if state.known_accounts.contains(wait.peer) {
                let account = locks.entry(peer_account(wait.peer)?).or_default();
                account.push(entry.hashlock.clone());
            }
        }
        Ok(locks.into_iter().collect())
    }

    /// In (trigger, hashlock) order, the order in which a wake drains them.
    pub(crate) fn due_secrets(
        &self,
        state: &EntityStateSlice,
        now: u64,
        accounts: &BTreeMap<AccountId, SecretDueAccount>,
        reserve_ms: u64,
    ) -> Result<Vec<DueSecret>, EntityKernelError> {
        let mut due = Vec::new();
        for entry in self.entries(state) {
            let Some(wait) = SecretAckWait::of(entry) else {
                continue;
            };
            let Some(account) = accounts.get(&peer_account(wait.peer)?) else {
                continue;
            };
            if let Some((trigger_at, action)) = wait.due(state, entry, account, reserve_ms)?
                && trigger_at <= now
            {
                due.push(DueSecret {
                    trigger_at,
                    hashlock: entry.hashlock.clone(),
                    counterparty: wait.peer.to_string(),
                    action,
                });
            }
        }
        due.sort_by(|left, right| {
            (left.trigger_at, &left.hashlock).cmp(&(right.trigger_at, &right.hashlock))
        });
        Ok(due)
    }

    pub(crate) fn into_mutations(
        self,
    ) -> Result<Vec<PersistentRadixMutation<PaybookEntry>>, EntityKernelError> {
        self.into_pending()
            .into_iter()
            .map(build_paybook_mutation)
            .collect()
    }

    /// Move the final frame-local values out in canonical key order. Resident
    /// production maps the independent encode+digest work over the shared CPU
    /// pool; the sequential oracle below calls the exact same builder.
    pub(crate) fn into_pending(self) -> Vec<PendingPaybookMutation> {
        self.pending.into_iter().collect()
    }

    pub(crate) fn commit_sequential(
        self,
        state: &mut EntityStateSlice,
    ) -> Result<(), EntityKernelError> {
        let mutations = self.into_mutations()?;
        state.paybook.entries = state
            .paybook
            .entries
            .mutated_batch_two_levels(mutations, |slots| slots.map(SlotWork::apply))
            .map_err(paybook_error)?;
        Ok(())
    }
}

pub(crate) fn build_paybook_mutation(
    (key, entry): PendingPaybookMutation,
) -> Result<PersistentRadixMutation<PaybookEntry>, EntityKernelError> {
    match entry {
        Some(entry) => {
            let value = canonical_paybook_entry(&entry)?;
            Ok(PersistentRadixMutation::Put {
                key,
                value_digest: consensus_digest_bytes(&value)?,
                value: entry,
            })
        }
        None => Ok(PersistentRadixMutation::Remove { key }),
    }
}

impl PaybookState {
    pub fn entry(&self, hashlock: &str) -> Result<Option<&PaybookEntry>, EntityKernelError> {
        Ok(self.entries.get(&paybook_key(hashlock)?))
    }

    pub fn from_entries(
        entries: impl IntoIterator<Item = PaybookEntry>,
        fees_earned: BigInt,
    ) -> Result<Self, EntityKernelError> {
        let mut output = Self {
            entries: xln_rscore_protocol::PersistentRadixMap::empty(),
            fees_earned,
        };
        for entry in entries {
            let key = paybook_key(&entry.hashlock)?;
            if output.entries.get(&key).is_some() {
                return Err(EntityKernelError::htlc("PAYBOOK_ENTRY_DUPLICATE"));
            }
            let value = canonical_paybook_entry(&entry)?;
            output.entries = output
                .entries
                .updated(key, entry, consensus_digest_bytes(&value)?)
                .map_err(paybook_error)?;
        }
        Ok(output)
    }
}

pub(crate) fn paybook_entry<'a>(
    state: &'a EntityStateSlice,
    hashlock: &str,
) -> Result<Option<&'a PaybookEntry>, EntityKernelError> {
    state.paybook.entry(hashlock)
}

pub(crate) fn remove_paybook_entry(
    state: &mut EntityStateSlice,
    hashlock: &str,
) -> Result<Option<PaybookEntry>, EntityKernelError> {
    let key = paybook_key(hashlock)?;
    let entry = state.paybook.entries.get(&key).cloned();
    if entry.is_some() {
        state.paybook.entries = state.paybook.entries.removed(&key).map_err(paybook_error)?;
    }
    Ok(entry)
}

fn paybook_error(error: impl std::fmt::Display) -> EntityKernelError {
    EntityKernelError::CommitmentEncoding {
        detail: error.to_string(),
    }
}

pub(crate) fn direct_payment_forward(
    state: &EntityStateSlice,
    output: &AccountOutput,
    effects: &mut PaybookEffects<'_>,
) -> Result<(), EntityKernelError> {
    let AccountOutput::DirectPaymentForward {
        token_id,
        amount,
        route,
        description,
        delivery_mode,
        trusted_gateway_entity_id,
    } = output
    else {
        return Err(EntityKernelError::output("DIRECT_PAYMENT_FORWARD_KIND"));
    };
    if *delivery_mode != DeliveryMode::Trusted {
        return Err(EntityKernelError::output("DIRECT_PAYMENT_FORWARD_MODE"));
    }
    let Some(next_hop) = route.get(1) else {
        return Err(EntityKernelError::output("ROUTED_PAYMENT_NEXT_HOP_MISSING"));
    };
    if !state.known_accounts.contains(next_hop) {
        return Err(EntityKernelError::AccountMissing {
            account_id: next_hop.clone(),
        });
    }
    effects.account_txs.push((
        next_hop.clone(),
        AccountTx::DirectPayment {
            token_id: *token_id,
            amount: amount.clone(),
            forward_amount: None,
            route: route[1..].to_vec(),
            description: Some(
                description
                    .clone()
                    .unwrap_or_else(|| "Forwarded payment".to_string()),
            ),
            from_entity_id: state.entity_id.clone(),
            to_entity_id: next_hop.clone(),
            delivery_mode: *delivery_mode,
            trusted_gateway_entity_id: Some(trusted_gateway_entity_id.clone()),
        },
    ));
    Ok(())
}

fn prepared_key(commit: &OrderedAccountCommit, lock_id: &str) -> (String, String) {
    (commit.frame_state_hash.clone(), lock_id.to_string())
}

/// The Account a committed inbound lock will be forwarded to.
pub(crate) fn forward_hop<'a>(
    commit: &OrderedAccountCommit,
    lock: &HtlcLockTx,
    context: &'a DeterministicContext,
) -> Option<&'a str> {
    let prepared = context
        .prepared_htlcs
        .get(&prepared_key(commit, &lock.lock_id))?;
    match &prepared.outcome {
        HtlcPreparedOutcome::Forward {
            next_hop_entity_id, ..
        } => Some(next_hop_entity_id),
        _ => None,
    }
}

/// TS `next_hop_busy`: overflowing the hop's mempool later would reject the
/// whole Entity frame. Everything this Account input staged (from
/// `staged_before` on) counts, whatever its target; earlier work of the Entity
/// frame counts when it is for this hop, and is scanned only near the limit.
fn next_hop_busy(
    next_hop: &str,
    outstanding: usize,
    account_txs: &[TargetedAccountTx],
    staged_before: usize,
) -> bool {
    outstanding + account_txs.len() >= ACCOUNT_MEMPOOL_SIZE && {
        let (earlier, own) = account_txs.split_at(staged_before);
        let earlier = earlier.iter().filter(|(id, _)| id == next_hop).count();
        outstanding + earlier + own.len() >= ACCOUNT_MEMPOOL_SIZE
    }
}

fn validate_binding<'a>(
    commit: &OrderedAccountCommit,
    tx: &HtlcLockTx,
    state_entity_id: &str,
    context: &'a DeterministicContext,
) -> Result<&'a crate::PreparedHtlcEntry, EntityKernelError> {
    let key = prepared_key(commit, &tx.lock_id);
    let prepared =
        context
            .prepared_htlcs
            .get(&key)
            .ok_or_else(|| EntityKernelError::PreparedHtlcMissing {
                account_id: commit.account_id.clone(),
                lock_id: tx.lock_id.clone(),
            })?;
    let binding = &prepared.binding;
    let envelope_hash = tx
        .envelope
        .as_ref()
        .map(|value| encode_hex_prefixed(&value.integrity_hash()));
    let matches = binding.from_entity_id == commit.account_id
        && binding.to_entity_id == state_entity_id
        && binding.domain == commit.domain
        && binding.account_frame_hash == commit.frame_state_hash
        && binding.account_height == commit.frame_height
        && Some(binding.envelope_hash.as_str()) == envelope_hash.as_deref()
        && binding.hashlock == tx.hashlock.as_str()
        && binding.token_id == tx.token_id.get()
        && binding.amount == tx.amount
        && binding.timelock == tx.timelock
        && binding.reveal_before_height == tx.reveal_before_height;
    if !matches {
        return Err(EntityKernelError::PreparedHtlcMismatch {
            detail: format!("{}:{}", commit.frame_state_hash, tx.lock_id),
        });
    }
    Ok(prepared)
}

fn queue_error(effects: &mut PaybookEffects<'_>, account_id: &str, lock_id: &str, reason: String) {
    effects.account_txs.push((
        account_id.to_string(),
        AccountTx::HtlcResolve(HtlcResolveTx {
            lock_id: lock_id.to_string(),
            outcome: HtlcResolveOutcome::Error {
                reason: Some(reason),
            },
        }),
    ));
}

fn queue_secret(effects: &mut PaybookEffects<'_>, account_id: &str, lock_id: &str, secret: &str) {
    effects.account_txs.push((
        account_id.to_string(),
        AccountTx::HtlcResolve(HtlcResolveTx {
            lock_id: lock_id.to_string(),
            outcome: HtlcResolveOutcome::Secret {
                secret: secret.to_string(),
            },
        }),
    ));
}

#[expect(
    clippy::too_many_arguments,
    reason = "the paybook transition keeps the Account commit and every output sink explicit"
)]
fn apply_final_prepared(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    commit: &OrderedAccountCommit,
    tx: &HtlcLockTx,
    secret: &str,
    description: Option<&String>,
    started_at_ms: Option<u64>,
    effects: &mut PaybookEffects<'_>,
) -> Result<(), EntityKernelError> {
    let mut entry = match paybook.entry(state, tx.hashlock.as_str())? {
        Some(existing) => existing.clone(),
        None => PaybookEntry {
            hashlock: tx.hashlock.as_str().to_string(),
            description: description.cloned().filter(|value| !value.is_empty()),
            token_id: Some(tx.token_id.get()),
            amount: Some(tx.amount.clone()),
            sender_lock_amount: None,
            started_at_ms,
            originated: false,
            inbound_entity: None,
            outbound_entity: None,
            inbound_settled: false,
            outbound_settled: false,
            secret: None,
            secret_ack_pending: false,
            secret_ack_started_at: None,
            secret_ack_deadline_at: None,
            revealed_on_chain: false,
            pending_fee: None,
            created_timestamp: state.timestamp,
        },
    };
    // Persist the verified preimage before the payer can withhold its ACK.
    let secret = secret.to_ascii_lowercase();
    entry.inbound_entity = Some(commit.account_id.clone());
    entry.secret = Some(secret.clone());
    entry.arm_secret_ack(state.timestamp)?;
    paybook.put(entry)?;
    queue_secret(effects, &commit.account_id, &tx.lock_id, &secret);
    Ok(())
}

#[expect(
    clippy::too_many_arguments,
    reason = "the paybook transition keeps the Account commit and every output sink explicit"
)]
fn apply_forward_prepared(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    commit: &OrderedAccountCommit,
    tx: &HtlcLockTx,
    payment: crate::PaymentTiming,
    next_hop: &str,
    forward_amount: &BigInt,
    inner_envelope: &xln_rscore_engine::OpaqueHtlcCiphertext,
    views: &BTreeMap<String, crate::LocalAccountFinancialView>,
    staged_before: usize,
    effects: &mut PaybookEffects<'_>,
) -> Result<(), EntityKernelError> {
    if !state.known_accounts.contains(next_hop) {
        return Err(EntityKernelError::AccountMissing {
            account_id: next_hop.to_string(),
        });
    }
    let timelock = &tx.timelock - BigInt::from(payment.margins.hop_delta_ms);
    let reveal = tx
        .reveal_before_height
        .checked_sub(
            payment
                .reveal_height_delta_blocks()
                .ok_or_else(|| EntityKernelError::htlc("PAYMENT_BLOCK_TIME_INVALID"))?,
        )
        .ok_or_else(|| EntityKernelError::htlc("HTLC_FORWARD_REVEAL_UNDERFLOW"))?;
    if timelock <= BigInt::from(0)
        || forward_amount <= &BigInt::from(0)
        || forward_amount > &tx.amount
    {
        return Err(EntityKernelError::htlc(
            "HTLC_FORWARD_AMOUNT_OR_TIME_INVALID",
        ));
    }
    // Every Account known before this frame has a view; a new one holds nothing.
    let view = views.get(next_hop);
    let outstanding = view.map_or(0, |view| view.outstanding_txs);
    // The context saw the next hop before this frame, and a dispute may have closed it since.
    let refusal = if view.is_some_and(|view| !view.active) {
        Some("next_hop_account_missing")
    } else if next_hop_busy(next_hop, outstanding, effects.account_txs, staged_before) {
        Some("next_hop_busy")
    } else {
        None
    };
    if let Some(reason) = refusal {
        queue_error(effects, &commit.account_id, &tx.lock_id, reason.to_string());
        return Ok(());
    }
    let lock_id = tx.hashlock.as_str().to_string();
    paybook.put(PaybookEntry {
        hashlock: tx.hashlock.as_str().to_string(),
        description: None,
        token_id: Some(tx.token_id.get()),
        amount: Some(tx.amount.clone()),
        sender_lock_amount: None,
        started_at_ms: None,
        originated: false,
        inbound_entity: Some(commit.account_id.clone()),
        outbound_entity: Some(next_hop.to_string()),
        inbound_settled: false,
        outbound_settled: false,
        secret: None,
        secret_ack_pending: false,
        secret_ack_started_at: None,
        secret_ack_deadline_at: None,
        revealed_on_chain: false,
        pending_fee: Some(&tx.amount - forward_amount),
        created_timestamp: state.timestamp,
    })?;
    effects
        .outputs
        .push(EntityKernelOutput::HtlcForwardAccepted {
            entity_id: state.entity_id.clone(),
            hashlock: tx.hashlock.as_str().to_string(),
        });
    effects.account_txs.push((
        next_hop.to_string(),
        AccountTx::HtlcLock(HtlcLockTx {
            lock_id,
            hashlock: tx.hashlock.clone(),
            timelock,
            reveal_before_height: reveal,
            amount: forward_amount.clone(),
            token_id: tx.token_id,
            delivery_mode: None,
            envelope: Some(inner_envelope.clone()),
        }),
    ));
    Ok(())
}

#[expect(
    clippy::too_many_arguments,
    reason = "the paybook transition keeps the Account commit and every output sink explicit"
)]
pub(crate) fn committed_htlc_lock(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    commit: &OrderedAccountCommit,
    tx: &HtlcLockTx,
    context: &DeterministicContext,
    consumed: &mut BTreeSet<(String, String)>,
    views: &BTreeMap<String, crate::LocalAccountFinancialView>,
    staged_before: usize,
    effects: &mut PaybookEffects<'_>,
) -> Result<(), EntityKernelError> {
    if !commit.committed_via_new_frame || tx.envelope.is_none() {
        return Ok(());
    }
    if tx.lock_id != tx.hashlock.as_str() {
        return Err(EntityKernelError::htlc(
            "PAYBOOK_LOCK_ID_MUST_EQUAL_HASHLOCK",
        ));
    }
    let key = prepared_key(commit, &tx.lock_id);
    if !consumed.insert(key.clone()) {
        return Err(EntityKernelError::PreparedHtlcMismatch {
            detail: format!("REUSED:{key:?}"),
        });
    }
    let prepared = validate_binding(commit, tx, &state.entity_id, context)?;
    // The payee knows our hashlock and secret. Without equal token and amount it
    // could send one unit back and have our full payment reported as received.
    let existing = paybook.entry(state, tx.hashlock.as_str())?;
    let closes_self_cycle = matches!(prepared.outcome, HtlcPreparedOutcome::Final { .. })
        && existing.is_some_and(|route| {
            route.originated
                && route.inbound_entity.is_none()
                && route.token_id == Some(tx.token_id.get())
                && route.amount.as_ref() == Some(&tx.amount)
        });
    if existing.is_some() && !closes_self_cycle {
        queue_error(
            effects,
            &commit.account_id,
            &tx.lock_id,
            "hashlock_already_active".to_string(),
        );
        return Ok(());
    }
    match &prepared.outcome {
        HtlcPreparedOutcome::Reject { reason } => {
            queue_error(effects, &commit.account_id, &tx.lock_id, reason.clone());
            Ok(())
        }
        HtlcPreparedOutcome::Final {
            secret,
            description,
            started_at_ms,
        } => apply_final_prepared(
            state,
            paybook,
            commit,
            tx,
            secret,
            description.as_ref(),
            *started_at_ms,
            effects,
        ),
        HtlcPreparedOutcome::Forward {
            next_hop_entity_id,
            forward_amount,
            inner_envelope,
        } => apply_forward_prepared(
            state,
            paybook,
            commit,
            tx,
            context.payment,
            next_hop_entity_id,
            forward_amount,
            inner_envelope,
            views,
            staged_before,
            effects,
        ),
    }
}

pub(crate) fn terminate_route(
    state: &mut EntityStateSlice,
    hashlock: &str,
) -> Result<Option<PaybookEntry>, EntityKernelError> {
    remove_paybook_entry(state, hashlock)
}

pub(crate) fn terminate_route_in_frame(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    hashlock: &str,
) -> Result<Option<PaybookEntry>, EntityKernelError> {
    paybook.remove(state, hashlock)
}

pub(crate) fn committed_htlc_resolve(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    account_id: &str,
    output: &AccountOutput,
    jurisdiction_id: Option<&str>,
    effects: &mut PaybookEffects<'_>,
) -> Result<(), EntityKernelError> {
    let (lock_id, hashlock, secret) = match output {
        AccountOutput::HtlcSecret {
            lock_id,
            hashlock,
            secret,
            ..
        } => (lock_id, hashlock, Some(secret)),
        AccountOutput::HtlcError {
            lock_id, hashlock, ..
        } => (lock_id, hashlock, None),
        _ => return Err(EntityKernelError::output("HTLC_RESOLVE_OUTPUT_KIND")),
    };
    if lock_id != hashlock {
        return Err(EntityKernelError::htlc("PAYBOOK_RESOLVE_ID_MISMATCH"));
    }
    let entity_id = state.entity_id.clone();
    let timestamp = state.timestamp;
    let Some(mut route) = paybook.entry(state, hashlock)?.cloned() else {
        return Ok(());
    };
    let resolves_inbound = route.inbound_entity.as_deref() == Some(account_id);
    let resolves_originated_outbound = route.outbound_entity.as_deref() == Some(account_id)
        && (route.originated || route.inbound_entity.is_none());
    let resolves_forwarded_outbound = route.outbound_entity.as_deref() == Some(account_id)
        && route.inbound_entity.is_some()
        && route.outbound_entity.is_some()
        && !route.originated;
    if !resolves_inbound && !resolves_originated_outbound && !resolves_forwarded_outbound {
        return Ok(());
    }
    if let Some(secret) = secret {
        if resolves_inbound {
            effects.outputs.push(EntityKernelOutput::HtlcReceived {
                entity_id: entity_id.clone(),
                from_entity: account_id.to_string(),
                to_entity: entity_id.clone(),
                hashlock: hashlock.to_string(),
                lock_id: lock_id.to_string(),
                token_id: route.token_id,
                amount: route.amount.clone(),
                description: route.description.clone(),
                started_at_ms: route.started_at_ms,
                jurisdiction_id: jurisdiction_id.map(str::to_string),
                received_at_ms: timestamp,
            });
        }
        if resolves_forwarded_outbound {
            return Ok(());
        }
        if resolves_originated_outbound {
            effects.outputs.push(EntityKernelOutput::HtlcFinalized {
                entity_id: entity_id.clone(),
                from_entity: entity_id,
                to_entity: route.outbound_entity.clone(),
                hashlock: hashlock.to_string(),
                secret: secret.to_string(),
                lock_id: Some(lock_id.to_string()),
                token_id: route.token_id,
                amount: route.amount.clone(),
                description: route.description.clone(),
                started_at_ms: route.started_at_ms,
                jurisdiction_id: jurisdiction_id.map(str::to_string),
                finalized_at_ms: timestamp,
            });
        }
        if route.originated && route.inbound_entity.is_some() {
            if resolves_inbound {
                route.inbound_settled = true;
            }
            if resolves_originated_outbound {
                route.outbound_settled = true;
            }
            if !route.inbound_settled || !route.outbound_settled {
                return paybook.put(route);
            }
        }
        terminate_route_in_frame(state, paybook, hashlock)?;
    }
    Ok(())
}

impl PaybookEntry {
    /// The payer must settle with the preimage in time, or this Entity disputes.
    /// The deadline lives on the entry; the wake derives from it.
    fn arm_secret_ack(&mut self, now: u64) -> Result<(), EntityKernelError> {
        let deadline = now
            .checked_add(SECRET_ACK_TIMEOUT_MS)
            .ok_or_else(|| EntityKernelError::htlc("HTLC_SECRET_ACK_DEADLINE_OVERFLOW"))?;
        self.secret_ack_pending = true;
        self.secret_ack_started_at = Some(now);
        self.secret_ack_deadline_at = Some(deadline);
        Ok(())
    }

    /// Keep the preimage and earn the fee of this payment. Returns the Account
    /// that pays against the preimage, if any.
    pub(crate) fn learn_secret(
        &mut self,
        secret: &str,
        state: &mut EntityStateSlice,
    ) -> Result<Option<String>, EntityKernelError> {
        self.secret = Some(secret.to_string());
        if let Some(fee) = self.pending_fee.take_if(|fee| *fee != BigInt::from(0)) {
            state.paybook.fees_earned += fee;
        }
        if self.inbound_entity.is_some() {
            self.arm_secret_ack(state.timestamp)?;
        }
        Ok(self.inbound_entity.clone())
    }
}

pub(crate) fn revealed_secret_followup(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    output: &AccountOutput,
    jurisdiction_id: Option<&str>,
    effects: &mut PaybookEffects<'_>,
) -> Result<(), EntityKernelError> {
    let AccountOutput::HtlcSecret {
        hashlock, secret, ..
    } = output
    else {
        return Err(EntityKernelError::output("HTLC_SECRET_OUTPUT_KIND"));
    };
    let entity_id = state.entity_id.clone();
    let timestamp = state.timestamp;
    let Some(mut route) = paybook.entry(state, hashlock)?.cloned() else {
        return Ok(());
    };
    if route.secret.is_some() {
        return Ok(());
    }
    if let Some(account) = route.learn_secret(secret, state)? {
        queue_secret(effects, &account, hashlock, secret);
        return paybook.put(route);
    }
    effects.outputs.push(EntityKernelOutput::HtlcFinalized {
        entity_id: entity_id.clone(),
        from_entity: entity_id,
        to_entity: route.outbound_entity.clone(),
        hashlock: hashlock.clone(),
        secret: secret.clone(),
        lock_id: Some(hashlock.clone()),
        token_id: route.token_id,
        amount: route.amount.clone(),
        description: route.description.clone(),
        started_at_ms: route.started_at_ms,
        jurisdiction_id: jurisdiction_id.map(str::to_string),
        finalized_at_ms: timestamp,
    });
    terminate_route_in_frame(state, paybook, hashlock)?;
    Ok(())
}

/// Consume a secret that arrived only as authenticated rejected-frame
/// evidence. The Account frame itself is deliberately not committed, but the
/// receiver must retain the verified secret before building its dispute proof
/// and must propagate it to an upstream payer exactly as TypeScript does.
pub(crate) fn dispute_evidence_secret(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    account_id: &str,
    account_view: &crate::LocalAccountFinancialView,
    lock: &xln_rscore_engine::HtlcLock,
    secret: &str,
    effects: &mut PaybookEffects<'_>,
) -> Result<(), EntityKernelError> {
    if lock.lock_id() != lock.hashlock().as_str() {
        return Err(EntityKernelError::htlc(
            "PAYBOOK_LOCK_ID_MUST_EQUAL_HASHLOCK",
        ));
    }
    let hashlock = lock.hashlock().as_str();
    let existing = paybook.entry(state, hashlock)?.cloned();
    let mut route = existing.unwrap_or(PaybookEntry {
        hashlock: hashlock.to_string(),
        description: None,
        token_id: Some(lock.token_id().get()),
        amount: Some(lock.amount().clone()),
        sender_lock_amount: None,
        started_at_ms: None,
        originated: false,
        inbound_entity: None,
        outbound_entity: None,
        inbound_settled: false,
        outbound_settled: false,
        secret: None,
        secret_ack_pending: false,
        secret_ack_started_at: None,
        secret_ack_deadline_at: None,
        revealed_on_chain: false,
        pending_fee: None,
        created_timestamp: state.timestamp,
    });
    if route.secret.as_ref().is_some_and(|known| known != secret) {
        return Err(EntityKernelError::htlc("PAYBOOK_SECRET_CONFLICT"));
    }
    let token_id = lock.token_id().get();
    if route.token_id.is_some_and(|known| known != token_id) {
        return Err(EntityKernelError::htlc("PAYBOOK_TOKEN_CONFLICT"));
    }
    let local_sent_lock = lock.sender() == account_view.owner_side;
    // The entry amount is the inbound lock amount (forwarder, final recipient)
    // or the recipient amount (originator); our outbound lock differs by the
    // route fees. Only an inbound lock must match (TS
    // persistVerifiedPaymentSecret).
    if !local_sent_lock
        && route
            .amount
            .as_ref()
            .is_some_and(|known| known != lock.amount())
    {
        return Err(EntityKernelError::htlc("PAYBOOK_AMOUNT_CONFLICT"));
    }
    let endpoint = if local_sent_lock {
        &mut route.outbound_entity
    } else {
        &mut route.inbound_entity
    };
    if endpoint
        .as_ref()
        .is_some_and(|known| !known.eq_ignore_ascii_case(account_id))
    {
        return Err(EntityKernelError::htlc("PAYBOOK_ENTITY_CONFLICT"));
    }
    *endpoint = Some(account_id.to_string());
    route.secret = Some(secret.to_string());
    if local_sent_lock && let Some(inbound) = route.inbound_entity.clone() {
        queue_secret(effects, &inbound, hashlock, secret);
        route.arm_secret_ack(state.timestamp)?;
    }
    paybook.put(route)
}

pub(crate) fn timed_out_followup(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    account_id: &str,
    output: &AccountOutput,
    effects: &mut PaybookEffects<'_>,
) -> Result<(), EntityKernelError> {
    let AccountOutput::HtlcError {
        hashlock, reason, ..
    } = output
    else {
        return Err(EntityKernelError::output("HTLC_ERROR_OUTPUT_KIND"));
    };
    // The hashlock alone does not name the route's lock (TS
    // applyHtlcTimeoutFollowups): only the route's own outbound Account may
    // unwind it.
    let owns_route = paybook
        .entry(state, hashlock)?
        .and_then(|route| route.outbound_entity.as_deref())
        .is_some_and(|outbound| outbound.eq_ignore_ascii_case(account_id));
    if !owns_route {
        return Ok(());
    }
    let Some(route) = terminate_route_in_frame(state, paybook, hashlock)? else {
        return Ok(());
    };
    // The peer can write any text into its release, so only a known refusal is
    // repeated. `timeout` never goes upstream: there it would claim that the
    // upstream lock, which lives longer, has expired as well.
    let reason = match reason.as_deref().unwrap_or("unknown") {
        "timeout" if route.inbound_entity.is_none() => "timeout",
        known if HtlcPreparedOutcome::REFUSAL_REASONS.contains(&known) => known,
        _ => "downstream_error",
    };
    if let Some(account) = &route.inbound_entity {
        queue_error(effects, account, hashlock, reason.to_string());
    } else {
        effects.outputs.push(EntityKernelOutput::HtlcFailed {
            entity_id: state.entity_id.clone(),
            hashlock: hashlock.clone(),
            lock_id: Some(hashlock.clone()),
            reason: reason.to_string(),
            description: route.description,
        });
    }
    Ok(())
}

#[cfg(test)]
mod key_tests {
    use std::collections::{BTreeMap, BTreeSet};

    use num_bigint::BigInt;
    use sha3::{Digest as _, Keccak256};
    use xln_rscore_batch::ResidentAccountFinancialView;
    use xln_rscore_engine::{HtlcHashlock, HtlcLock, HtlcLockTx, Side, TokenId};

    use super::{
        AccountTx, HtlcResolveOutcome, PaybookChanges, PaybookEffects, dispute_evidence_secret,
        paybook_key,
    };
    use crate::{
        CrontabState, EntityKernelOutput, EntityStateSlice, LocalAccountFinancialView,
        PaybookEntry, PaybookState,
    };

    fn inbound_lock(hashlock: &str) -> (crate::OrderedAccountCommit, HtlcLockTx) {
        use xln_rscore_engine::{AccountDomain, DepositoryAddress};
        let commit = crate::OrderedAccountCommit {
            account_id: "payer".into(),
            domain: AccountDomain::new(
                31337,
                DepositoryAddress::parse(&format!("0x{}", "11".repeat(20))).unwrap(),
            )
            .unwrap(),
            committed_via_new_frame: true,
            frame_state_hash: "frame".into(),
            frame_height: 1,
            frame_timestamp: 1_000,
            inbound_position: 0,
            transitions: vec![],
        };
        let tx = HtlcLockTx {
            lock_id: hashlock.into(),
            hashlock: HtlcHashlock::parse(hashlock).unwrap(),
            timelock: 100_000.into(),
            reveal_before_height: 100,
            amount: 50.into(),
            token_id: TokenId::new(1).unwrap(),
            delivery_mode: None,
            envelope: Some(
                xln_rscore_engine::OpaqueHtlcCiphertext::from_packed(vec![7; 96]).unwrap(),
            ),
        };
        (commit, tx)
    }

    #[test]
    fn fixpay_3_final_recipient_persists_secret_before_withheld_ack() {
        let (hashlock, secret) = evidence();
        let mut state = EntityStateSlice::empty("local", 1_000);
        let (commit, tx) = inbound_lock(&hashlock);
        let mut changes = PaybookChanges::default();
        let mut txs = vec![];
        let mut outputs = vec![];
        super::apply_final_prepared(
            &mut state,
            &mut changes,
            &commit,
            &tx,
            &secret,
            None,
            None,
            &mut PaybookEffects {
                account_txs: &mut txs,
                outputs: &mut outputs,
            },
        )
        .unwrap();
        let entry = changes.entry(&state, &hashlock).unwrap().unwrap();
        assert_eq!(entry.secret.as_deref(), Some(secret.as_str()));
        assert!(entry.secret_ack_pending);
        assert_eq!(entry.secret_ack_deadline_at, Some(121_000));
        assert_eq!(txs.len(), 1);
    }

    #[test]
    fn next_hop_busy_counts_this_input_whole_and_earlier_work_per_hop() {
        use xln_rscore_engine::{ACCOUNT_MEMPOOL_SIZE as MAX, AccountTx};
        let staged = ["hop", "other", "other"].map(|id| {
            let tx = AccountTx::SwapCancelRequest {
                offer_id: "x".into(),
            };
            (id.to_string(), tx)
        });
        // (outstanding, txs staged before this input, busy)
        for (outstanding, before, busy) in [
            (MAX - 4, 0, false),
            (MAX - 3, 0, true),
            (MAX - 3, 2, false),
            (MAX - 2, 2, true),
            (MAX - 2, 3, false),
            (MAX - 1, 3, true),
        ] {
            assert_eq!(
                super::next_hop_busy("hop", outstanding, &staged, before),
                busy
            );
        }
    }

    #[test]
    fn secret_ack_wake_preserves_signed_enforcement_reserve() {
        assert_eq!(
            super::secret_ack_trigger_at(170_000, 50_000, Some(90_000), 30_000),
            60_000
        );
        assert_eq!(
            super::secret_ack_trigger_at(170_000, 70_000, Some(90_000), 30_000),
            70_000
        );
        assert_eq!(
            super::secret_ack_trigger_at(170_000, 50_000, Some(300_000), 30_000),
            170_000
        );
        assert_eq!(
            super::secret_ack_trigger_at(170_000, 50_000, None, 30_000),
            170_000
        );
    }

    /// TS "a frozen Account reveals a secret on chain once, until the deadline of the payment".
    #[test]
    fn a_frozen_payment_asks_for_one_reveal_while_its_lock_is_open() {
        use super::{SecretAction, SecretDueAccount};
        use crate::j_batch::{JBatch, JBatchState, SecretReveal, SentJBatch};
        const SECRET: [u8; 32] = [0x61; 32];
        let (hashlock, secret) = evidence();
        let peer = format!("0x{}", "12".repeat(32));
        let waiting = |revealed_on_chain| PaybookEntry {
            secret: Some(secret.clone()),
            secret_ack_pending: true,
            secret_ack_started_at: Some(40_000),
            secret_ack_deadline_at: Some(160_000),
            revealed_on_chain,
            ..route(&hashlock, Some(&peer))
        };
        let batch = || JBatch {
            reveal_secrets: vec![SecretReveal {
                transformer: [0x44; 20],
                secret: SECRET,
            }],
            ..JBatch::default()
        };
        let draft = JBatchState {
            batch: batch(),
            ..JBatchState::default()
        };
        let in_flight = JBatchState {
            sent_batch: Some(SentJBatch {
                batch: batch(),
                batch_hash: [0; 32],
                encoded_batch: Vec::new(),
                entity_nonce: 1,
                first_submitted_at: 0,
                last_submitted_at: 0,
                submit_attempts: 0,
                fee_overrides: None,
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            }),
            ..JBatchState::default()
        };
        let recovery = JBatchState {
            recovery_batches: vec![batch()],
            ..JBatchState::default()
        };
        let reveal = Some((40_000, SecretAction::Reveal(SECRET)));
        // (revealed, timelock, batches, due)
        for (index, (revealed, timelock, batches, due)) in [
            (false, Some(50_001), None, reveal),
            (false, Some(50_001), Some(recovery), reveal),
            (false, Some(50_001), Some(draft), None),
            (false, Some(50_001), Some(in_flight), None),
            (true, Some(50_001), None, None),
            (false, Some(50_000), None, None),
            (false, None, None, None),
        ]
        .into_iter()
        .enumerate()
        {
            let mut state = EntityStateSlice::empty("local", 50_000);
            state.known_accounts = [peer.clone()].into_iter().collect();
            state.paybook =
                PaybookState::from_entries([waiting(revealed)], 0.into()).expect("paybook");
            state.j_batch_state = batches;
            let locks = super::waiting_secret_locks(&state).expect("waiting");
            assert_eq!(locks.len(), 1);
            let account = SecretDueAccount {
                owes_ack: false,
                timelocks: timelock
                    .map(|time| (hashlock.clone(), time))
                    .into_iter()
                    .collect(),
            };
            let accounts = [(locks[0].0, account)].into();
            let found = super::due_secrets(&state, 50_000, &accounts, 30_000).expect("due");
            assert_eq!(
                found.first().map(|due| (due.trigger_at, due.action)),
                due,
                "case {index}"
            );
        }
    }

    fn evidence() -> (String, String) {
        let secret_bytes = [0x61_u8; 32];
        (
            format!(
                "0x{}",
                hex::encode(<[u8; 32]>::from(Keccak256::digest(secret_bytes)))
            ),
            format!("0x{}", hex::encode(secret_bytes)),
        )
    }

    fn lock(hashlock: &str, sender: Side) -> HtlcLock {
        HtlcLock::restore(
            hashlock.to_string(),
            HtlcHashlock::parse(hashlock).expect("hashlock"),
            BigInt::from(1_700_000_100_000_u64),
            100,
            BigInt::from(50),
            TokenId::new(1).expect("token"),
            sender,
            1,
            1_700_000_000_000,
            None,
        )
        .expect("lock")
    }

    fn view(owner_side: Side, lock: HtlcLock) -> LocalAccountFinancialView {
        ResidentAccountFinancialView {
            dispute_config: xln_rscore_engine::AccountDisputeConfig::new(10, 10).unwrap(),
            lending: Default::default(),
            active: true,
            owner_side,
            owner_in_capacity: BTreeMap::new(),
            owner_out_capacity: BTreeMap::new(),
            owner_own_credit_limit: BTreeMap::new(),
            owner_peer_credit_limit: BTreeMap::new(),
            signed_peer_credit_limit: BTreeMap::new(),
            public_pinned: false,
            settlement_workspace: None,
            settlement_transition_pending: false,
            settlement_sent: false,
            settlement_auto_approvable: None,
            settlement_execution: Err("not requested".into()),
            auto_rebalance: Vec::new(),
            rebalance_active_quote: None,
            submitted_rebalance_tokens: Vec::new(),
            htlc_locks: BTreeMap::from([(lock.lock_id().to_string(), lock)]),
            pending_htlc_lock_ids: Default::default(),
            pending_debit_tokens: Default::default(),
            queued_debits: Default::default(),
            pending_debits: Default::default(),
            pulls: BTreeMap::new(),
            pending_cross_pull_close_ids: BTreeSet::new(),
            queued_order_ids: Default::default(),
            outstanding_txs: 0,
            pull_preflights: Vec::new(),
            delta_token_ids: Vec::new(),
            dispute: None,
        }
        .into()
    }

    fn route(hashlock: &str, inbound: Option<&str>) -> PaybookEntry {
        PaybookEntry {
            hashlock: hashlock.to_string(),
            description: None,
            token_id: Some(1),
            amount: Some(BigInt::from(50)),
            sender_lock_amount: None,
            started_at_ms: None,
            originated: false,
            inbound_entity: inbound.map(str::to_string),
            outbound_entity: None,
            inbound_settled: false,
            outbound_settled: false,
            secret: None,
            secret_ack_pending: false,
            secret_ack_started_at: None,
            secret_ack_deadline_at: None,
            revealed_on_chain: false,
            pending_fee: None,
            created_timestamp: 1_700_000_000_000,
        }
    }

    /// Parity target: `core/__tests__/payments/htlc/timing/originated-timeout.test.ts`.
    #[test]
    fn neither_the_payer_of_a_lock_nor_an_uncovered_hub_signs_a_timeout() {
        let held = |originated, secret: Option<&str>, peer, outbound_live| {
            let mut entry = route("0x00", Some("payer"));
            entry.outbound_entity = Some("payee".into());
            entry.originated = originated;
            entry.secret = secret.map(Into::into);
            super::payment_timeout_held(&entry, peer, outbound_live)
        };
        assert!(held(true, None, "payee", false), "our own payment");
        assert!(held(false, None, "payee", true), "a forwarded lock");
        assert!(held(false, None, "payer", true), "payee may still reveal");
        assert!(held(false, Some("0x01"), "payer", false), "secret is known");
        assert!(
            !held(false, None, "payer", false),
            "nothing owed downstream"
        );
    }

    fn self_cycle_commits_in_order(first: &str, second: &str) {
        let (hashlock, secret) = evidence();
        let mut state = EntityStateSlice::empty("local", 1_700_000_000_000);
        let inbound = format!("0x{}", "33".repeat(32));
        let mut entry = route(&hashlock, Some(&inbound));
        entry.originated = true;
        entry.outbound_entity = Some("outbound".into());
        entry.secret = Some(secret.clone());
        entry.arm_secret_ack(state.timestamp).unwrap();
        let deadline = entry.secret_ack_deadline_at.unwrap();
        state.paybook = PaybookState::from_entries([entry], BigInt::from(13)).unwrap();
        let output = xln_rscore_engine::AccountOutput::HtlcSecret {
            lock_id: hashlock.clone(),
            hashlock: hashlock.clone(),
            secret,
            token_id: TokenId::new(1).unwrap(),
            amount: BigInt::from(50),
        };
        let mut outputs = Vec::new();
        let mut account_txs = Vec::new();
        for (index, account) in [first, second].into_iter().enumerate() {
            let mut changes = PaybookChanges::default();
            super::committed_htlc_resolve(
                &mut state,
                &mut changes,
                if account == "inbound" {
                    &inbound
                } else {
                    account
                },
                &output,
                None,
                &mut PaybookEffects {
                    account_txs: &mut account_txs,
                    outputs: &mut outputs,
                },
            )
            .unwrap();
            // Publish the real Paybook mutation between Account commits: the
            // second leg must read the first leg's committed settlement bit.
            changes.commit_sequential(&mut state).unwrap();
            assert_eq!(state.paybook.fees_earned, BigInt::from(13));
            let retained = state.paybook.entries.get(&paybook_key(&hashlock).unwrap());
            if index == 0 {
                let retained = retained.expect("first leg preserves self-cycle route");
                assert_eq!(retained.inbound_settled, first == "inbound");
                assert_eq!(retained.outbound_settled, first == "outbound");
                assert_eq!(
                    super::SecretAckWait::of(retained).is_some(),
                    first == "outbound",
                    "only an unsettled inbound leg still needs a secret ACK"
                );
                if retained.inbound_settled {
                    // A wake armed before the ACK now sees an active Account with no lock.
                    state.timestamp = deadline;
                    let account = super::SecretDueAccount {
                        owes_ack: true,
                        ..Default::default()
                    };
                    let accounts = [(super::peer_account(&inbound).unwrap(), account)].into();
                    let due = super::due_secrets(&state, deadline, &accounts, 30_000).unwrap();
                    assert!(due.is_empty(), "a stale wake must not terminate the route");
                }
            } else {
                assert!(
                    retained.is_none(),
                    "both legs terminate the self-cycle route"
                );
            }
            let received = outputs
                .iter()
                .filter(|event| matches!(event, EntityKernelOutput::HtlcReceived { .. }))
                .count();
            let finalized = outputs
                .iter()
                .filter(|event| matches!(event, EntityKernelOutput::HtlcFinalized { .. }))
                .count();
            assert_eq!(received, usize::from(index == 1 || first == "inbound"));
            // Only a committed outbound leg authorizes origin finalization.
            // The shared hashlock must not turn inbound receive into payment completion.
            assert_eq!(finalized, usize::from(index == 1 || first == "outbound"));
            assert!(account_txs.is_empty());
        }
    }

    /// A second Account locks 50 of token 1 under an already active hashlock.
    fn answer_to_returned_lock(
        token_id: u16,
        amount: u64,
        original_payer: Option<&str>,
    ) -> (HtlcResolveOutcome, Option<String>) {
        let (hashlock, secret) = evidence();
        let (commit, tx) = inbound_lock(&hashlock);
        let mut state = EntityStateSlice::empty("local", 1_000);
        let mut entry = route(&hashlock, original_payer);
        if original_payer.is_some() {
            entry.secret = Some(secret.clone());
            entry.arm_secret_ack(state.timestamp).unwrap();
        } else {
            entry.originated = true;
            entry.outbound_entity = Some("outbound".into());
        }
        entry.token_id = Some(token_id);
        entry.amount = Some(amount.into());
        state.paybook = PaybookState::from_entries([entry], 0.into()).unwrap();
        let envelope = tx.envelope.as_ref().unwrap();
        let prepared = crate::PreparedHtlcEntry {
            binding: crate::HtlcPreparedBinding {
                from_entity_id: commit.account_id.clone(),
                to_entity_id: state.entity_id.clone(),
                domain: commit.domain.clone(),
                account_frame_hash: commit.frame_state_hash.clone(),
                account_height: commit.frame_height,
                envelope_hash: super::encode_hex_prefixed(&envelope.integrity_hash()),
                hashlock: hashlock.clone(),
                token_id: tx.token_id.get(),
                amount: tx.amount.clone(),
                timelock: tx.timelock.clone(),
                reveal_before_height: tx.reveal_before_height,
            },
            outcome: crate::HtlcPreparedOutcome::Final {
                secret,
                description: None,
                started_at_ms: None,
            },
        };
        let mut context = crate::DeterministicContext::hlt_default();
        context.prepared_htlcs.insert(
            (commit.frame_state_hash.clone(), hashlock.clone()),
            prepared,
        );
        let (mut changes, mut txs, mut outputs) = (PaybookChanges::default(), vec![], vec![]);
        super::committed_htlc_lock(
            &mut state,
            &mut changes,
            &commit,
            &tx,
            &context,
            &mut Default::default(),
            &BTreeMap::new(),
            0,
            &mut PaybookEffects {
                account_txs: &mut txs,
                outputs: &mut outputs,
            },
        )
        .unwrap();
        let [(_, AccountTx::HtlcResolve(resolve))] = txs.as_slice() else {
            panic!("expected one resolve, got {txs:?}");
        };
        let entry = changes.entry(&state, &hashlock).unwrap().unwrap();
        (resolve.outcome.clone(), entry.inbound_entity.clone())
    }

    #[test]
    fn second_payer_cannot_replace_an_active_secret_wait() {
        let (answer, inbound) = answer_to_returned_lock(1, 50, Some("first"));
        assert!(
            matches!(answer, HtlcResolveOutcome::Error { reason: Some(reason) } if reason == "hashlock_already_active")
        );
        assert_eq!(inbound.as_deref(), Some("first"));
    }

    #[test]
    fn only_our_exact_payment_coming_back_proves_its_receipt() {
        let (outcome, inbound) = answer_to_returned_lock(1, 50, None);
        assert!(matches!(outcome, HtlcResolveOutcome::Secret { .. }));
        assert_eq!(inbound.as_deref(), Some("payer"));
        for (token_id, amount) in [(1, 1_000), (2, 50)] {
            let (outcome, inbound) = answer_to_returned_lock(token_id, amount, None);
            let HtlcResolveOutcome::Error { reason } = outcome else {
                panic!("a different payment closed our cycle: {outcome:?}");
            };
            assert_eq!(reason.as_deref(), Some("hashlock_already_active"));
            assert_eq!(inbound, None);
        }
    }

    #[test]
    fn self_cycle_inbound_first_emits_receive_before_one_origin_finalization() {
        self_cycle_commits_in_order("inbound", "outbound");
    }

    #[test]
    fn self_cycle_outbound_first_retains_route_until_receive_without_refinalizing() {
        self_cycle_commits_in_order("outbound", "inbound");
    }

    #[test]
    fn canonical_hashlocks_select_independent_physical_slots() {
        let zero = paybook_key(&format!("0x{}", "00".repeat(32))).expect("zero hashlock");
        let middle = paybook_key(&format!("0x{}", "7f".repeat(32))).expect("middle hashlock");
        let high = paybook_key(&format!("0x{}", "ff".repeat(32))).expect("high hashlock");

        assert_eq!(zero.len(), 32);
        assert_eq!([zero[0], middle[0], high[0]], [0x00, 0x7f, 0xff]);
        assert!(paybook_key(&format!("0X{}", "ff".repeat(32))).is_err());
        assert!(paybook_key(&format!("0x{}", "FF".repeat(32))).is_err());
    }

    #[test]
    fn fee_charging_forwarder_accepts_a_late_downstream_secret() {
        // The forwarding entry keeps the inbound amount (50); our outbound
        // lock carries 50 minus the fee. Comparing them returned
        // PAYBOOK_AMOUNT_CONFLICT and halted every fee-charging hub whose
        // next hop revealed inside the enforcement reserve.
        let (hashlock, secret) = evidence();
        let mut state = EntityStateSlice::empty("local", 1_700_000_000_000);
        state.crontab = Some(CrontabState::default());
        let mut entry = route(&hashlock, Some("upstream"));
        entry.pending_fee = Some(BigInt::from(1));
        state.paybook = PaybookState::from_entries([entry], BigInt::from(0)).expect("paybook");
        let outbound = HtlcLock::restore(
            hashlock.clone(),
            HtlcHashlock::parse(&hashlock).expect("hashlock"),
            BigInt::from(1_700_000_100_000_u64),
            100,
            BigInt::from(49),
            TokenId::new(1).expect("token"),
            Side::Left,
            1,
            1_700_000_000_000,
            None,
        )
        .expect("lock");
        let outbound_view = view(Side::Left, outbound.clone());
        let mut changes = PaybookChanges::default();
        let mut account_txs = Vec::new();
        let mut outputs = Vec::<EntityKernelOutput>::new();
        dispute_evidence_secret(
            &mut state,
            &mut changes,
            "downstream",
            &outbound_view,
            &outbound,
            &secret,
            &mut PaybookEffects {
                account_txs: &mut account_txs,
                outputs: &mut outputs,
            },
        )
        .expect("outbound leg amount differs by the fee");
        assert_eq!(account_txs.len(), 1);

        // The inbound leg still must match the entry exactly.
        let inbound_lock = HtlcLock::restore(
            hashlock.clone(),
            HtlcHashlock::parse(&hashlock).expect("hashlock"),
            BigInt::from(1_700_000_100_000_u64),
            100,
            BigInt::from(51),
            TokenId::new(1).expect("token"),
            Side::Right,
            1,
            1_700_000_000_000,
            None,
        )
        .expect("lock");
        let error = dispute_evidence_secret(
            &mut state,
            &mut PaybookChanges::default(),
            "upstream",
            &view(Side::Left, inbound_lock.clone()),
            &inbound_lock,
            &secret,
            &mut PaybookEffects {
                account_txs: &mut Vec::new(),
                outputs: &mut Vec::new(),
            },
        )
        .expect_err("inbound amount conflict");
        assert!(error.to_string().contains("PAYBOOK_AMOUNT_CONFLICT"));
    }

    #[test]
    fn downstream_unsafe_secret_queues_upstream_resolve_and_ack_timeout() {
        let (hashlock, secret) = evidence();
        let mut state = EntityStateSlice::empty("local", 1_700_000_000_000);
        state.crontab = Some(CrontabState::default());
        state.paybook =
            PaybookState::from_entries([route(&hashlock, Some("upstream"))], BigInt::from(0))
                .expect("paybook");
        let lock = lock(&hashlock, Side::Left);
        let view = view(Side::Left, lock.clone());
        let mut changes = PaybookChanges::default();
        let mut account_txs = Vec::new();
        let mut outputs = Vec::<EntityKernelOutput>::new();
        dispute_evidence_secret(
            &mut state,
            &mut changes,
            "downstream",
            &view,
            &lock,
            &secret,
            &mut PaybookEffects {
                account_txs: &mut account_txs,
                outputs: &mut outputs,
            },
        )
        .expect("downstream evidence");

        assert!(matches!(
            account_txs.as_slice(),
            [(account, xln_rscore_engine::AccountTx::HtlcResolve(resolve))]
                if account == "upstream"
                    && resolve.lock_id == hashlock
                    && matches!(&resolve.outcome, xln_rscore_engine::HtlcResolveOutcome::Secret { secret: value } if value == &secret)
        ));
        let route = changes
            .entry(&state, &hashlock)
            .expect("route lookup")
            .expect("route");
        assert!(route.secret_ack_pending);
        assert_eq!(route.outbound_entity.as_deref(), Some("downstream"));
        // No hook: the ack deadline is derived from the entry itself.
        assert!(state.crontab.as_ref().expect("crontab").hooks.is_empty());
        let deadline = route.secret_ack_deadline_at.expect("ack deadline");
        assert_eq!(
            super::SecretAckWait::of(route).map(|wait| (wait.peer, wait.deadline)),
            Some(("upstream", deadline))
        );
    }

    #[test]
    fn upstream_unsafe_secret_only_persists_without_resolve_or_timeout() {
        let (hashlock, secret) = evidence();
        let mut state = EntityStateSlice::empty("local", 1_700_000_000_000);
        state.crontab = None;
        let lock = lock(&hashlock, Side::Right);
        let view = view(Side::Left, lock.clone());
        let mut changes = PaybookChanges::default();
        let mut account_txs = Vec::new();
        let mut outputs = Vec::<EntityKernelOutput>::new();
        dispute_evidence_secret(
            &mut state,
            &mut changes,
            "upstream",
            &view,
            &lock,
            &secret,
            &mut PaybookEffects {
                account_txs: &mut account_txs,
                outputs: &mut outputs,
            },
        )
        .expect("upstream evidence");

        assert!(account_txs.is_empty());
        let route = changes
            .entry(&state, &hashlock)
            .expect("route lookup")
            .expect("route");
        assert_eq!(route.secret.as_deref(), Some(secret.as_str()));
        assert_eq!(route.inbound_entity.as_deref(), Some("upstream"));
        assert!(!route.secret_ack_pending);
    }
}
