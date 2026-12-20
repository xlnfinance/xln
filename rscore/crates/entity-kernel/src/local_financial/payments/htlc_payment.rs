use std::collections::BTreeMap;

use num_bigint::BigInt;
use xln_rscore_engine::{AccountTx, HtlcDeliveryMode, HtlcHashlock, HtlcLockTx, TokenId};

use crate::paybook::PaybookChanges;
use crate::{
    DeterministicContext, EntityFrameEvent, EntityKernelError, EntityKernelOutput,
    EntityStateSlice, OriginatedHtlcDeliveryMode, PaybookEntry,
};

use super::types::{HtlcPaymentEntityTx, LocalAccountFinancialView};

const MAX_ENTITY_HTLC_NOTE_BYTES: usize = 256;

fn invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::local("htlcPayment", detail)
}

fn valid_hash(value: &str) -> bool {
    value.strip_prefix("0x").is_some_and(|payload| {
        payload.len() == 64
            && payload
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

fn validate_raw(tx: &HtlcPaymentEntityTx) -> Result<(), EntityKernelError> {
    let uint256_max = (BigInt::from(1) << 256_usize) - BigInt::from(1);
    if tx.amount <= BigInt::from(0) || tx.amount > uint256_max {
        return Err(invalid("HTLC_PAYMENT_AMOUNT_INVALID"));
    }
    if tx.max_sender_debit <= BigInt::from(0) || tx.max_sender_debit > uint256_max {
        return Err(invalid("HTLC_PAYMENT_MAX_SENDER_DEBIT_INVALID"));
    }
    if tx.max_sender_debit < tx.amount {
        return Err(invalid("HTLC_PAYMENT_MAX_SENDER_DEBIT_BELOW_AMOUNT"));
    }
    if tx.description.as_ref().is_some_and(|description| {
        description.trim() != description || description.len() > MAX_ENTITY_HTLC_NOTE_BYTES
    }) {
        return Err(invalid("HTLC_PAYMENT_DESCRIPTION_INVALID"));
    }
    if tx.hashlock.as_ref().is_some_and(|value| !valid_hash(value)) {
        return Err(invalid("HTLC_PAYMENT_HASHLOCK_INVALID"));
    }
    Ok(())
}

fn delivery_mode(value: OriginatedHtlcDeliveryMode) -> HtlcDeliveryMode {
    match value {
        OriginatedHtlcDeliveryMode::Instant => HtlcDeliveryMode::Instant,
        OriginatedHtlcDeliveryMode::Async => HtlcDeliveryMode::Async,
    }
}

fn require_capacity<'a>(
    tx_hash: &str,
    account_id: &str,
    token_id: TokenId,
    required: &BigInt,
    account_views: &'a BTreeMap<String, LocalAccountFinancialView>,
) -> Result<&'a LocalAccountFinancialView, EntityKernelError> {
    let view = account_views.get(account_id).ok_or_else(|| {
        invalid(format!(
            "HTLC_PAYMENT_OUTBOUND_ACCOUNT_UNAVAILABLE:{tx_hash}"
        ))
    })?;
    if !view.active {
        return Err(invalid(format!(
            "HTLC_PAYMENT_OUTBOUND_ACCOUNT_UNAVAILABLE:{tx_hash}"
        )));
    }
    if view.settlement_transition_pending {
        return Err(invalid(format!(
            "HTLC_PAYMENT_OUTBOUND_CAPACITY_INSUFFICIENT:{tx_hash}"
        )));
    }
    let owner_is_left = view.owner_side == xln_rscore_engine::Side::Left;
    let mut staged_debit = BigInt::from(0);
    for tx in &view.staged {
        match tx {
            AccountTx::SettleTransition { .. } => {
                return Err(invalid(format!(
                    "HTLC_PAYMENT_OUTBOUND_CAPACITY_INSUFFICIENT:{tx_hash}"
                )));
            }
            AccountTx::HtlcLock(lock) if lock.token_id == token_id => {
                staged_debit += &lock.amount;
            }
            AccountTx::DirectPayment {
                token_id: tx_token,
                amount,
                ..
            }
            | AccountTx::LendingFund {
                token_id: tx_token,
                amount,
                ..
            }
            | AccountTx::LendingDisburse {
                token_id: tx_token,
                amount,
                ..
            }
            | AccountTx::LendingRepay {
                token_id: tx_token,
                amount,
                ..
            }
            | AccountTx::LendingClosePayout {
                token_id: tx_token,
                amount,
                ..
            } if *tx_token == token_id => {
                staged_debit += amount;
            }
            AccountTx::RequestCollateral {
                token_id: tx_token,
                fee_amount,
                ..
            } if *tx_token == token_id => {
                staged_debit += fee_amount;
            }
            AccountTx::SwapOffer {
                give_token_id,
                give_amount,
                cross_jurisdiction,
                ..
            } if cross_jurisdiction.is_none() && *give_token_id == u32::from(token_id.get()) => {
                staged_debit += give_amount;
            }
            AccountTx::SwapResolve {
                offer_id,
                fill_ratio,
                execution_want_amount,
                ..
            } => {
                if *fill_ratio == 0 {
                    continue;
                }
                let Some(offer) = view.swap_offers.get(offer_id) else {
                    return Err(invalid(format!(
                        "HTLC_PAYMENT_OUTBOUND_CAPACITY_INSUFFICIENT:{tx_hash}"
                    )));
                };
                let Some(want) = execution_want_amount.as_ref() else {
                    return Err(invalid(format!(
                        "HTLC_PAYMENT_OUTBOUND_CAPACITY_INSUFFICIENT:{tx_hash}"
                    )));
                };
                if offer.want_token_id == u32::from(token_id.get()) {
                    staged_debit += want;
                }
            }
            AccountTx::CrossPullLock { data } => {
                if let (
                    Some(xln_rscore_protocol::CanonicalValue::Number(raw_token)),
                    Some(xln_rscore_protocol::CanonicalValue::BigInt(raw_amount)),
                ) = (data.field("tokenId"), data.field("amount"))
                    && raw_token.as_str().parse::<u32>().ok() == Some(u32::from(token_id.get()))
                    && (raw_amount.sign() == num_bigint::Sign::Minus) == owner_is_left
                {
                    staged_debit += BigInt::from(raw_amount.magnitude().clone());
                }
            }
            _ => {}
        }
    }
    let uncommitted = view
        .queued_debits
        .get(&token_id)
        .cloned()
        .unwrap_or_default()
        + staged_debit;
    if view
        .owner_out_capacity
        .get(&token_id)
        .is_none_or(|available| available - &uncommitted < *required)
    {
        return Err(invalid(format!(
            "HTLC_PAYMENT_OUTBOUND_CAPACITY_INSUFFICIENT:{tx_hash}"
        )));
    }
    Ok(view)
}

#[expect(
    clippy::too_many_arguments,
    reason = "the payment transition keeps routing authority and output sinks explicit"
)]
pub(super) fn apply_htlc_payment(
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    tx: HtlcPaymentEntityTx,
    context: &DeterministicContext,
    account_views: &BTreeMap<String, LocalAccountFinancialView>,
    account_txs: &mut Vec<(String, AccountTx)>,
    outputs: &mut Vec<EntityKernelOutput>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    validate_raw(&tx)?;
    let prepared = context.originated_htlcs.get(&tx.tx_hash).ok_or_else(|| {
        invalid(format!(
            "HTLC_PAYMENT_PREPARED_CONTEXT_REQUIRED:{}",
            tx.tx_hash
        ))
    })?;
    if prepared.target_entity_id != tx.target_entity_id
        || prepared.token_id != tx.token_id.get()
        || prepared.recipient_amount != tx.amount
        || prepared.max_sender_debit != tx.max_sender_debit
        || prepared.delivery_mode != tx.delivery_mode
        || tx
            .started_at_ms
            .is_some_and(|value| prepared.started_at_ms != value)
    {
        return Err(invalid(format!(
            "HTLC_PAYMENT_PREPARED_CONTEXT_MISMATCH:{}",
            tx.tx_hash
        )));
    }
    if tx
        .hashlock
        .as_ref()
        .is_some_and(|value| value != &prepared.hashlock)
        || (!tx.route.is_empty() && tx.route != prepared.route)
        || tx.description.as_deref().unwrap_or("") != prepared.description
        || prepared.route.first() != Some(&state.entity_id)
        || prepared.route.last() != Some(&prepared.target_entity_id)
        || prepared.route.get(1) != Some(&prepared.next_hop_entity_id)
        || prepared.started_at_ms != state.timestamp
        || prepared.total_fee != &prepared.sender_lock_amount - &prepared.recipient_amount
        || prepared.sender_lock_amount > prepared.max_sender_debit
    {
        return Err(invalid(format!(
            "HTLC_PAYMENT_PREPARED_CONTEXT_MISMATCH:{}",
            tx.tx_hash
        )));
    }
    if paybook.entry(state, &prepared.hashlock)?.is_some() {
        return Err(invalid(format!(
            "HTLC_PAYMENT_HASHLOCK_ALREADY_ACTIVE:{}",
            prepared.hashlock
        )));
    }
    require_capacity(
        &tx.tx_hash,
        &prepared.next_hop_entity_id,
        tx.token_id,
        &prepared.sender_lock_amount,
        account_views,
    )?;
    let hashlock = HtlcHashlock::parse(&prepared.hashlock)
        .map_err(|_| invalid("HTLC_PAYMENT_HASHLOCK_INVALID"))?;

    paybook.put(PaybookEntry {
        hashlock: prepared.hashlock.clone(),
        description: (!prepared.description.is_empty()).then(|| prepared.description.clone()),
        token_id: Some(prepared.token_id),
        amount: Some(prepared.recipient_amount.clone()),
        started_at_ms: Some(prepared.started_at_ms),
        originated: true,
        inbound_entity: None,
        outbound_entity: Some(prepared.next_hop_entity_id.clone()),
        inbound_settled: false,
        outbound_settled: false,
        secret: None,
        secret_ack_pending: false,
        secret_ack_started_at: None,
        secret_ack_deadline_at: None,
        revealed_on_chain: false,
        pending_fee: None,
        created_timestamp: state.timestamp,
    })?;
    outputs.push(EntityKernelOutput::HtlcInitiated {
        entity_id: state.entity_id.clone(),
        from_entity: state.entity_id.clone(),
        to_entity: prepared.target_entity_id.clone(),
        token_id: prepared.token_id,
        amount: prepared.recipient_amount.clone(),
        sender_amount: prepared.sender_lock_amount.clone(),
        fee: prepared.total_fee.clone(),
        hashlock: prepared.hashlock.clone(),
        lock_id: prepared.hashlock.clone(),
        route: prepared.route.clone(),
        description: (!prepared.description.is_empty()).then(|| prepared.description.clone()),
        started_at_ms: prepared.started_at_ms,
    });
    account_txs.push((
        prepared.next_hop_entity_id.clone(),
        AccountTx::HtlcLock(HtlcLockTx {
            lock_id: prepared.hashlock.clone(),
            hashlock,
            timelock: prepared.timelock.clone(),
            reveal_before_height: prepared.reveal_before_height,
            amount: prepared.sender_lock_amount.clone(),
            token_id: tx.token_id,
            delivery_mode: Some(delivery_mode(prepared.delivery_mode)),
            envelope: Some(prepared.envelope.clone()),
        }),
    ));
    events.push(EntityFrameEvent::Status {
        message: format!(
            "🔒 HTLC: Recipient {}, sender lock {} (fee {}) to {} via {} hops",
            prepared.recipient_amount,
            prepared.sender_lock_amount,
            prepared.total_fee,
            &prepared.target_entity_id[prepared.target_entity_id.len() - 4..],
            prepared.route.len() - 1,
        ),
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::PreparedOriginatedHtlcPayment;
    use xln_rscore_engine::OpaqueHtlcCiphertext;

    fn entity(byte: &str) -> String {
        format!("0x{}", byte.repeat(32))
    }

    #[test]
    fn originated_context_becomes_one_lock_and_exact_entity_effect() {
        let owner = entity("11");
        let next = entity("22");
        let target = entity("33");
        let tx_hash = entity("aa");
        let hashlock = entity("bb");
        let token_id = TokenId::new(1).expect("token");
        let envelope = OpaqueHtlcCiphertext::from_packed(vec![0x44; 48]).expect("envelope");
        let prepared = PreparedOriginatedHtlcPayment {
            tx_hash: tx_hash.clone(),
            target_entity_id: target.clone(),
            token_id: 1,
            recipient_amount: BigInt::from(100),
            route: vec![owner.clone(), next.clone(), target.clone()],
            description: "note".into(),
            delivery_mode: OriginatedHtlcDeliveryMode::Instant,
            started_at_ms: 1_000,
            hashlock: hashlock.clone(),
            sender_lock_amount: BigInt::from(110),
            max_sender_debit: BigInt::from(120),
            total_fee: BigInt::from(10),
            timelock: BigInt::from(2_000),
            reveal_before_height: 50,
            next_hop_entity_id: next.clone(),
            envelope,
        };
        let mut context = DeterministicContext::hlt_default();
        context.originated_htlcs.insert(tx_hash.clone(), prepared);
        let views = BTreeMap::from([(
            next.clone(),
            LocalAccountFinancialView {
                dispute_config: xln_rscore_engine::AccountDisputeConfig::new(10, 10).unwrap(),
                lending: Default::default(),
                active: true,
                owner_side: xln_rscore_engine::Side::Left,
                owner_out_capacity: BTreeMap::from([(token_id, BigInt::from(1_000))]),
                owner_peer_credit_limit: BTreeMap::new(),
                settlement_workspace: None,
                settlement_transition_pending: false,
                settlement_auto_approvable: None,
                queued_debits: Default::default(),
                settlement_execution: Err("SETTLEMENT_WORKSPACE_MISSING".into()),
                rebalance_active_quote: None,
                submitted_rebalance_tokens: Vec::new(),
                htlc_locks: BTreeMap::new(),
                pending_htlc_lock_ids: Default::default(),
                pulls: BTreeMap::new(),
                swap_offers: BTreeMap::new(),
                pending_cross_pull_close_ids: Default::default(),
                outstanding_txs: 0,
                staged: Vec::new(),
                pull_preflights: Vec::new(),
                delta_token_ids: Vec::new(),
                dispute: None,
            },
        )]);
        let mut state = EntityStateSlice::empty(owner.clone(), 1_000);
        state.known_accounts.insert(next.clone());
        let mut account_txs = Vec::new();
        let mut outputs = Vec::new();
        let mut events = Vec::new();
        let mut paybook = PaybookChanges::default();
        let tx = HtlcPaymentEntityTx {
            target_entity_id: target.clone(),
            token_id,
            amount: BigInt::from(100),
            max_sender_debit: BigInt::from(120),
            route: vec![owner.clone(), next.clone(), target.clone()],
            description: Some("note".into()),
            delivery_mode: OriginatedHtlcDeliveryMode::Instant,
            started_at_ms: Some(1_000),
            hashlock: Some(hashlock.clone()),
            tx_hash,
        };
        // A successful WAL context excludes a rejected raw payment. Replay
        // must reject only that payment, then still execute the good sibling.
        // This is not permission to accept a present but conflicting origin.
        let mut rejected = tx.clone();
        rejected.tx_hash = entity("cc");
        let missing = apply_htlc_payment(
            &mut state,
            &mut paybook,
            rejected,
            &context,
            &views,
            &mut account_txs,
            &mut outputs,
            &mut events,
        )
        .expect_err("omitted rejected raw origin")
        .into_user_reject();
        assert!(
            matches!(missing, EntityKernelError::RejectedEntityTx { kind: "htlcPayment", detail }
            if detail.starts_with("HTLC_PAYMENT_PREPARED_CONTEXT_REQUIRED:"))
        );
        let mut conflicting = tx.clone();
        conflicting.amount = BigInt::from(99);
        let mismatch = apply_htlc_payment(
            &mut state,
            &mut paybook,
            conflicting,
            &context,
            &views,
            &mut account_txs,
            &mut outputs,
            &mut events,
        )
        .expect_err("conflicting persisted origin")
        .into_user_reject();
        assert!(
            matches!(mismatch, EntityKernelError::InvalidLocalEntityTx { kind: "htlcPayment", detail }
            if detail.starts_with("HTLC_PAYMENT_PREPARED_CONTEXT_MISMATCH:"))
        );
        assert!(account_txs.is_empty());
        assert!(outputs.is_empty());
        assert!(events.is_empty());
        apply_htlc_payment(
            &mut state,
            &mut paybook,
            tx.clone(),
            &context,
            &views,
            &mut account_txs,
            &mut outputs,
            &mut events,
        )
        .expect("originated payment");
        let duplicate = apply_htlc_payment(
            &mut state,
            &mut paybook,
            tx,
            &context,
            &views,
            &mut account_txs,
            &mut outputs,
            &mut events,
        )
        .expect_err("pending hashlock is visible before radix commit");
        assert!(
            duplicate
                .to_string()
                .contains("HTLC_PAYMENT_HASHLOCK_ALREADY_ACTIVE")
        );
        paybook
            .commit_sequential(&mut state)
            .expect("commit paybook");
        assert!(
            state
                .paybook
                .entry(&hashlock)
                .expect("paybook lookup")
                .is_some()
        );
        assert!(matches!(
            account_txs.as_slice(),
            [(account_id, AccountTx::HtlcLock(lock))]
                if account_id == &next
                    && lock.lock_id == hashlock
                    && lock.amount == BigInt::from(110)
        ));
        assert_eq!(
            outputs,
            vec![EntityKernelOutput::HtlcInitiated {
                entity_id: owner.clone(),
                from_entity: owner,
                to_entity: target,
                token_id: 1,
                amount: BigInt::from(100),
                sender_amount: BigInt::from(110),
                fee: BigInt::from(10),
                hashlock: hashlock.clone(),
                lock_id: hashlock,
                route: vec![entity("11"), next, entity("33")],
                description: Some("note".into()),
                started_at_ms: 1_000,
            }]
        );
        assert_eq!(events.len(), 1);
    }
}
