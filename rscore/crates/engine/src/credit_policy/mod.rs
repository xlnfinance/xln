//! Admission by the local creditor. Never committed to a bilateral Account root.
use std::collections::BTreeMap;
use std::sync::Arc;

use num_bigint::BigInt;
use num_integer::Integer;
use xln_rscore_protocol::TokenUsdAnchor;

pub use crate::consensus::rebalance::RebalanceCandidate;
use crate::swap::market::token_scale;
use crate::tx::lending_risk::{Risk, risk};
use crate::{AccountReplica, Side, StateError, TokenId};

pub const DEFAULT_MAX_REBALANCE_FEE_BPS: u16 = 50;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreditPolicy {
    pub usd_limit_minor: Option<BigInt>,
    pub token_hard_limits: BTreeMap<u16, BigInt>,
    pub max_rebalance_fee_bps: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreditorContext {
    pub policy: CreditPolicy,
    /// The token rates that the creditor Entity committed to.
    pub anchors: Arc<[TokenUsdAnchor]>,
}

fn peer_limit(account: &AccountReplica, token: u16, debtor_left: bool) -> BigInt {
    TokenId::new(token.into())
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

/// What one side owes, in token order, so both engines name the same first token.
fn debts(risk: &Risk, debtor_left: bool) -> impl Iterator<Item = (u16, &BigInt)> {
    risk.iter()
        .filter(move |((_, left), _)| *left == debtor_left)
        .map(|((token, _), (debt, _, _))| (*token, debt))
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
        Ok(self.check_risk(&risk(before)?, &risk(after)?, debtor_left))
    }

    fn check_risk(&self, before: &Risk, after: &Risk, debtor_left: bool) -> Option<String> {
        let growing: Vec<_> = debts(after, debtor_left)
            .filter(|&(token, debt)| {
                let old = before.get(&(token, debtor_left));
                debt > old.map_or(&BigInt::ZERO, |row| &row.0)
            })
            .collect();
        // Repaying is never refused, however far the debt is above a limit.
        if growing.is_empty() {
            return None;
        }
        // Judge the debts before the frame too: above a limit, repaying one debt must not buy
        // room for another.
        self.cap_error(growing)
            .or_else(|| self.cap_error(debts(before, debtor_left)))
            .or_else(|| self.usd_error(debts(before, debtor_left)))
            .or_else(|| self.usd_error(debts(after, debtor_left)))
    }

    fn cap_error<'a>(&self, debts: impl IntoIterator<Item = (u16, &'a BigInt)>) -> Option<String> {
        debts.into_iter().find_map(|(token, debt)| {
            let cap = self.policy.token_hard_limits.get(&token)?;
            (debt > cap).then(|| {
                format!(
                    "ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token={token}:risk={debt}:limit={cap}"
                )
            })
        })
    }

    fn usd_error<'a>(&self, debts: impl Iterator<Item = (u16, &'a BigInt)>) -> Option<String> {
        let limit = self.policy.usd_limit_minor.as_ref()?;
        let used: BigInt = debts
            .filter_map(|(token, debt)| self.usd_minor(token, debt))
            .sum();
        (used > *limit)
            .then(|| format!("ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used={used}:limit={limit}"))
    }

    /// Dollars behind a debt at the one committed rate of its token, rounded up.
    /// None: the token has no rate. Its own signed limit and cap bound it, and it takes no part
    /// in the dollar limit.
    fn usd_minor(&self, token: u16, debt: &BigInt) -> Option<BigInt> {
        let anchor = self
            .anchors
            .iter()
            .find(|row| row.token_id == u32::from(token))?;
        Some((debt * anchor.usd_micros).div_ceil(&token_scale(anchor.decimals)))
    }
}

#[cfg(test)]
mod tests;
