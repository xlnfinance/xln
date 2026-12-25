use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};

use ethabi::ethereum_types::U256;
use num_bigint::{BigInt, Sign};
use xln_rscore_engine::{
    AccountTx, CanonicalValue, EntityId, ExternalWalletDeltaEvent, ExternalWalletSnapshotEvent,
    HtlcResolveOutcome, HtlcResolveTx, JEventClaimTx, JurisdictionEvent, canonical_events,
    normalize_dispute_finalization_evidence,
};
use xln_rscore_protocol::CanonicalNumber;
use xln_rscore_protocol::hex_util::decode_hex_array_ascii;
pub(super) use xln_rscore_protocol::hex_util::encode_hex_prefixed as prefixed_hex;

use crate::cross_j::trim_ecmascript;
use crate::j_batch::JBatchTerminalFailure;
use crate::{
    AccountEnvelopeMutation, AccountProposalWork, EntityFrameEvent, EntityKernelError,
    EntityRegistryActionPayload, EntityRegistryActionState, EntityStateSlice,
    ExternalWalletAllowanceRecord, ExternalWalletBalanceRecord, ExternalWalletState, JBatchStatus,
    LocalEntityOutput, LocalEntityOutputTx,
};

use super::{
    EntityJEventIngress, FinalizedJEventBatch, JClaimIngress, JEventClaimQueued, JReserveUpdate,
    disputes,
};

pub(super) const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

type ClaimKey = (String, u64, [u8; 32]);

struct ValidatedBatch {
    events: Vec<JurisdictionEvent>,
    evidence: Vec<xln_rscore_engine::DisputeFinalizationEvidence>,
    j_height: u64,
    j_block_hash: [u8; 32],
}

/// Accounts whose peer locked a payment to this Entity under the given hashlock.
pub(crate) type InboundLocks<'a> =
    &'a mut dyn FnMut(&str) -> Result<Vec<String>, EntityKernelError>;

/// What one finalized range reads and writes besides the Entity state.
pub(super) struct JEventContext<'a> {
    pub(super) runtime_seed: &'a str,
    /// Disputed Accounts as the earlier events of this range left them.
    pub(super) views: BTreeMap<String, xln_rscore_batch::ResidentAccountDisputeView>,
    pub(super) paybook: &'a mut crate::paybook::PaybookChanges,
    pub(super) inbound_locks: InboundLocks<'a>,
    /// In the order of the events, because the Accounts are visited in this order. `None` is the
    /// place of a claim: the sorted claims fill these places (TS `mergeJEventClaimOps`).
    pub(super) account_work: Vec<Option<AccountProposalWork>>,
    pub(super) mutations: Vec<(String, AccountEnvelopeMutation)>,
    /// Outputs of the current event only: each event may ask for one broadcast.
    pub(super) outputs: Vec<LocalEntityOutput>,
    pub(super) orderbook_deltas: Vec<crate::swapbook::SameJOutputDelta>,
    pub(super) failed_payments: Vec<crate::EntityKernelOutput>,
    pub(super) events: Vec<EntityFrameEvent>,
}

impl JEventContext<'_> {
    /// Why this Account takes no new bilateral claim, if it takes none.
    fn frozen_status(
        &self,
        account: &str,
        active_accounts: &BTreeSet<String>,
    ) -> Result<Option<String>, EntityKernelError> {
        match self.views.get(account) {
            Some(view) => Ok((view.status != "active").then(|| view.status.clone())),
            None if active_accounts.contains(account) => Ok(None),
            None => Err(invalid(format!("ACCOUNT_STATUS_VIEW_MISSING:{account}"))),
        }
    }

    pub(super) fn mutate(&mut self, counterparty: &str, mutation: AccountEnvelopeMutation) {
        if let Some(view) = self.views.get_mut(counterparty) {
            mutation.project_dispute(view);
        }
        self.mutations.push((counterparty.to_string(), mutation));
    }

    /// The registry holds this preimage now, whoever revealed it: collect the payment it unlocks.
    pub(super) fn apply_known_secret(
        &mut self,
        state: &mut EntityStateSlice,
        hashlock: &str,
        secret: &str,
        block_number: u64,
    ) -> Result<(), EntityKernelError> {
        let hashlock = hashlock.to_ascii_lowercase();
        let secret = secret.to_ascii_lowercase();
        let payers = match self.paybook.entry(state, &hashlock)?.cloned() {
            Some(mut route) => {
                route.revealed_on_chain = true;
                let payer = match route.secret {
                    Some(_) => None,
                    None => route.learn_secret(&secret, state)?,
                };
                self.paybook.put(route)?;
                payer.into_iter().collect()
            }
            // A lock without a Paybook entry is still ours to collect.
            None => {
                let payers = (self.inbound_locks)(&hashlock)?;
                if payers.is_empty() {
                    return Ok(());
                }
                payers
            }
        };
        for account_id in payers {
            let resolve = HtlcResolveTx {
                lock_id: hashlock.clone(),
                outcome: HtlcResolveOutcome::Secret {
                    secret: secret.clone(),
                },
            };
            self.account_work.push(Some(AccountProposalWork {
                account_id,
                txs: vec![AccountTx::HtlcResolve(resolve)],
            }));
        }
        push_status(
            &mut self.events,
            format!(
                "🔓 HTLC reveal observed: {}... | Block {block_number}",
                &hashlock[..hashlock.len().min(10)],
            ),
        );
        Ok(())
    }
}

const NATIVE_EXTERNAL_TOKEN_ADDRESS: [u8; 20] = [0; 20];

pub(super) fn invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::JEventInvalid {
        detail: detail.into(),
    }
}

pub(super) fn push_status(events: &mut Vec<EntityFrameEvent>, message: impl Into<String>) {
    events.push(EntityFrameEvent::Status {
        message: message.into(),
    });
}

pub(super) fn number(value: u64, field: &'static str) -> Result<CanonicalValue, EntityKernelError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|_| invalid(format!("{field}:SAFE_INTEGER")))
}

pub(super) fn safe_bigint_u64(
    value: &BigInt,
    field: &'static str,
) -> Result<u64, EntityKernelError> {
    u64::try_from(value)
        .ok()
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or_else(|| invalid(format!("{field}:{value}")))
}

pub(super) fn safe_i64_u64(value: i64, field: &'static str) -> Result<u64, EntityKernelError> {
    u64::try_from(value)
        .ok()
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or_else(|| invalid(format!("{field}:{value}")))
}

pub(super) fn hex_word(value: &str, field: &'static str) -> Result<[u8; 32], EntityKernelError> {
    decode_hex_array_ascii(value).ok_or_else(|| invalid(field))
}

pub(super) fn set_object_field(
    value: &mut CanonicalValue,
    name: &str,
    next: CanonicalValue,
) -> Result<(), EntityKernelError> {
    let CanonicalValue::Object(fields) = value else {
        return Err(invalid("ACCOUNT_ACTIVE_DISPUTE_OBJECT"));
    };
    if let Some((_, value)) = fields.iter_mut().find(|(field, _)| field == name) {
        *value = next;
    } else {
        fields.push((name.into(), next));
    }
    Ok(())
}

pub(super) fn event_block(event: &JurisdictionEvent) -> u64 {
    event
        .metadata()
        .block_number
        .expect("validated event block number")
}

fn event_tx_prefix(event: &JurisdictionEvent) -> String {
    let hash = prefixed_hex(
        &event
            .metadata()
            .transaction_hash
            .expect("validated event transaction hash"),
    );
    hash[..10].to_string()
}

pub(super) fn suffix(value: &str, count: usize) -> &str {
    &value[value.len().saturating_sub(count)..]
}

fn token_metadata(token_id: u16) -> Result<(u32, &'static str), EntityKernelError> {
    xln_rscore_protocol::canonical_token_metadata(u32::from(token_id))
        .ok_or_else(|| invalid(format!("TOKEN_METADATA_UNAVAILABLE:{token_id}")))
}

/// Parity target: `formatObservedCollateral` (core/entity/tx/j-events-account-settled.ts).
/// The OBSERVED status is a certified frame event, so it must be total: EP
/// share releases register token ids beyond the static catalog, and a deposit
/// of one into a hub Account would otherwise fail TOKEN_METADATA_UNAVAILABLE.
fn format_observed_collateral(token_id: u16, amount: &BigInt) -> Result<String, EntityKernelError> {
    if xln_rscore_protocol::canonical_token_metadata(u32::from(token_id)).is_none() {
        return Ok(format!("{amount} raw units of token #{token_id}"));
    }
    format_token_amount(token_id, amount)
}

fn format_token_amount(token_id: u16, amount: &BigInt) -> Result<String, EntityKernelError> {
    let (decimals, symbol) = token_metadata(token_id)?;
    let negative = amount.sign() == Sign::Minus;
    let mut digits = amount.to_str_radix(10);
    if negative {
        digits.remove(0);
    }
    let decimals = usize::try_from(decimals).expect("u32 decimals fit usize");
    let formatted = if digits.len() <= decimals {
        let zeros = "0".repeat(decimals + 1 - digits.len());
        let padded = format!("{zeros}{digits}");
        let split = padded.len() - decimals;
        let integer = &padded[..split];
        let fraction = padded[split..].trim_end_matches('0');
        format!(
            "{integer}.{}",
            if fraction.is_empty() { "0" } else { fraction }
        )
    } else {
        let split = digits.len() - decimals;
        let integer = &digits[..split];
        let fraction = digits[split..].trim_end_matches('0');
        format!(
            "{integer}.{}",
            if fraction.is_empty() { "0" } else { fraction }
        )
    };
    Ok(format!(
        "{}{formatted} {symbol}",
        if negative { "-" } else { "" }
    ))
}

fn validate_active_accounts(
    state: &EntityStateSlice,
    active_accounts: &BTreeSet<String>,
) -> Result<(), EntityKernelError> {
    for account_id in active_accounts {
        EntityId::parse(account_id).map_err(|_| invalid("ACTIVE_ACCOUNT_ID"))?;
        if !state.known_accounts.contains(account_id) {
            return Err(invalid(format!("ACTIVE_ACCOUNT_UNKNOWN:{account_id}")));
        }
    }
    Ok(())
}

fn event_binding(
    owner: &EntityId,
    event: &JurisdictionEvent,
    batch: &FinalizedJEventBatch,
) -> Result<(EntityId, u16), EntityKernelError> {
    let JurisdictionEvent::AccountSettled(settled) = event else {
        return Err(invalid("ACCOUNT_CLAIM_EVENT_KIND"));
    };
    if settled.metadata.block_number != Some(batch.j_height)
        || settled.metadata.block_hash != Some(batch.j_block_hash)
        || settled.metadata.transaction_hash.is_none()
        || settled.metadata.log_index.is_none()
    {
        return Err(invalid("ACCOUNT_SETTLED_METADATA_BINDING"));
    }
    if settled.token_id.get() == 0 {
        return Err(invalid("ACCOUNT_SETTLED_TOKEN_ZERO"));
    }
    let counterparty = if &settled.left_entity == owner {
        settled.right_entity.clone()
    } else if &settled.right_entity == owner {
        settled.left_entity.clone()
    } else {
        return Err(invalid("ACCOUNT_SETTLED_OWNER_MISMATCH"));
    };
    Ok((counterparty, settled.token_id.get()))
}

fn validate_event_coordinates(
    event: &JurisdictionEvent,
    batch: &FinalizedJEventBatch,
) -> Result<(), EntityKernelError> {
    let metadata = event.metadata();
    if metadata.block_number != Some(batch.j_height)
        || metadata.block_hash != Some(batch.j_block_hash)
        || metadata.transaction_hash.is_none()
        || metadata.log_index.is_none()
    {
        return Err(invalid("J_EVENT_METADATA_BINDING"));
    }
    Ok(())
}

fn reserve_projection(
    owner: &EntityId,
    events: &[JurisdictionEvent],
) -> Result<Vec<JReserveUpdate>, EntityKernelError> {
    let owner = owner.as_hex();
    events
        .iter()
        .filter_map(|event| match event {
            JurisdictionEvent::ReserveUpdated(update)
                if update.entity.eq_ignore_ascii_case(&owner) =>
            {
                Some(update)
            }
            _ => None,
        })
        .map(|update| {
            let token_id =
                u16::try_from(update.token_id).map_err(|_| invalid("RESERVE_UPDATED_TOKEN"))?;
            if update.new_balance < BigInt::from(0) {
                return Err(invalid("RESERVE_UPDATED_BALANCE_NEGATIVE"));
            }
            Ok(JReserveUpdate {
                token_id,
                own_reserve: update.new_balance.clone(),
            })
        })
        .collect()
}

fn action_nonce(value: &BigInt) -> Result<U256, EntityKernelError> {
    let (sign, bytes) = value.to_bytes_be();
    if sign != Sign::Plus || bytes.is_empty() || bytes.len() > 32 {
        return Err(invalid(format!(
            "ENTITY_REGISTRY_ACTION_EVENT_NONCE_INVALID:{value}"
        )));
    }
    Ok(U256::from_big_endian(&bytes))
}

fn executable_action_identity(
    pending: &crate::EntityRegistryActionIntent,
) -> Result<([u8; 32], u8), EntityKernelError> {
    match &pending.payload {
        EntityRegistryActionPayload::Transfer { .. } => Ok((pending.action_hash, 0)),
        EntityRegistryActionPayload::ReleaseControlShares { .. } => Ok((pending.action_hash, 1)),
        EntityRegistryActionPayload::Cancel {
            cancelled_action_hash,
            cancelled_action_kind,
        } if *cancelled_action_kind <= 1 => Ok((*cancelled_action_hash, *cancelled_action_kind)),
        EntityRegistryActionPayload::Cancel { .. } => {
            Err(invalid("ENTITY_REGISTRY_CANCEL_EVENT_KIND_INVALID"))
        }
    }
}

fn apply_entity_registry_receipt(
    state: &mut EntityStateSlice,
    event: &JurisdictionEvent,
) -> Result<(), EntityKernelError> {
    let (entity_id, nonce, action_hash, action_kind, cancel_hash) = match event {
        JurisdictionEvent::EntityRegistryActionExecuted(value) => {
            if value.action_kind > 1 {
                return Err(invalid("ENTITY_REGISTRY_ACTION_EVENT_KIND_INVALID"));
            }
            (
                &value.entity_id,
                action_nonce(&value.action_nonce)?,
                value.action_hash,
                value.action_kind,
                None,
            )
        }
        JurisdictionEvent::EntityRegistryActionCancelled(value) => {
            if value.cancelled_action_kind > 1 {
                return Err(invalid("ENTITY_REGISTRY_CANCEL_EVENT_KIND_INVALID"));
            }
            (
                &value.entity_id,
                action_nonce(&value.action_nonce)?,
                value.cancelled_action_hash,
                value.cancelled_action_kind,
                Some(value.cancel_hash),
            )
        }
        _ => return Ok(()),
    };
    if !entity_id.as_hex().eq_ignore_ascii_case(&state.entity_id) {
        return Err(invalid(format!(
            "ENTITY_REGISTRY_ACTION_EVENT_ENTITY_MISMATCH:{}:{}",
            entity_id.as_hex(),
            state.entity_id
        )));
    }
    let current = state
        .entity_registry_action_state
        .clone()
        .unwrap_or_default();
    let expected_nonce = current
        .confirmed_nonce
        .checked_add(U256::one())
        .ok_or_else(|| invalid("ENTITY_REGISTRY_ACTION_EVENT_NONCE_OVERFLOW"))?;
    if nonce != expected_nonce {
        return Err(invalid(format!(
            "ENTITY_REGISTRY_ACTION_EVENT_NONCE_MISMATCH:{nonce}:{expected_nonce}"
        )));
    }
    if let Some(pending) = current.pending.as_ref() {
        let (expected_hash, expected_kind) = executable_action_identity(pending)?;
        let cancel_intent_matches = cancel_hash.is_none_or(|received_cancel_hash| {
            !matches!(pending.payload, EntityRegistryActionPayload::Cancel { .. })
                || pending.action_hash == received_cancel_hash
        });
        if pending.action_nonce != nonce
            || expected_hash != action_hash
            || expected_kind != action_kind
            || !cancel_intent_matches
        {
            return Err(invalid("ENTITY_REGISTRY_ACTION_RECEIPT_MISMATCH"));
        }
    }
    state.entity_registry_action_state = Some(EntityRegistryActionState {
        confirmed_nonce: nonce,
        generation: current.generation,
        pending: None,
    });
    Ok(())
}

/// Build the one canonical Entity/Account projection of an authenticated J
/// event block. Watcher live ingress and Runtime-WAL replay both call this;
/// neither is allowed to maintain its own reserve/account derivation.
pub fn project_finalized_j_event_batch(
    owner: &EntityId,
    j_height: u64,
    j_block_hash: [u8; 32],
    events: Vec<JurisdictionEvent>,
    evidence: Vec<xln_rscore_engine::DisputeFinalizationEvidence>,
) -> Result<FinalizedJEventBatch, EntityKernelError> {
    let events = canonical_events(&events).map_err(|error| invalid(error.to_string()))?;
    let evidence = normalize_dispute_finalization_evidence(&evidence)
        .map_err(|error| invalid(error.to_string()))?;
    let reserve_updates = reserve_projection(owner, &events)?;
    let mut by_account = BTreeMap::<EntityId, Vec<JurisdictionEvent>>::new();
    for event in &events {
        let JurisdictionEvent::AccountSettled(settled) = event else {
            continue;
        };
        if settled.metadata.block_number != Some(j_height)
            || settled.metadata.block_hash != Some(j_block_hash)
            || settled.metadata.transaction_hash.is_none()
            || settled.metadata.log_index.is_none()
        {
            return Err(invalid("ACCOUNT_SETTLED_METADATA_BINDING"));
        }
        let counterparty = if &settled.left_entity == owner {
            settled.right_entity.clone()
        } else if &settled.right_entity == owner {
            settled.left_entity.clone()
        } else {
            return Err(invalid("ACCOUNT_SETTLED_OWNER_MISMATCH"));
        };
        by_account
            .entry(counterparty)
            .or_default()
            .push(event.clone());
    }
    let account_claims = by_account
        .into_iter()
        .map(|(account_id, events)| JClaimIngress {
            account_id,
            tx: AccountTx::JEventClaim(JEventClaimTx {
                j_height,
                j_block_hash,
                events,
            }),
        })
        .collect();
    Ok(FinalizedJEventBatch {
        j_height,
        j_block_hash,
        events,
        dispute_finalization_evidence: evidence,
        reserve_updates,
        account_claims,
    })
}

fn retire_settled_ops(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    counterparty: &str,
    settled_nonce: u64,
    own_batch_will_ack: bool,
) -> Result<(), EntityKernelError> {
    if settled_nonce == 0 {
        return Ok(());
    }
    let owner = hex_word(&state.entity_id, "J_EVENT_ACCOUNT_SETTLED_OWNER")?;
    let peer = hex_word(counterparty, "J_EVENT_ACCOUNT_SETTLED_COUNTERPARTY")?;
    let Some(j_state) = state.j_batch_state.as_mut() else {
        return Ok(());
    };
    let mut removed_draft = 0;
    for batch in std::iter::once(&mut j_state.batch).chain(&mut j_state.recovery_batches) {
        removed_draft += crate::j_batch::scrub_settlement_ops_for_counterparty(
            batch,
            owner,
            peer,
            Some(settled_nonce),
            false,
            |_, _| {},
        );
    }
    crate::j_batch::prune_empty_recovery_batches(j_state);
    let mut removed_sent = 0;
    if !own_batch_will_ack && let Some(sent) = j_state.sent_batch.as_ref() {
        let mut remainder = sent.batch.clone();
        removed_sent = crate::j_batch::scrub_settlement_ops_for_counterparty(
            &mut remainder,
            owner,
            peer,
            Some(settled_nonce),
            false,
            |_, _| {},
        );
        if removed_sent > 0 {
            crate::j_batch::supersede_sent_batch(j_state, remainder)
                .map_err(|error| invalid(error.to_string()))?;
        }
    }
    if removed_sent > 0 {
        queue_j_broadcast(state, &mut context.outputs)?;
    }
    let removed = removed_draft + removed_sent;
    if removed > 0 {
        push_status(
            &mut context.events,
            format!(
                "🧹 Removed {removed} stale settlement op(s) for {} (<= nonce {settled_nonce})",
                suffix(counterparty, 4)
            ),
        );
    }
    Ok(())
}

fn apply_reserve_event(
    state: &mut EntityStateSlice,
    event: &JurisdictionEvent,
) -> Result<(), EntityKernelError> {
    let owner = state.entity_id.to_ascii_lowercase();
    let update = match event {
        JurisdictionEvent::ReserveUpdated(value) if value.entity.eq_ignore_ascii_case(&owner) => {
            Some((value.token_id, value.new_balance.clone()))
        }
        JurisdictionEvent::ReserveUpdated(_) => None,
        JurisdictionEvent::AccountSettled(value) if value.left_entity.as_hex() == owner => {
            Some((i64::from(value.token_id.get()), value.left_reserve.clone()))
        }
        JurisdictionEvent::AccountSettled(value) if value.right_entity.as_hex() == owner => {
            Some((i64::from(value.token_id.get()), value.right_reserve.clone()))
        }
        JurisdictionEvent::AccountSettled(_) => None,
        _ => return Err(invalid("J_RESERVE_EVENT_KIND")),
    };
    let Some((token_id, balance)) = update else {
        return Ok(());
    };
    let token_id = u16::try_from(token_id).map_err(|_| invalid("J_RESERVE_EVENT_TOKEN"))?;
    if balance < BigInt::from(0) {
        return Err(invalid("J_RESERVE_EVENT_BALANCE_NEGATIVE"));
    }
    state.reserves.insert(token_id, balance);
    Ok(())
}

fn validate_batch(
    owner: &EntityId,
    state: &EntityStateSlice,
    authority: Option<&crate::EntityFrameAuthority>,
    batch: &FinalizedJEventBatch,
) -> Result<ValidatedBatch, EntityKernelError> {
    if batch.j_height == 0 || batch.j_height > MAX_SAFE_INTEGER {
        return Err(invalid("J_HEIGHT"));
    }
    let mut global_events = Vec::new();
    let ordered_batch_events =
        canonical_events(&batch.events).map_err(|error| invalid(error.to_string()))?;
    if ordered_batch_events != batch.events {
        return Err(invalid("J_EVENT_BLOCK_ORDER"));
    }
    for event in &ordered_batch_events {
        validate_event_coordinates(event, batch)?;
        if let JurisdictionEvent::ExternalWalletSnapshot(value) = event {
            validate_external_wallet_audience(state, authority, &value.entity_id, &value.owner)?;
        }
        if let JurisdictionEvent::ExternalWalletDelta(value) = event {
            validate_wallet_event_entity(state, &value.entity_id)?;
            if authority.is_none() {
                return Err(invalid("EXTERNAL_WALLET_AUTHORITY_MISSING"));
            }
        }
    }
    let evidence = normalize_dispute_finalization_evidence(&batch.dispute_finalization_evidence)
        .map_err(|error| invalid(error.to_string()))?;
    if evidence != batch.dispute_finalization_evidence {
        return Err(invalid("J_DISPUTE_EVIDENCE_ORDER"));
    }
    let finalized = ordered_batch_events
        .iter()
        .filter_map(|event| match event {
            JurisdictionEvent::DisputeFinalized(value) => Some(value),
            _ => None,
        })
        .collect::<Vec<_>>();
    if finalized.len() != evidence.len()
        || finalized.iter().any(|event| {
            !evidence.iter().any(|sidecar| {
                sidecar.sender.eq_ignore_ascii_case(&event.sender)
                    && sidecar
                        .counterentity
                        .eq_ignore_ascii_case(&event.counterentity)
                    && sidecar.initial_nonce == event.initial_nonce.to_string()
                    && sidecar
                        .initial_proofbody_hash
                        .eq_ignore_ascii_case(&event.initial_proofbody_hash)
                    && sidecar
                        .final_proofbody_hash
                        .eq_ignore_ascii_case(&event.final_proofbody_hash)
            })
        })
    {
        return Err(invalid("J_DISPUTE_EVIDENCE_BINDING"));
    }
    for ingress in &batch.account_claims {
        let AccountTx::JEventClaim(claim) = &ingress.tx else {
            return Err(EntityKernelError::UnsupportedJEventIngress {
                kind: super::account_tx_kind(&ingress.tx),
            });
        };
        validate_claim_coordinates(claim, batch)?;
        let events = canonical_events(&claim.events).map_err(|error| invalid(error.to_string()))?;
        for event in &events {
            let (counterparty, _) = event_binding(owner, event, batch)?;
            if counterparty != ingress.account_id {
                return Err(invalid("ACCOUNT_SETTLED_COUNTERPARTY_MISMATCH"));
            }
        }
        global_events.extend(events);
    }
    let ordered_events = if global_events.is_empty() {
        Vec::new()
    } else {
        canonical_events(&global_events).map_err(|error| invalid(error.to_string()))?
    };
    let expected_account_events = ordered_batch_events
        .iter()
        .filter(|event| matches!(event, JurisdictionEvent::AccountSettled(_)))
        .cloned()
        .collect::<Vec<_>>();
    if ordered_events != expected_account_events {
        return Err(invalid("ACCOUNT_SETTLED_CLAIM_PROJECTION"));
    }
    for event in &ordered_events {
        event_binding(owner, event, batch)?;
    }
    let reserve_updates = reserve_projection(owner, &ordered_batch_events)?;
    if reserve_updates != batch.reserve_updates {
        return Err(invalid("ACCOUNT_SETTLED_RESERVE_PROJECTION"));
    }
    Ok(ValidatedBatch {
        events: ordered_batch_events,
        evidence,
        j_height: batch.j_height,
        j_block_hash: batch.j_block_hash,
    })
}

/// The frame binds the first validator and latches work behind a sent batch
/// once the event has finished modifying the draft.
pub(crate) fn queue_j_broadcast(
    state: &EntityStateSlice,
    outputs: &mut Vec<LocalEntityOutput>,
) -> Result<(), EntityKernelError> {
    let work = state
        .j_batch_state
        .as_ref()
        .is_some_and(crate::local_control::has_automatic_work);
    let already_queued = outputs
        .iter()
        .any(|output| crate::j_batch::broadcast::is_self_broadcast(output, &state.entity_id));
    if !work || already_queued {
        return Ok(());
    }
    outputs.push(LocalEntityOutput {
        entity_id: state.entity_id.clone(),
        target_signer_id: None,
        entity_txs: vec![LocalEntityOutputTx::Projected(
            crate::j_batch::broadcast::automatic()?,
        )],
    });
    Ok(())
}

fn adopt_mined_batch(
    state: &mut EntityStateSlice,
    event: &JurisdictionEvent,
) -> Result<(), EntityKernelError> {
    let JurisdictionEvent::HankoBatchProcessed(event) = event else {
        return Ok(());
    };
    if event.entity_id.as_hex() == state.entity_id.to_ascii_lowercase()
        && let Some(batch_state) = state.j_batch_state.as_mut()
    {
        crate::j_batch::restore_mined_batch(batch_state, event.batch_hash, event.nonce)
            .map_err(|error| invalid(error.to_string()))?;
    }
    Ok(())
}

fn apply_hanko_batch_processed(
    state: &mut EntityStateSlice,
    event: &xln_rscore_engine::HankoBatchProcessedEvent,
    routed_outputs: &mut Vec<LocalEntityOutput>,
    frame_events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    if event.entity_id.as_hex() != state.entity_id.to_ascii_lowercase() {
        return Ok(());
    }
    if event.nonce == 0 || event.nonce > MAX_SAFE_INTEGER {
        return Err(invalid(format!(
            "J_BATCH_EVENT_NONCE_INVALID:{}",
            event.nonce
        )));
    }
    let batch_state = state.j_batch_state.get_or_insert_with(Default::default);
    // An earlier event of this block may have withdrawn the batch again since `adopt_mined_batch`.
    crate::j_batch::restore_mined_batch(batch_state, event.batch_hash, event.nonce)
        .map_err(|error| invalid(error.to_string()))?;
    let replaced = &mut batch_state.superseded_batches;
    if replaced
        .iter()
        .any(|batch| batch.entity_nonce <= event.nonce)
    {
        replaced.clear();
    }
    let matches_pending = batch_state.sent_batch.as_ref().is_some_and(|sent| {
        sent.entity_nonce == event.nonce && sent.batch_hash == event.batch_hash
    });
    let current_nonce = batch_state.entity_nonce.unwrap_or(0);
    batch_state.entity_nonce = Some(current_nonce.max(event.nonce));
    if !matches_pending {
        let Some(sent) = batch_state.sent_batch.as_mut() else {
            return Ok(());
        };
        if event.nonce < sent.entity_nonce {
            return Ok(());
        }
        let event_hash = prefixed_hex(&event.batch_hash);
        let pending_hash = prefixed_hex(&sent.batch_hash);
        let message = format!(
            "J_BATCH_NONCE_CONSUMED_BY_DIFFERENT_HASH:{event_hash}:pending={pending_hash}:pendingNonce={}:finalizedNonce={}",
            sent.entity_nonce, event.nonce
        );
        sent.terminal_failure = Some(JBatchTerminalFailure {
            message,
            failed_at: state.timestamp,
            failure: None,
        });
        batch_state.status = JBatchStatus::Failed;
        frame_events.push(EntityFrameEvent::Status {
            message: format!(
                "❌ Pending jBatch nonce {} quarantined: chain finalized different batch {event_hash} at nonce {}",
                sent.entity_nonce, event.nonce
            ),
        });
        return Ok(());
    }
    batch_state.sent_batch = None;
    batch_state.status = if crate::local_control::has_queued_batch_work(batch_state) {
        JBatchStatus::Accumulating
    } else {
        JBatchStatus::Empty
    };
    if batch_state.auto_broadcast_draft {
        queue_j_broadcast(state, routed_outputs)?;
    }
    frame_events.push(EntityFrameEvent::Status {
        message: format!(
            "✅ jBatch finalized (nonce {}) | Block {}",
            event.nonce,
            event
                .metadata
                .block_number
                .expect("validated event coordinates")
        ),
    });
    Ok(())
}

fn validate_external_wallet_audience(
    state: &EntityStateSlice,
    authority: Option<&crate::EntityFrameAuthority>,
    event_entity_id: &str,
    owner: &[u8; 20],
) -> Result<(), EntityKernelError> {
    validate_wallet_event_entity(state, event_entity_id)?;
    let authority = authority.ok_or_else(|| invalid("EXTERNAL_WALLET_AUTHORITY_MISSING"))?;
    let owner = prefixed_hex(owner);
    if !authority
        .config
        .validators
        .iter()
        .any(|validator| trim_ecmascript(validator).eq_ignore_ascii_case(&owner))
    {
        return Err(invalid(format!("EXTERNAL_WALLET_OWNER_NOT_SIGNER:{owner}")));
    }
    Ok(())
}

fn event_transaction_hash(event: &JurisdictionEvent) -> Result<[u8; 32], EntityKernelError> {
    event
        .metadata()
        .transaction_hash
        .ok_or_else(|| invalid("EXTERNAL_WALLET_TRANSACTION_HASH"))
}

fn validate_wallet_event_entity(
    state: &EntityStateSlice,
    event_entity_id: &str,
) -> Result<(), EntityKernelError> {
    if !event_entity_id.eq_ignore_ascii_case(&state.entity_id) {
        return Err(invalid(format!(
            "EXTERNAL_WALLET_ENTITY_MISMATCH:{event_entity_id}:{}",
            state.entity_id
        )));
    }
    Ok(())
}

fn apply_wallet_snapshot(
    state: &mut EntityStateSlice,
    event: &ExternalWalletSnapshotEvent,
) -> Result<(), EntityKernelError> {
    validate_wallet_event_entity(state, &event.entity_id)?;
    let j_height = event
        .metadata
        .block_number
        .ok_or_else(|| invalid("EXTERNAL_WALLET_BLOCK_NUMBER"))?;
    let transaction_hash = Some(event_transaction_hash(
        &JurisdictionEvent::ExternalWalletSnapshot(event.clone()),
    )?);
    let wallet = state
        .external_wallet
        .get_or_insert_with(ExternalWalletState::empty);
    if let Some(balance) = &event.native_balance {
        wallet.put_balance(
            event.owner,
            ExternalWalletBalanceRecord {
                token_address: NATIVE_EXTERNAL_TOKEN_ADDRESS,
                token_id: Some(0),
                balance: balance.clone(),
                j_height,
                transaction_hash,
            },
        )?;
    }
    for balance in &event.token_balances {
        let token_id = balance
            .token_id
            .map(|value| {
                u64::try_from(value).map_err(|_| invalid("EXTERNAL_WALLET_TOKEN_ID_NEGATIVE"))
            })
            .transpose()?;
        wallet.put_balance(
            event.owner,
            ExternalWalletBalanceRecord {
                token_address: balance.token_address,
                token_id,
                balance: balance.balance.clone(),
                j_height,
                transaction_hash,
            },
        )?;
    }
    for allowance in &event.allowances {
        wallet.put_allowance(
            event.owner,
            ExternalWalletAllowanceRecord {
                token_address: allowance.token_address,
                spender: allowance.spender,
                allowance: allowance.allowance.clone(),
                j_height,
                transaction_hash,
            },
        )?;
    }
    Ok(())
}

fn apply_wallet_delta(
    state: &mut EntityStateSlice,
    authority: Option<&crate::EntityFrameAuthority>,
    event: &ExternalWalletDeltaEvent,
) -> Result<(), EntityKernelError> {
    validate_wallet_event_entity(state, &event.entity_id)?;
    let authority = authority.ok_or_else(|| invalid("EXTERNAL_WALLET_AUTHORITY_MISSING"))?;
    let owner_hex = prefixed_hex(&event.owner);
    let is_signer = authority
        .config
        .validators
        .iter()
        .any(|validator| trim_ecmascript(validator).eq_ignore_ascii_case(&owner_hex));
    if !is_signer {
        if let Some(wallet) = state.external_wallet.as_mut() {
            wallet.remove_owner(&event.owner)?;
        }
        return Ok(());
    }
    let j_height = event
        .metadata
        .block_number
        .ok_or_else(|| invalid("EXTERNAL_WALLET_BLOCK_NUMBER"))?;
    let transaction_hash = Some(event_transaction_hash(
        &JurisdictionEvent::ExternalWalletDelta(event.clone()),
    )?);
    let wallet = state
        .external_wallet
        .as_mut()
        .ok_or_else(|| invalid("EXTERNAL_WALLET_BASELINE_MISSING"))?;
    if let Some(delta) = &event.balance_delta {
        let current = wallet
            .balance(&event.owner, &event.token_address)
            .cloned()
            .ok_or_else(|| invalid("EXTERNAL_WALLET_BASELINE_MISSING:BALANCE"))?;
        let raw_balance = current.balance + delta;
        // Negative deltas without an observed inbound deposit (e.g. WETH9 wrap/burn)
        // clamp to 0 while preserving the baseline row so consecutive transfers in
        // the same block range never fail with EXTERNAL_WALLET_BASELINE_MISSING.
        let balance = if raw_balance < BigInt::from(0) {
            BigInt::from(0)
        } else {
            raw_balance
        };
        let token_id = event
            .token_id
            .map(|value| {
                u64::try_from(value).map_err(|_| invalid("EXTERNAL_WALLET_TOKEN_ID_NEGATIVE"))
            })
            .transpose()?
            .or(current.token_id);
        wallet.put_balance(
            event.owner,
            ExternalWalletBalanceRecord {
                token_address: event.token_address,
                token_id,
                balance,
                j_height,
                transaction_hash,
            },
        )?;
    }
    if event.allowance.is_some() || event.spender.is_some() {
        let spender = event
            .spender
            .ok_or_else(|| invalid("EXTERNAL_WALLET_SPENDER_MISSING"))?;
        let current = wallet
            .allowance(&event.owner, &event.token_address, &spender)
            .cloned()
            .ok_or_else(|| invalid("EXTERNAL_WALLET_BASELINE_MISSING:ALLOWANCE"))?;
        wallet.put_allowance(
            event.owner,
            ExternalWalletAllowanceRecord {
                token_address: event.token_address,
                spender,
                allowance: event.allowance.clone().unwrap_or(current.allowance),
                j_height,
                transaction_hash,
            },
        )?;
    }
    Ok(())
}

fn apply_wallet_event(
    state: &mut EntityStateSlice,
    authority: Option<&crate::EntityFrameAuthority>,
    event: &JurisdictionEvent,
) -> Result<(), EntityKernelError> {
    match event {
        JurisdictionEvent::ExternalWalletSnapshot(event) => apply_wallet_snapshot(state, event),
        JurisdictionEvent::ExternalWalletDelta(event) => {
            apply_wallet_delta(state, authority, event)
        }
        _ => Err(invalid("EXTERNAL_WALLET_EVENT_KIND")),
    }
}

fn validate_claim_coordinates(
    claim: &JEventClaimTx,
    batch: &FinalizedJEventBatch,
) -> Result<(), EntityKernelError> {
    if claim.j_height != batch.j_height || claim.j_block_hash != batch.j_block_hash {
        return Err(invalid("J_CLAIM_WATCHER_BINDING"));
    }
    Ok(())
}

/// Apply an authenticated watcher range using the exact TS Entity semantics:
/// reserves follow EVM log order, while Account claims are merged and sorted
/// independently by Account id, J height and block hash.
///
/// `active_accounts` is explicit because Account status belongs to the child
/// replica, not Entity state. Missing and non-active Accounts still update the
/// Entity reserve but do not receive a bilateral claim.
pub fn apply_finalized_j_event_batches(
    state: &mut EntityStateSlice,
    finalized_through: u64,
    batches: &[FinalizedJEventBatch],
    runtime_seed: &str,
    authority: Option<&crate::EntityFrameAuthority>,
    active_accounts: &BTreeSet<String>,
    dispute_views: &BTreeMap<String, xln_rscore_batch::ResidentAccountDisputeView>,
) -> Result<EntityJEventIngress, EntityKernelError> {
    let mut paybook_changes = crate::paybook::PaybookChanges::default();
    let result = apply_finalized_j_event_batches_in_frame(
        state,
        finalized_through,
        batches,
        runtime_seed,
        authority,
        active_accounts,
        dispute_views.clone(),
        &mut paybook_changes,
        &mut |_| Ok(Vec::new()),
    )?;
    paybook_changes.commit_sequential(state)?;
    Ok(result)
}

#[expect(
    clippy::too_many_arguments,
    reason = "the frame-local Paybook overlay is explicit consensus state"
)]
pub(crate) fn apply_finalized_j_event_batches_in_frame(
    state: &mut EntityStateSlice,
    finalized_through: u64,
    batches: &[FinalizedJEventBatch],
    runtime_seed: &str,
    authority: Option<&crate::EntityFrameAuthority>,
    active_accounts: &BTreeSet<String>,
    dispute_views: BTreeMap<String, xln_rscore_batch::ResidentAccountDisputeView>,
    paybook_changes: &mut crate::paybook::PaybookChanges,
    inbound_locks: InboundLocks<'_>,
) -> Result<EntityJEventIngress, EntityKernelError> {
    validate_active_accounts(state, active_accounts)?;
    if finalized_through < state.last_finalized_j_height || finalized_through > MAX_SAFE_INTEGER {
        return Err(invalid("FINALIZED_HEIGHT_REGRESSION"));
    }
    let owner = EntityId::parse(&state.entity_id).map_err(|_| invalid("ENTITY_ID"))?;
    let mut prior_height = state.last_finalized_j_height;
    let mut validated = Vec::with_capacity(batches.len());
    for batch in batches {
        if batch.j_height <= prior_height || batch.j_height > finalized_through {
            return Err(invalid("J_BATCH_ORDER"));
        }
        prior_height = batch.j_height;
        validated.push(validate_batch(&owner, state, authority, batch)?);
    }

    let mut grouped = BTreeMap::<ClaimKey, Vec<JurisdictionEvent>>::new();
    let mut queued_claims = Vec::new();
    let mut routed_entity_outputs = Vec::new();
    let mut context = JEventContext {
        runtime_seed,
        views: dispute_views,
        paybook: paybook_changes,
        inbound_locks,
        account_work: Vec::new(),
        mutations: Vec::new(),
        outputs: Vec::new(),
        orderbook_deltas: Vec::new(),
        failed_payments: Vec::new(),
        events: Vec::new(),
    };
    for batch in validated {
        let ValidatedBatch {
            events,
            evidence,
            j_height,
            j_block_hash,
        } = batch;
        // Every event of a transaction is judged against the batch that was mined, not against its replacement.
        for event in &events {
            adopt_mined_batch(state, event)?;
        }
        let own_batch_will_ack = state
            .j_batch_state
            .as_ref()
            .and_then(|j_state| j_state.sent_batch.as_ref())
            .is_some_and(|sent| {
                let owner_hex = state.entity_id.to_ascii_lowercase();
                events.iter().any(|ev| match ev {
                    JurisdictionEvent::HankoBatchProcessed(hbp) => {
                        hbp.entity_id.as_hex() == owner_hex
                            && hbp.nonce == sent.entity_nonce
                            && hbp.batch_hash == sent.batch_hash
                    }
                    _ => false,
                })
            });
        for event in events {
            match &event {
                JurisdictionEvent::FoundationBootstrapped(_)
                | JurisdictionEvent::EntityRegistered(_)
                | JurisdictionEvent::BoardActivated(_) => {
                    super::board::apply(state, authority, &mut context, &event)?;
                }
                JurisdictionEvent::ReserveUpdated(value) => {
                    apply_reserve_event(state, &event)?;
                    push_status(
                        &mut context.events,
                        format!(
                            "📊 RESERVE: {} raw units of token #{} | Block {} | Tx {}...",
                            value.new_balance,
                            value.token_id,
                            event_block(&event),
                            event_tx_prefix(&event)
                        ),
                    );
                }
                JurisdictionEvent::AccountSettled(value) => {
                    apply_reserve_event(state, &event)?;
                    let owner = state.entity_id.to_ascii_lowercase();
                    let counterparty = if value.left_entity.as_hex() == owner {
                        Some(value.right_entity.as_hex())
                    } else if value.right_entity.as_hex() == owner {
                        Some(value.left_entity.as_hex())
                    } else {
                        None
                    };
                    let Some(counterparty) =
                        counterparty.filter(|peer| state.known_accounts.contains(peer))
                    else {
                        continue;
                    };
                    retire_settled_ops(
                        state,
                        &mut context,
                        &counterparty,
                        value.nonce,
                        own_batch_will_ack,
                    )?;
                    // The closed ACK lane could never drain such a claim.
                    if let Some(status) = context.frozen_status(&counterparty, active_accounts)? {
                        push_status(
                            &mut context.events,
                            format!(
                                "⚖️ OBSERVED: non-active Account {} reserve updated; bilateral claim suppressed ({status})",
                                suffix(&counterparty, 4)
                            ),
                        );
                        continue;
                    }
                    push_status(
                        &mut context.events,
                        format!(
                            "⚖️ OBSERVED: {} | coll={} | j-block {} (awaiting 2-of-2)",
                            suffix(&counterparty, 4),
                            format_observed_collateral(value.token_id.get(), &value.collateral)?,
                            event_block(&event)
                        ),
                    );
                    queued_claims.push(JEventClaimQueued {
                        entity_id: state.entity_id.clone(),
                        counterparty_id: counterparty.clone(),
                        token_id: value.token_id.get(),
                        j_height,
                    });
                    match grouped.entry((counterparty, j_height, j_block_hash)) {
                        Entry::Occupied(mut claim) => claim.get_mut().push(event.clone()),
                        Entry::Vacant(claim) => {
                            claim.insert(vec![event.clone()]);
                            context.account_work.push(None);
                        }
                    }
                }
                JurisdictionEvent::ExternalWalletSnapshot(_)
                | JurisdictionEvent::ExternalWalletDelta(_) => {
                    apply_wallet_event(state, authority, &event)?;
                    let (wallet_owner, kind) = match &event {
                        JurisdictionEvent::ExternalWalletSnapshot(value) => {
                            (prefixed_hex(&value.owner), "snapshot")
                        }
                        JurisdictionEvent::ExternalWalletDelta(value) => {
                            (prefixed_hex(&value.owner), "delta")
                        }
                        _ => unreachable!("matched external wallet event"),
                    };
                    push_status(
                        &mut context.events,
                        format!(
                            "💼 EXTERNAL: {} {kind} | Block {} | Tx {}...",
                            &wallet_owner[..10],
                            event_block(&event),
                            event_tx_prefix(&event)
                        ),
                    );
                }
                JurisdictionEvent::EntityRegistryActionExecuted(value) => {
                    apply_entity_registry_receipt(state, &event)?;
                    push_status(
                        &mut context.events,
                        format!(
                            "✅ EntityRegistry action finalized (nonce {}) | Block {}",
                            value.action_nonce,
                            event_block(&event)
                        ),
                    );
                }
                JurisdictionEvent::EntityRegistryActionCancelled(value) => {
                    apply_entity_registry_receipt(state, &event)?;
                    push_status(
                        &mut context.events,
                        format!(
                            "🛑 EntityRegistry action cancelled (nonce {}) | Block {}",
                            value.action_nonce,
                            event_block(&event)
                        ),
                    );
                }
                JurisdictionEvent::DebtCreated(value) => {
                    crate::debt::apply_created(state, value)?;
                    push_status(
                        &mut context.events,
                        format!(
                            "🔴 DEBT: {} owes {} raw units of token #{} to {} | Block {}",
                            suffix(&value.debtor, 8),
                            value.amount,
                            value.token_id,
                            suffix(&value.creditor, 8),
                            event_block(&event)
                        ),
                    );
                }
                JurisdictionEvent::DebtEnforced(value) => {
                    crate::debt::apply_enforced(state, value)?;
                    push_status(
                        &mut context.events,
                        format!(
                            "✅ DEBT PAID: {} raw units of token #{} to {} | Block {}",
                            value.amount_paid,
                            value.token_id,
                            suffix(&value.creditor, 8),
                            event_block(&event)
                        ),
                    );
                }
                JurisdictionEvent::DebtForgiven(value) => {
                    crate::debt::apply_forgiven(state, value)?;
                    push_status(
                        &mut context.events,
                        format!(
                            "🩶 DEBT FORGIVEN: {} raw units of token #{} between {} and {} | Block {} · debt #{}",
                            value.amount_forgiven,
                            value.token_id,
                            suffix(&value.debtor, 8),
                            suffix(&value.creditor, 8),
                            event_block(&event),
                            value.debt_index
                        ),
                    );
                }
                JurisdictionEvent::SecretRevealed(value) => context.apply_known_secret(
                    state,
                    &value.hashlock,
                    &value.secret,
                    event_block(&event),
                )?,
                JurisdictionEvent::HankoBatchProcessed(value) => apply_hanko_batch_processed(
                    state,
                    value,
                    &mut context.outputs,
                    &mut context.events,
                )?,
                JurisdictionEvent::DisputeStarted(value) => {
                    disputes::apply_dispute_started(state, &mut context, value)?
                }
                JurisdictionEvent::CounterDisputeRegistered(value) => {
                    disputes::apply_counter_dispute_registered(state, &mut context, value)?
                }
                JurisdictionEvent::DisputeFinalized(value) => disputes::apply_dispute_finalized(
                    state,
                    &mut context,
                    authority,
                    value,
                    &evidence,
                )?,
                JurisdictionEvent::HashLadderRevealRegistered(value) => {
                    disputes::apply_hash_ladder_reveal_registered(
                        state,
                        &mut context,
                        authority,
                        value,
                    )?
                }
            }
            crate::j_batch::broadcast::append(
                state,
                authority,
                crate::j_batch::broadcast::Request::Batch,
                context.outputs.drain(..),
                &mut routed_entity_outputs,
            )?;
        }
    }
    state.last_finalized_j_height = finalized_through;

    let mut claims = grouped.into_iter();
    let mut account_work = Vec::with_capacity(context.account_work.len());
    for place in context.account_work {
        account_work.push(match place {
            Some(resolve) => resolve,
            None => {
                let ((account_id, j_height, j_block_hash), events) = claims
                    .next()
                    .ok_or_else(|| invalid("ACCOUNT_J_CLAIM_SORT_MISMATCH"))?;
                let claim = JEventClaimTx {
                    j_height,
                    j_block_hash,
                    events: canonical_events(&events)
                        .map_err(|error| invalid(error.to_string()))?,
                };
                AccountProposalWork {
                    account_id,
                    txs: vec![AccountTx::JEventClaim(claim)],
                }
            }
        });
    }
    let mut proposal_work = Vec::new();
    crate::resident::merge_proposal_work(&mut proposal_work, account_work);
    Ok(EntityJEventIngress {
        proposal_work,
        account_envelope_mutations: context.mutations,
        queued_claims,
        routed_entity_outputs,
        orderbook_deltas: context.orderbook_deltas,
        failed_payments: context.failed_payments,
        frame_events: context.events,
    })
}

#[cfg(test)]
mod tests {
    use super::super::disputes::tests::entity;
    use super::*;
    use crate::local_financial::dispute_fixtures::known_payment;
    use xln_rscore_engine::{
        AccountSettledEvent, EntityRegistryActionCancelledEvent, EntityRegistryActionExecutedEvent,
        HankoBatchProcessedEvent, JEventMetadata, SecretRevealedEvent, TokenId,
    };

    fn pending_state() -> EntityStateSlice {
        let owner = entity(0x11).as_hex();
        let mut state = EntityStateSlice::empty(owner.clone(), 1);
        state.entity_registry_action_state = Some(EntityRegistryActionState {
            confirmed_nonce: U256::zero(),
            generation: 7,
            pending: Some(crate::EntityRegistryActionIntent {
                entity_id: owner,
                entity_number: U256::from(0x11_u8),
                chain_id: U256::from(31_337_u64),
                entity_registry_address: [0x22; 20],
                board_epoch: U256::from(3_u8),
                action_nonce: U256::one(),
                action_hash: [0x44; 32],
                generation: 7,
                created_at: 10,
                payload: EntityRegistryActionPayload::Transfer {
                    to: [0x33; 20],
                    token_id: U256::from(1_u8),
                    amount: U256::from(2_u8),
                },
            }),
        });
        state
    }

    /// TS "orders claims by account and height without moving unrelated account operations".
    #[test]
    fn collected_payments_keep_their_place_between_the_sorted_claims() {
        let [owner, near, far, payer] = [0x11, 0x22, 0x33, 0x44].map(entity);
        let paid = [(&payer, 0x71), (&near, 0x72)]
            .map(|(account, secret)| known_payment(account.as_hex(), [secret; 32]));
        let waiting = paid.clone().map(|route| crate::PaybookEntry {
            secret: None,
            ..route
        });
        let mut state = EntityStateSlice::empty(owner.as_hex(), 1);
        state.known_accounts.extend([near.as_hex(), far.as_hex()]);
        state.paybook =
            crate::PaybookState::from_entries(waiting, BigInt::from(0)).expect("paybook");
        let metadata = |log_index| JEventMetadata {
            block_number: Some(9),
            block_hash: Some([0x99; 32]),
            transaction_hash: Some([0x98; 32]),
            log_index: Some(log_index),
            event_index: None,
        };
        let revealed = |log_index, route: &crate::PaybookEntry| {
            JurisdictionEvent::SecretRevealed(SecretRevealedEvent {
                metadata: metadata(log_index),
                hashlock: route.hashlock.clone(),
                revealer: payer.as_hex(),
                secret: route.secret.clone().expect("secret"),
            })
        };
        let settled = |log_index, peer: &EntityId| {
            JurisdictionEvent::AccountSettled(AccountSettledEvent {
                metadata: metadata(log_index),
                left_entity: owner.clone(),
                right_entity: peer.clone(),
                token_id: TokenId::new(1).expect("token"),
                left_reserve: 0.into(),
                right_reserve: 0.into(),
                collateral: 0.into(),
                ondelta: 0.into(),
                nonce: 0,
            })
        };
        let events = vec![
            revealed(1, &paid[0]),
            settled(2, &far),
            revealed(3, &paid[1]),
            settled(4, &near),
        ];
        let batch = project_finalized_j_event_batch(&owner, 9, [0x99; 32], events, Vec::new())
            .expect("batch");
        let work = apply_finalized_j_event_batches(
            &mut state,
            9,
            &[batch],
            "runtime-seed",
            None,
            &BTreeSet::from([near.as_hex(), far.as_hex()]),
            &BTreeMap::new(),
        )
        .expect("range")
        .proposal_work;
        let is_claim = |tx: &AccountTx| matches!(tx, AccountTx::JEventClaim(_));
        let order = work
            .iter()
            .map(|work| {
                let claims = work.txs.iter().map(is_claim).collect::<Vec<_>>();
                (work.account_id.clone(), claims)
            })
            .collect::<Vec<_>>();
        assert_eq!(
            order,
            [
                (payer.as_hex(), vec![false]),
                (near.as_hex(), vec![true, false]),
                (far.as_hex(), vec![true]),
            ]
        );
    }

    #[test]
    fn provider_execution_receipt_advances_exact_pending_identity() {
        let mut state = pending_state();
        apply_entity_registry_receipt(
            &mut state,
            &JurisdictionEvent::EntityRegistryActionExecuted(EntityRegistryActionExecutedEvent {
                metadata: JEventMetadata::default(),
                entity_id: entity(0x11),
                action_nonce: BigInt::from(1),
                action_hash: [0x44; 32],
                action_kind: 0,
            }),
        )
        .expect("receipt");
        let action = state.entity_registry_action_state.expect("action state");
        assert_eq!(action.confirmed_nonce, U256::one());
        assert_eq!(action.generation, 7);
        assert!(action.pending.is_none());
    }

    #[test]
    fn provider_cancel_receipt_rejects_wrong_cancel_hash_without_mutation() {
        let mut state = pending_state();
        let pending = state
            .entity_registry_action_state
            .as_mut()
            .and_then(|action| action.pending.as_mut())
            .expect("pending");
        pending.action_hash = [0x66; 32];
        pending.payload = EntityRegistryActionPayload::Cancel {
            cancelled_action_hash: [0x44; 32],
            cancelled_action_kind: 0,
        };
        let before = state.entity_registry_action_state.clone();
        let error = apply_entity_registry_receipt(
            &mut state,
            &JurisdictionEvent::EntityRegistryActionCancelled(EntityRegistryActionCancelledEvent {
                metadata: JEventMetadata::default(),
                entity_id: entity(0x11),
                action_nonce: BigInt::from(1),
                cancelled_action_hash: [0x44; 32],
                cancelled_action_kind: 0,
                cancel_hash: [0x55; 32],
            }),
        )
        .expect_err("wrong receipt must fail");
        assert!(error.to_string().contains("RECEIPT_MISMATCH"));
        assert_eq!(state.entity_registry_action_state, before);
    }

    fn sent_batch(nonce: u64, hash: [u8; 32]) -> crate::SentJBatch {
        crate::SentJBatch {
            batch: crate::JBatch::default(),
            batch_hash: hash,
            encoded_batch: vec![1, 2, 3],
            entity_nonce: nonce,
            first_submitted_at: 1,
            last_submitted_at: 2,
            submit_attempts: 1,
            fee_overrides: None,
            transaction_hash: None,
            last_failure: None,
            terminal_failure: None,
        }
    }

    #[test]
    fn hanko_batch_ack_matches_hash_and_nonce_then_queues_one_self_broadcast() {
        let mut state = EntityStateSlice::empty(entity(0x11).as_hex(), 77);
        let mut batch = crate::JBatch::default();
        batch
            .reserve_to_reserve
            .push(crate::j_batch::ReserveToReserve {
                receiving_entity: [0x22; 32],
                token_id: U256::one(),
                amount: U256::one(),
            });
        // Only the reveal asks for a send: nobody signed the transfer.
        batch.reveal_secrets.push(crate::j_batch::SecretReveal {
            transformer: [0x45; 20],
            secret: [0x46; 32],
        });
        state.j_batch_state = Some(crate::JBatchState {
            batch,
            sent_batch: Some(sent_batch(3, [0x44; 32])),
            auto_broadcast_draft: true,
            status: JBatchStatus::Sent,
            ..Default::default()
        });
        let event = HankoBatchProcessedEvent {
            metadata: JEventMetadata {
                block_number: Some(9),
                ..Default::default()
            },
            entity_id: entity(0x11),
            batch_hash: [0x44; 32],
            nonce: 3,
        };
        let mut outputs = Vec::new();
        let mut events = Vec::new();
        apply_hanko_batch_processed(&mut state, &event, &mut outputs, &mut events)
            .expect("batch ack");
        let batch = state.j_batch_state.expect("batch state");
        assert!(batch.sent_batch.is_none());
        assert_eq!(batch.entity_nonce, Some(3));
        assert_eq!(batch.status, JBatchStatus::Accumulating);
        assert_eq!(outputs.len(), 1);
        assert!(matches!(
            outputs[0].entity_txs.as_slice(),
            [LocalEntityOutputTx::Projected(tx)] if tx.kind == crate::EntityTxKind::JBroadcast
        ));
        assert_eq!(
            events,
            vec![EntityFrameEvent::Status {
                message: "✅ jBatch finalized (nonce 3) | Block 9".into()
            }]
        );
    }

    #[test]
    fn hanko_batch_different_hash_quarantines_pending_payload() {
        let mut state = EntityStateSlice::empty(entity(0x11).as_hex(), 77);
        state.j_batch_state = Some(crate::JBatchState {
            sent_batch: Some(sent_batch(3, [0x44; 32])),
            status: JBatchStatus::Sent,
            ..Default::default()
        });
        let event = HankoBatchProcessedEvent {
            metadata: JEventMetadata {
                block_number: Some(9),
                ..Default::default()
            },
            entity_id: entity(0x11),
            batch_hash: [0x55; 32],
            nonce: 3,
        };
        let mut outputs = Vec::new();
        let mut events = Vec::new();
        apply_hanko_batch_processed(&mut state, &event, &mut outputs, &mut events)
            .expect("mismatch is committed quarantine state");
        let batch = state.j_batch_state.expect("batch state");
        assert_eq!(batch.status, JBatchStatus::Failed);
        assert!(batch.sent_batch.unwrap().terminal_failure.is_some());
        assert!(outputs.is_empty());
        assert_eq!(events.len(), 1);
    }
}
