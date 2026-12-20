//! User-side automatic collateral requests after a commit or local fee policy change.
//!
//! Parity target: `checkAutoRebalance` and `runPostFrameAutoRebalanceCheck`
//! in `core/account/tx/handlers/rebalance/request-collateral.ts` and
//! `core/account/consensus/helpers.ts`.

use num_bigint::BigInt;
use xln_rscore_protocol::CanonicalValue;

use crate::input::mempool::ACCOUNT_MEMPOOL_SIZE;
use crate::{AccountConsensus, AccountTx, StateError, TokenId};

fn invalid_policy(token_id: u32, field: &str) -> StateError {
    StateError::TransitionFailed(format!(
        "REBALANCE_SHADOW_POLICY_INVALID:{token_id}:{field}"
    ))
}

fn amount<'a>(
    fields: &'a [(String, CanonicalValue)],
    token_id: u32,
    name: &str,
) -> Result<&'a BigInt, StateError> {
    match fields.iter().find(|(field, _)| field == name) {
        Some((_, CanonicalValue::BigInt(value))) => Ok(value),
        _ => Err(invalid_policy(token_id, name)),
    }
}

fn policy(
    token_id: u32,
    value: &CanonicalValue,
) -> Result<(&BigInt, &BigInt, &BigInt), StateError> {
    let CanonicalValue::Object(fields) = value else {
        return Err(invalid_policy(token_id, "object"));
    };
    if fields.len() != 3
        || fields.iter().any(|(name, _)| {
            !matches!(
                name.as_str(),
                "r2cRequestSoftLimit" | "hardLimit" | "maxAcceptableFee"
            )
        })
    {
        return Err(invalid_policy(token_id, "fields"));
    }
    Ok((
        amount(fields, token_id, "r2cRequestSoftLimit")?,
        amount(fields, token_id, "hardLimit")?,
        amount(fields, token_id, "maxAcceptableFee")?,
    ))
}

/// The Account worker prices a request once. Each policy command then checks
/// the latest local thresholds, including earlier writes in the same frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RebalanceCandidate {
    pub token_id: TokenId,
    pub amount: BigInt,
    pub fee: BigInt,
    pub policy_version: u64,
    pub shadow: Option<CanonicalValue>,
}

impl RebalanceCandidate {
    pub fn request(
        &self,
        max_fee_bps: u16,
        updated: Option<&CanonicalValue>,
    ) -> Result<Option<AccountTx>, StateError> {
        let Some(shadow) = updated.or(self.shadow.as_ref()) else {
            return Ok(None);
        };
        let (soft, hard, max_fee) = policy(u32::from(self.token_id.get()), shadow)?;
        if soft == hard
            || &self.amount < soft
            || &self.fee > max_fee
            || &self.fee * BigInt::from(10_000_u32) >= &self.amount * BigInt::from(max_fee_bps)
        {
            return Ok(None);
        }
        Ok(Some(AccountTx::RequestCollateral {
            token_id: self.token_id,
            amount: self.amount.clone(),
            fee_token_id: Some(self.token_id),
            fee_amount: self.fee.clone(),
            policy_version: self.policy_version,
        }))
    }
}

impl AccountConsensus {
    /// Read eligible requests without admitting them. The Entity applies the
    /// effective creditor fee ceiling in command order before queueing.
    pub fn auto_rebalance_candidates(
        &self,
        entity_timestamp: u64,
        policy_tokens: &[u32],
    ) -> Result<Vec<RebalanceCandidate>, StateError> {
        let timestamp = self.current().map_or(entity_timestamp, |current| {
            entity_timestamp.max(current.frame.timestamp)
        });
        requests(self, timestamp, policy_tokens)
    }
}

fn requests(
    account: &AccountConsensus,
    frame_timestamp: u64,
    policy_tokens: &[u32],
) -> Result<Vec<RebalanceCandidate>, StateError> {
    if account.pending().is_some() || account.replica().state().settlement_workspace().is_some() {
        return Ok(Vec::new());
    }
    let owner_side = account.replica().owner_side();
    let mut requests = Vec::new();
    let mut policies = account
        .replica()
        .envelope()
        .rebalance_shadow_policy_rows()
        .into_iter()
        .map(|(token, value)| (token, Some(value)))
        .collect::<Vec<_>>();
    if !policy_tokens.is_empty() {
        // A first policy can make an existing exposure eligible. Stable sort
        // keeps the committed terms until the command actually executes.
        policies.extend(policy_tokens.iter().map(|&token| (token, None)));
        policies.sort_by_key(|(token, _)| *token);
        policies.dedup_by_key(|(token, _)| *token);
    }
    for (raw_token_id, shadow) in policies {
        let token_id = TokenId::new(raw_token_id)?;
        if let Some(value) = &shadow {
            policy(raw_token_id, value)?;
        }
        if account
                .replica()
                .state()
                .requested_rebalance(token_id)
                .is_some_and(|amount| amount > &BigInt::from(0_u8))
            || account.mempool().iter().any(|tx| {
                matches!(tx, AccountTx::RequestCollateral { token_id: queued, .. } if *queued == token_id)
            })
        {
            continue;
        }
        let state = account.replica().state();
        let Some(delta) = state.delta(token_id) else {
            continue;
        };
        let Some(fee_policy) = state
            .rebalance_policy(token_id)
            .and_then(|policy| policy.side(owner_side.opposite()))
        else {
            continue;
        };
        let fee_policy = fee_policy.effective(frame_timestamp);
        let out_peer_credit = delta.perspective(owner_side).out_peer_credit;
        let fee = fee_policy.base_fee()
            + fee_policy.gas_fee()
            + (&out_peer_credit * fee_policy.liquidity_fee_bps() / BigInt::from(10_000_u32));
        if out_peer_credit <= fee {
            continue;
        }
        requests.push(RebalanceCandidate {
            token_id,
            amount: out_peer_credit,
            shadow,
            fee,
            policy_version: fee_policy.policy_version(),
        });
    }
    Ok(requests)
}

pub(crate) fn queue_post_commit_auto_rebalance(
    account: &mut AccountConsensus,
    owning_entity_is_hub: bool,
    entity_timestamp: u64,
    context: &'static str,
) -> Result<usize, StateError> {
    if owning_entity_is_hub {
        return Ok(0);
    }
    let max_fee_bps = account.creditor.as_ref().map_or(
        crate::credit_policy::DEFAULT_MAX_REBALANCE_FEE_BPS,
        |creditor| creditor.policy.max_rebalance_fee_bps,
    );
    let mut requests = account
        .auto_rebalance_candidates(entity_timestamp, &[])?
        .into_iter()
        .filter_map(|candidate| candidate.request(max_fee_bps, None).transpose())
        .collect::<Result<Vec<_>, _>>()?;
    // A full queue drops the request; the next committed frame asks again. It
    // must never fail the peer's valid frame or ACK that triggered it.
    let pending = account
        .pending()
        .map_or(0, |pending| pending.frame.txs.len());
    requests.truncate(ACCOUNT_MEMPOOL_SIZE.saturating_sub(account.mempool().len() + pending));
    let expected = requests.len();
    if expected == 0 {
        return Ok(0);
    }
    let admitted = account.admit_txs(requests, context)?;
    if admitted.admitted != expected || admitted.duplicates != 0 || !admitted.rejections.is_empty()
    {
        return Err(StateError::TransitionFailed(format!(
            "AUTO_REBALANCE_ADMISSION_MISMATCH:{expected}:{}:{}:{}",
            admitted.admitted,
            admitted.duplicates,
            admitted.rejections.len()
        )));
    }
    Ok(admitted.admitted)
}
