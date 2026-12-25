use num_bigint::BigInt;
use xln_rscore_engine::{AccountTx, DeliveryMode, HtlcResolveOutcome, HtlcResolveTx};

use crate::{EntityFrameEvent, EntityKernelError, EntityStateSlice};

use super::types::DirectPaymentEntityTx;

const MAX_ROUTE_HOPS: usize = 100;

pub(super) const ACCOUNT_IN_DISPUTE: &str = "account_in_dispute";

/// How a payment that sat in an Account queue ended.
pub(crate) fn payment_failed(
    entity_id: &str,
    tx: &AccountTx,
    reason: &str,
) -> Option<crate::EntityKernelOutput> {
    let AccountTx::DirectPayment {
        token_id,
        amount,
        forward_amount,
        route,
        to_entity_id,
        ..
    } = tx
    else {
        return None;
    };
    Some(crate::EntityKernelOutput::PaymentFailed {
        entity_id: entity_id.to_string(),
        target_entity_id: route.last().unwrap_or(to_entity_id).clone(),
        token_id: token_id.get(),
        amount: forward_amount.as_ref().unwrap_or(amount).clone(),
        reason: reason.into(),
    })
}

/// A freeze drops these payments, and none of them ever left. The payer of a forwarded one gets its
/// money back at once.
/// Parity target: `endWorkDroppedByFreeze` (core/entity/tx/processing/committed-outcomes.ts).
pub(crate) fn end_payments_dropped_by_freeze<'a>(
    state: &mut EntityStateSlice,
    paybook: &mut crate::paybook::PaybookChanges,
    queued: impl IntoIterator<Item = &'a AccountTx>,
    outputs: &mut Vec<crate::EntityKernelOutput>,
    account_txs: &mut Vec<(String, AccountTx)>,
) -> Result<(), EntityKernelError> {
    for tx in queued {
        let AccountTx::HtlcLock(lock) = tx else {
            if !tx.is_held_trusted_forward() {
                outputs.extend(payment_failed(&state.entity_id, tx, ACCOUNT_IN_DISPUTE));
            }
            continue;
        };
        let Some(entry) = crate::paybook::terminate_route_in_frame(state, paybook, &lock.lock_id)?
        else {
            continue;
        };
        if let Some(payer) = entry.inbound_entity {
            let reason = Some(format!("forward_failed:{ACCOUNT_IN_DISPUTE}"));
            account_txs.push((
                payer,
                AccountTx::HtlcResolve(HtlcResolveTx {
                    lock_id: entry.hashlock,
                    outcome: HtlcResolveOutcome::Error { reason },
                }),
            ));
        } else {
            outputs.push(crate::EntityKernelOutput::HtlcFailed {
                entity_id: state.entity_id.clone(),
                lock_id: Some(entry.hashlock.clone()),
                hashlock: entry.hashlock,
                reason: ACCOUNT_IN_DISPUTE.into(),
                description: entry.description,
            });
        }
    }
    Ok(())
}

#[expect(
    clippy::too_many_arguments,
    reason = "direct payment keeps paybook overlay and output sinks explicit"
)]
pub(super) fn apply_direct_payment(
    state: &EntityStateSlice,
    paybook: &crate::paybook::PaybookChanges,
    tx: DirectPaymentEntityTx,
    account_views: &std::collections::BTreeMap<String, super::types::LocalAccountFinancialView>,
    outputs: &mut Vec<crate::EntityKernelOutput>,
    account_txs: &mut Vec<(String, AccountTx)>,
    events: &mut Vec<EntityFrameEvent>,
    wake_targets: &mut Vec<String>,
    atomic_command: bool,
) -> Result<(), EntityKernelError> {
    if tx.route.is_empty() || tx.route.len() > MAX_ROUTE_HOPS {
        return Err(EntityKernelError::local("directPayment", "ROUTE"));
    }
    if tx.route.first() != Some(&state.entity_id) || tx.route.last() != Some(&tx.target_entity_id) {
        return Err(EntityKernelError::local("directPayment", "ROUTE_BINDING"));
    }
    if tx.amount < BigInt::from(1) || tx.amount.bits() > 256 {
        if atomic_command {
            return Err(EntityKernelError::local(
                "directPayment",
                "AMOUNT_OUT_OF_BOUNDS",
            ));
        }
        events.push(EntityFrameEvent::Status {
            message: "❌ Payment failed: amount out of bounds".into(),
        });
        return Ok(());
    }
    let debit = tx
        .debit()
        .ok_or_else(|| EntityKernelError::local("directPayment", "SENDER_AMOUNT"))?
        .clone();
    match tx.delivery_mode {
        DeliveryMode::Direct if tx.trusted_gateway_entity_id.is_some() || tx.route.len() != 2 => {
            return Err(EntityKernelError::local("directPayment", "DIRECT_ROUTE"));
        }
        DeliveryMode::Trusted => {
            let gateway = tx
                .route
                .get(1)
                .ok_or_else(|| EntityKernelError::local("directPayment", "GATEWAY"))?;
            if tx.route.len() != 3
                || tx.trusted_gateway_entity_id.as_ref() != Some(gateway)
                || gateway == &state.entity_id
                || gateway == &tx.target_entity_id
            {
                return Err(EntityKernelError::local("directPayment", "GATEWAY"));
            }
        }
        DeliveryMode::Direct => {}
    }
    if tx.route.len() == 1 {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "💰 Received payment of {} (token {})",
                tx.amount,
                tx.token_id.get()
            ),
        });
        return Ok(());
    }
    let next_hop = tx.route[1].clone();
    if !state.known_accounts.contains(&next_hop) {
        return Err(EntityKernelError::local(
            "directPayment",
            "NEXT_HOP_ACCOUNT_MISSING",
        ));
    }
    let view = account_views
        .get(&next_hop)
        .ok_or_else(|| EntityKernelError::local("directPayment", "ACCOUNT_VIEW_MISSING"))?;
    let failed = |reason: &str| crate::EntityKernelOutput::PaymentFailed {
        entity_id: state.entity_id.clone(),
        target_entity_id: tx.target_entity_id.clone(),
        token_id: tx.token_id.get(),
        amount: tx.amount.clone(),
        reason: reason.into(),
    };
    // Refused, it would take the dispute of the same command along.
    if !view.active {
        outputs.push(failed(ACCOUNT_IN_DISPUTE));
        return Ok(());
    }
    let available = crate::paybook::committed_available_outbound_capacity(
        state,
        Some(paybook),
        &next_hop,
        tx.token_id,
        view,
        account_txs,
    );
    if available < debit {
        if atomic_command {
            return Err(EntityKernelError::local(
                "directPayment",
                "OUTBOUND_CAPACITY_INSUFFICIENT",
            ));
        }
        outputs.push(failed("insufficient_capacity"));
        return Ok(());
    }
    let description = Some(match tx.description {
        Some(value) if !value.is_empty() => value,
        _ => format!("Payment to {}", tx.target_entity_id),
    });
    account_txs.push((
        next_hop.clone(),
        AccountTx::DirectPayment {
            token_id: tx.token_id,
            amount: debit,
            forward_amount: (tx.delivery_mode == DeliveryMode::Trusted).then(|| tx.amount.clone()),
            route: tx.route[1..].to_vec(),
            description,
            from_entity_id: state.entity_id.clone(),
            to_entity_id: next_hop,
            delivery_mode: tx.delivery_mode,
            trusted_gateway_entity_id: tx.trusted_gateway_entity_id,
        },
    ));
    events.push(EntityFrameEvent::Status {
        message: format!(
            "💸 Sending {} (token {}) to {} via {} hops",
            tx.amount,
            tx.token_id.get(),
            tx.target_entity_id,
            tx.route.len() - 1
        ),
    });
    wake_targets.push(state.entity_id.clone());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_financial::test_fixtures::account_view;

    fn entity(byte: &str) -> String {
        format!("0x{}", byte.repeat(32))
    }

    fn capacity_views(
        peer: &str,
    ) -> std::collections::BTreeMap<String, super::super::types::LocalAccountFinancialView> {
        use std::collections::BTreeMap;
        BTreeMap::from([(
            peer.into(),
            super::super::types::LocalAccountFinancialView {
                owner_out_capacity: BTreeMap::from([(
                    xln_rscore_engine::TokenId::new(1).unwrap(),
                    BigInt::from(1) << 256_usize,
                )]),
                settlement_execution: Err("unused".into()),
                ..account_view()
            },
        )])
    }

    #[test]
    fn fixpay_9_no_capacity_reports_failure_without_account_admission() {
        use crate::local_financial::{LocalAccountFinancialView, apply_local_entity_financial_txs};
        use crate::{DeterministicContext, LocalEntityFinancialTx};
        use std::collections::BTreeMap;
        let owner = entity("11");
        let peer = entity("22");
        let mut state = EntityStateSlice::empty(owner.clone(), 100);
        state.known_accounts.insert(peer.clone());
        let view = LocalAccountFinancialView {
            owner_out_capacity: BTreeMap::from([(
                xln_rscore_engine::TokenId::new(1).unwrap(),
                0.into(),
            )]),
            settlement_execution: Err("unused".into()),
            ..account_view()
        };
        let result = apply_local_entity_financial_txs(
            &mut state,
            &mut crate::paybook::PaybookChanges::default(),
            vec![LocalEntityFinancialTx::DirectPayment(
                DirectPaymentEntityTx {
                    target_entity_id: peer.clone(),
                    token_id: xln_rscore_engine::TokenId::new(1).unwrap(),
                    amount: BigInt::from(10_u8).pow(31),
                    sender_amount: None,
                    route: vec![owner.clone(), peer.clone()],
                    description: None,
                    delivery_mode: DeliveryMode::Direct,
                    trusted_gateway_entity_id: None,
                },
            )],
            &DeterministicContext::hlt_default(),
            &BTreeMap::from([(peer.clone(), view)]),
            None,
            &crate::EntityTokenUsdAnchors::empty(),
            None,
        )
        .unwrap();
        assert!(result.account_txs.is_empty());
        assert_eq!(
            result.outputs,
            vec![crate::EntityKernelOutput::PaymentFailed {
                entity_id: owner,
                target_entity_id: peer,
                token_id: 1,
                amount: BigInt::from(10_u8).pow(31),
                reason: "insufficient_capacity".into(),
            }]
        );
    }

    #[test]
    fn empty_description_uses_the_exact_ts_default_and_emits_one_self_wake() {
        let owner = entity("11");
        let peer = entity("22");
        let mut state = EntityStateSlice::empty(owner.clone(), 100);
        state.known_accounts.insert(peer.clone());
        let mut account_txs = Vec::new();
        let mut events = Vec::new();
        let mut wakes = Vec::new();
        apply_direct_payment(
            &state,
            &crate::paybook::PaybookChanges::default(),
            DirectPaymentEntityTx {
                target_entity_id: peer.clone(),
                token_id: xln_rscore_engine::TokenId::new(1).expect("token"),
                amount: BigInt::from(7),
                sender_amount: None,
                route: vec![owner.clone(), peer.clone()],
                description: Some(String::new()),
                delivery_mode: DeliveryMode::Direct,
                trusted_gateway_entity_id: None,
            },
            &capacity_views(&peer),
            &mut Vec::new(),
            &mut account_txs,
            &mut events,
            &mut wakes,
            false,
        )
        .expect("direct payment");
        assert_eq!(wakes, vec![owner.clone()]);
        assert!(matches!(
            account_txs.as_slice(),
            [(account_id, AccountTx::DirectPayment { description, .. })]
                if account_id == &peer
                    && description.as_deref() == Some(format!("Payment to {peer}").as_str())
        ));
    }

    #[test]
    fn direct_payment_accepts_old_cap_plus_one_and_rejects_uint256_overflow_before_admission() {
        let owner = entity("11");
        let peer = entity("22");
        let mut state = EntityStateSlice::empty(owner.clone(), 100);
        state.known_accounts.insert(peer.clone());
        for (amount, accepted) in [
            (BigInt::from(1) << 128_usize, true),
            (BigInt::from(1) << 256_usize, false),
        ] {
            let mut account_txs = Vec::new();
            let mut events = Vec::new();
            let mut wakes = Vec::new();
            apply_direct_payment(
                &state,
                &crate::paybook::PaybookChanges::default(),
                DirectPaymentEntityTx {
                    target_entity_id: peer.clone(),
                    token_id: xln_rscore_engine::TokenId::new(1).expect("token"),
                    amount: amount.clone(),
                    sender_amount: None,
                    route: vec![owner.clone(), peer.clone()],
                    description: None,
                    delivery_mode: DeliveryMode::Direct,
                    trusted_gateway_entity_id: None,
                },
                &capacity_views(&peer),
                &mut Vec::new(),
                &mut account_txs,
                &mut events,
                &mut wakes,
                false,
            )
            .expect("direct payment numeric admission");
            assert_eq!(account_txs.len(), usize::from(accepted));
            assert_eq!(wakes.len(), usize::from(accepted));
            if accepted {
                assert!(matches!(&account_txs[0].1,
                    AccountTx::DirectPayment { amount: admitted, .. } if admitted == &amount));
            } else {
                assert_eq!(
                    events,
                    vec![EntityFrameEvent::Status {
                        message: "❌ Payment failed: amount out of bounds".into(),
                    }]
                );
            }
        }
    }

    #[test]
    fn unacked_originated_paybook_obligation_blocks_over_capacity_direct_payment() {
        use std::collections::BTreeMap;
        use xln_rscore_engine::{HtlcHashlock, HtlcLock, Side, TokenId};

        let owner = entity("11");
        let peer = entity("22");
        let hashlock = entity("ab");
        let token_id = TokenId::new(1).expect("token");
        let mut state = EntityStateSlice::empty(owner.clone(), 100);
        state.known_accounts.insert(peer.clone());

        let mut paybook = crate::paybook::PaybookChanges::default();
        paybook
            .put(crate::PaybookEntry {
                hashlock: hashlock.clone(),
                description: None,
                token_id: Some(1),
                amount: Some(BigInt::from(60)),
                sender_lock_amount: Some(BigInt::from(70)),
                started_at_ms: Some(100),
                originated: true,
                inbound_entity: None,
                outbound_entity: Some(peer.clone()),
                inbound_settled: false,
                outbound_settled: false,
                secret: None,
                secret_ack_pending: false,
                secret_ack_started_at: None,
                secret_ack_deadline_at: None,
                revealed_on_chain: false,
                pending_fee: None,
                created_timestamp: 100,
            })
            .expect("put paybook");

        let make_tx = |amount: u64| DirectPaymentEntityTx {
            target_entity_id: peer.clone(),
            token_id,
            amount: BigInt::from(amount),
            sender_amount: None,
            route: vec![owner.clone(), peer.clone()],
            description: None,
            delivery_mode: DeliveryMode::Direct,
            trusted_gateway_entity_id: None,
        };
        let base_view = super::super::types::LocalAccountFinancialView {
            owner_side: Side::Left,
            owner_out_capacity: BTreeMap::from([(token_id, BigInt::from(100))]),
            settlement_execution: Err("unused".into()),
            ..account_view()
        };

        // 100 - 70 (sender_lock_amount) = 30 available -> 31 must fail without queueing.
        let mut outputs = Vec::new();
        let mut account_txs = Vec::new();
        let mut events = Vec::new();
        let mut wakes = Vec::new();
        apply_direct_payment(
            &state,
            &paybook,
            make_tx(31),
            &BTreeMap::from([(peer.clone(), base_view.clone())]),
            &mut outputs,
            &mut account_txs,
            &mut events,
            &mut wakes,
            false,
        )
        .expect("over-capacity payment");
        assert!(account_txs.is_empty());
        assert_eq!(
            outputs,
            vec![crate::EntityKernelOutput::PaymentFailed {
                entity_id: owner.clone(),
                target_entity_id: peer.clone(),
                token_id: 1,
                amount: BigInt::from(31),
                reason: "insufficient_capacity".into(),
            }]
        );

        // Once the outbound lock is committed on the Account, it is NOT double-counted.
        let mut committed_view = base_view.clone();
        committed_view.htlc_locks.insert(
            hashlock.clone(),
            HtlcLock::restore(
                hashlock.clone(),
                HtlcHashlock::parse(&hashlock).expect("hashlock"),
                BigInt::from(10_000),
                100,
                BigInt::from(70),
                token_id,
                Side::Left,
                1,
                100,
                None,
            )
            .expect("lock"),
        );
        let mut outputs = Vec::new();
        let mut account_txs = Vec::new();
        let mut events = Vec::new();
        let mut wakes = Vec::new();
        apply_direct_payment(
            &state,
            &paybook,
            make_tx(80),
            &BTreeMap::from([(peer.clone(), committed_view.clone())]),
            &mut outputs,
            &mut account_txs,
            &mut events,
            &mut wakes,
            false,
        )
        .expect("committed lock payment");
        assert!(outputs.is_empty());
        assert_eq!(account_txs.len(), 1);

        // Same-frame earlier DirectPayment in account_txs leaves 100 - 80 = 20 -> 21 fails.
        let mut outputs = Vec::new();
        let mut events = Vec::new();
        let mut wakes = Vec::new();
        apply_direct_payment(
            &state,
            &paybook,
            make_tx(21),
            &BTreeMap::from([(peer.clone(), committed_view)]),
            &mut outputs,
            &mut account_txs,
            &mut events,
            &mut wakes,
            false,
        )
        .expect("second payment after earlier direct debit");
        assert_eq!(account_txs.len(), 1);
        assert_eq!(outputs.len(), 1);
    }

    #[test]
    fn atomic_command_direct_payment_rejects_capacity_and_bounds_instead_of_emitting_failure() {
        use std::collections::BTreeMap;
        use xln_rscore_engine::TokenId;

        let owner = entity("11");
        let peer = entity("22");
        let token_id = TokenId::new(1).expect("token");
        let mut state = EntityStateSlice::empty(owner.clone(), 100);
        state.known_accounts.insert(peer.clone());
        let view = super::super::types::LocalAccountFinancialView {
            owner_out_capacity: BTreeMap::from([(token_id, BigInt::from(10))]),
            settlement_execution: Err("unused".into()),
            ..account_view()
        };
        let views = BTreeMap::from([(peer.clone(), view)]);
        let make_tx = |amount: u64| DirectPaymentEntityTx {
            target_entity_id: peer.clone(),
            token_id,
            amount: BigInt::from(amount),
            sender_amount: None,
            route: vec![owner.clone(), peer.clone()],
            description: None,
            delivery_mode: DeliveryMode::Direct,
            trusted_gateway_entity_id: None,
        };

        let mut outputs = Vec::new();
        let mut account_txs = Vec::new();
        let mut events = Vec::new();
        let mut wakes = Vec::new();
        apply_direct_payment(
            &state,
            &crate::paybook::PaybookChanges::default(),
            make_tx(11),
            &views,
            &mut outputs,
            &mut account_txs,
            &mut events,
            &mut wakes,
            false,
        )
        .expect("non-atomic over-capacity emits PaymentFailed");
        assert!(account_txs.is_empty());
        assert_eq!(
            outputs,
            vec![crate::EntityKernelOutput::PaymentFailed {
                entity_id: owner.clone(),
                target_entity_id: peer.clone(),
                token_id: 1,
                amount: BigInt::from(11),
                reason: "insufficient_capacity".into(),
            }]
        );

        let mut outputs = Vec::new();
        let mut account_txs = Vec::new();
        let mut events = Vec::new();
        let mut wakes = Vec::new();
        let capacity_err = apply_direct_payment(
            &state,
            &crate::paybook::PaybookChanges::default(),
            make_tx(11),
            &views,
            &mut outputs,
            &mut account_txs,
            &mut events,
            &mut wakes,
            true,
        )
        .expect_err("atomic over-capacity must reject");
        assert_eq!(
            capacity_err,
            EntityKernelError::local("directPayment", "OUTBOUND_CAPACITY_INSUFFICIENT")
        );
        assert!(outputs.is_empty());
        assert!(account_txs.is_empty());

        let mut outputs = Vec::new();
        let mut account_txs = Vec::new();
        let mut events = Vec::new();
        let mut wakes = Vec::new();
        let bounds_err = apply_direct_payment(
            &state,
            &crate::paybook::PaybookChanges::default(),
            make_tx(0),
            &views,
            &mut outputs,
            &mut account_txs,
            &mut events,
            &mut wakes,
            true,
        )
        .expect_err("atomic zero amount must reject");
        assert_eq!(
            bounds_err,
            EntityKernelError::local("directPayment", "AMOUNT_OUT_OF_BOUNDS")
        );
        assert!(outputs.is_empty());
        assert!(events.is_empty());
    }
}
