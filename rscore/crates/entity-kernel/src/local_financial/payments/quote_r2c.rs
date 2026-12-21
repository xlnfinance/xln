use num_bigint::BigInt;
use xln_rscore_engine::{AccountTx, DeliveryMode, TokenId};
use xln_rscore_protocol::{CanonicalValue, hex_util::encode_hex_prefixed as hex};

use crate::{EntityFrameEvent, EntityKernelError, EntityStateSlice};

use super::types::{AccountEnvelopeMutation, LocalAccountFinancialView, QuoteBackedR2cEntityTx};

const QUOTE_EXPIRY_MS: u64 = 300_000;

fn invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::local("r2c", detail.into())
}

fn object(value: &CanonicalValue) -> Result<&[(String, CanonicalValue)], EntityKernelError> {
    match value {
        CanonicalValue::Object(fields) => Ok(fields),
        _ => Err(invalid("REBALANCE_QUOTE_OBJECT")),
    }
}

fn field<'a>(
    fields: &'a [(String, CanonicalValue)],
    name: &str,
) -> Result<&'a CanonicalValue, EntityKernelError> {
    fields
        .iter()
        .find_map(|(key, value)| (key == name).then_some(value))
        .ok_or_else(|| invalid(format!("REBALANCE_QUOTE_FIELD_MISSING:{name}")))
}

fn number(fields: &[(String, CanonicalValue)], name: &str) -> Result<u64, EntityKernelError> {
    let CanonicalValue::Number(value) = field(fields, name)? else {
        return Err(invalid(format!("REBALANCE_QUOTE_NUMBER:{name}")));
    };
    value
        .as_str()
        .parse::<u64>()
        .ok()
        .filter(|value| *value <= 9_007_199_254_740_991)
        .ok_or_else(|| invalid(format!("REBALANCE_QUOTE_NUMBER:{name}")))
}

fn bigint(fields: &[(String, CanonicalValue)], name: &str) -> Result<BigInt, EntityKernelError> {
    match field(fields, name)? {
        CanonicalValue::BigInt(value) => Ok(value.clone()),
        _ => Err(invalid(format!("REBALANCE_QUOTE_BIGINT:{name}"))),
    }
}

fn boolean(fields: &[(String, CanonicalValue)], name: &str) -> Result<bool, EntityKernelError> {
    match field(fields, name)? {
        CanonicalValue::Bool(value) => Ok(*value),
        _ => Err(invalid(format!("REBALANCE_QUOTE_BOOL:{name}"))),
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn apply(
    state: &mut EntityStateSlice,
    tx: QuoteBackedR2cEntityTx,
    account_views: &std::collections::BTreeMap<String, LocalAccountFinancialView>,
    account_txs: &mut Vec<(String, AccountTx)>,
    events: &mut Vec<EntityFrameEvent>,
    envelope_mutations: &mut Vec<(String, AccountEnvelopeMutation)>,
) -> Result<(), EntityKernelError> {
    let counterparty = hex(&tx.counterparty);
    let receiving = tx
        .receiving_entity
        .map_or_else(|| state.entity_id.clone(), |entity| hex(&entity));
    if receiving != state.entity_id {
        events.push(EntityFrameEvent::Status {
            message: "❌ Rebalance fee unsupported for remote reserve → account deposits".into(),
        });
        return Ok(());
    }
    if !state.known_accounts.contains(&counterparty) {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "❌ Cannot deposit collateral: no account with {}",
                &counterparty[62..]
            ),
        });
        return Ok(());
    }
    let view = account_views
        .get(&counterparty)
        .ok_or_else(|| invalid("ACCOUNT_VIEW_MISSING"))?;
    let Some(quote) = view.rebalance_active_quote.as_ref() else {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "❌ Rebalance fee: no active quote for {}",
                &counterparty[62..]
            ),
        });
        return Ok(());
    };
    let quote = object(quote)?;
    let quote_id = number(quote, "quoteId")?;
    let fee_token = TokenId::new(
        u32::try_from(number(quote, "feeTokenId")?).map_err(|_| invalid("FEE_TOKEN"))?,
    )
    .map_err(|_| invalid("FEE_TOKEN"))?;
    let fee_amount = bigint(quote, "feeAmount")?;
    if quote_id != tx.rebalance_quote_id {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "❌ Rebalance fee: quoteId mismatch (expected {quote_id}, got {})",
                tx.rebalance_quote_id
            ),
        });
        return Ok(());
    }
    if !boolean(quote, "accepted")? {
        events.push(EntityFrameEvent::Status {
            message: "❌ Rebalance fee: quote not accepted".into(),
        });
        return Ok(());
    }
    if state.timestamp > quote_id.saturating_add(QUOTE_EXPIRY_MS) {
        envelope_mutations.push((
            counterparty,
            AccountEnvelopeMutation::ClearRebalanceActiveQuote,
        ));
        events.push(EntityFrameEvent::Status {
            message: format!(
                "❌ Rebalance fee: quote expired (age: {}ms)",
                state.timestamp.saturating_sub(quote_id)
            ),
        });
        return Ok(());
    }
    if tx.rebalance_fee_amount.as_ref() != Some(&fee_amount) {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "❌ Rebalance fee: amount mismatch (expected {fee_amount}, got {})",
                tx.rebalance_fee_amount
                    .as_ref()
                    .map_or_else(|| "undefined".into(), ToString::to_string)
            ),
        });
        return Ok(());
    }
    if tx.rebalance_fee_token_id != Some(fee_token) {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "❌ Rebalance fee: tokenId mismatch (expected {}, got {})",
                fee_token.get(),
                tx.rebalance_fee_token_id
                    .map_or_else(|| "undefined".into(), |token| token.get().to_string())
            ),
        });
        return Ok(());
    }
    if fee_amount > BigInt::from(0) {
        account_txs.push((
            counterparty.clone(),
            AccountTx::DirectPayment {
                token_id: fee_token,
                amount: fee_amount,
                route: vec![state.entity_id.clone()],
                description: Some(format!(
                    "rebalance fee (quoteId: {})",
                    tx.rebalance_quote_id
                )),
                from_entity_id: counterparty.clone(),
                to_entity_id: state.entity_id.clone(),
                delivery_mode: DeliveryMode::Direct,
                trusted_gateway_entity_id: None,
            },
        ));
    }
    envelope_mutations.push((
        counterparty.clone(),
        AccountEnvelopeMutation::ClearRebalanceActiveQuote,
    ));
    crate::local_control::queue_reserve_to_collateral(
        state,
        crate::local_control::fixed_hex(&receiving, "r2c", "entityId")?,
        tx.counterparty,
        u64::from(tx.token_id.get()),
        tx.amount,
    )?;
    events.push(EntityFrameEvent::Status {
        message: format!(
            "📦 Queued R→C: {} token {} to {}↔{} (use j_broadcast to commit)",
            tx.amount,
            tx.token_id.get(),
            &receiving[62..],
            &counterparty[62..]
        ),
    });
    Ok(())
}
