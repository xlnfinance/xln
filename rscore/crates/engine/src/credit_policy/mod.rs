//! Admission by the local creditor. Never committed to a bilateral Account root.
mod valuation;

use std::collections::BTreeMap;
use std::sync::Arc;

use num_bigint::BigInt;

pub use crate::consensus::rebalance::RebalanceCandidate;
use crate::tx::lending_risk::{Risk, risk};
use crate::{AccountReplica, Side, StateError, TokenId};
pub use valuation::{CreditMarket, QuoteBook, QuoteError, QuoteOrder};

pub const DEFAULT_MAX_QUOTE_AGE_MS: u64 = 300_000;
pub const DEFAULT_MAX_REBALANCE_FEE_BPS: u16 = 50;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreditPolicy {
    pub usd_limit_minor: Option<BigInt>,
    pub token_hard_limits: BTreeMap<u32, BigInt>,
    pub max_quote_age_ms: u64,
    pub max_rebalance_fee_bps: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreditorContext {
    pub policy: CreditPolicy,
    pub market: Arc<CreditMarket>,
    /// Local Entity clock, never the incoming frame's claimed timestamp.
    pub timestamp: u64,
}

fn peer_limit(account: &AccountReplica, token: u32, debtor_left: bool) -> BigInt {
    TokenId::new(token)
        .ok()
        .and_then(|id| account.state().delta(id))
        .map(|delta| {
            if debtor_left {
                delta.left_credit_limit()
            } else {
                delta.right_credit_limit()
            }
            .clone()
        })
        .unwrap_or_default()
}

impl CreditorContext {
    pub fn transition_error(
        &self,
        before: &AccountReplica,
        after: &AccountReplica,
    ) -> Result<Option<String>, StateError> {
        let debtor_left = before.owner_side() == Side::Right;
        for (&token, cap) in &self.policy.token_hard_limits {
            let requested = peer_limit(after, token, debtor_left);
            if &requested > cap && requested > peer_limit(before, token, debtor_left) {
                return Ok(Some(format!(
                    "ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token={token}:limitRequested={requested}:limit={cap}"
                )));
            }
        }
        Ok(self.check_risk(
            &risk(before)?,
            &risk(after)?,
            debtor_left,
            &before.counterparty().to_string(),
        ))
    }

    fn check_risk(
        &self,
        before: &Risk,
        after: &Risk,
        debtor_left: bool,
        debtor: &str,
    ) -> Option<String> {
        let debts = after.iter().filter(|((_, left), _)| *left == debtor_left);
        let mut any_grows = false;
        for (&key, (debt, _, _)) in debts.clone() {
            let token = key.0;
            if debt <= before.get(&key).map_or(&BigInt::ZERO, |row| &row.0) {
                continue;
            }
            any_grows = true;
            if let Some(cap) = self.policy.token_hard_limits.get(&u32::from(token))
                && debt > cap
            {
                return Some(format!(
                    "ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token={token}:risk={debt}:limit={cap}"
                ));
            }
        }
        // A price shock or a stale book cannot prevent repaying a debt.
        if !any_grows {
            return None;
        }
        // Portfolio-wide reduceOnly: if any token was already above its configured
        // hard cap before this transition OR remains above it after, block new debt
        // growth on every other token too (prevents A=101->100, B=0->1000 bypass).
        for (&(token, _), (debt, _, _)) in
            before.iter().filter(|((_, left), _)| *left == debtor_left)
        {
            if let Some(cap) = self.policy.token_hard_limits.get(&u32::from(token))
                && debt > cap
            {
                return Some(format!(
                    "ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token={token}:risk={debt}:limit={cap}"
                ));
            }
        }
        for (&key, (debt, _, _)) in debts.clone() {
            let token = key.0;
            if let Some(cap) = self.policy.token_hard_limits.get(&u32::from(token))
                && debt > cap
            {
                return Some(format!(
                    "ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token={token}:risk={debt}:limit={cap}"
                ));
            }
        }
        let limit = self.policy.usd_limit_minor.as_ref()?;
        // Portfolio-wide USD reduceOnly: if the pre-transition portfolio cannot
        // be priced or already exceeded the USD ceiling, block debt growth on
        // every token (prevents clearing stale/over-cap debt while adding new debt).
        let mut before_used = BigInt::ZERO;
        for (&(token, _), (debt, _, _)) in before
            .iter()
            .filter(|((_, left), (debt, _, _))| *left == debtor_left && *debt > BigInt::ZERO)
        {
            match self.market.usd_minor(
                token.into(),
                debt,
                debtor,
                self.timestamp,
                self.policy.max_quote_age_ms,
            ) {
                Ok(cost) => before_used += cost,
                Err(error) => {
                    return Some(format!(
                        "ACCOUNT_CREDIT_POLICY_QUOTE_{}:token={token}",
                        error.status()
                    ));
                }
            }
        }
        if before_used > *limit {
            return Some(format!(
                "ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used={before_used}:limit={limit}"
            ));
        }
        let mut used = BigInt::ZERO;
        for (&(token, _), (debt, _, _)) in debts {
            match self.market.usd_minor(
                token.into(),
                debt,
                debtor,
                self.timestamp,
                self.policy.max_quote_age_ms,
            ) {
                Ok(cost) => used += cost,
                Err(error) => {
                    return Some(format!(
                        "ACCOUNT_CREDIT_POLICY_QUOTE_{}:token={token}",
                        error.status()
                    ));
                }
            }
        }
        (used > *limit)
            .then(|| format!("ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used={used}:limit={limit}"))
    }
}

#[cfg(test)]
mod tests;
