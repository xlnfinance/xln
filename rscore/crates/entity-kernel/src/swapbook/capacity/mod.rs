use super::book::{AddOrder, MatchAdmission};
use super::math::{base_amount_from_lots, pair_dimensions, quote_amount_from_weighted_lots};
use super::{BookOrder, SameJOffer, Side};
use crate::EntityKernelError;
use num_bigint::BigInt;
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use xln_rscore_batch::{OrderbookDebit, orderbook_debit};
use xln_rscore_engine::{AccountTx, Side as AccountSide};

/// Transient post-inbound Account projection. Missing tokens have zero capacity.
pub type OrderbookCapacity = BTreeMap<(String, u32), BigInt>;

#[allow(clippy::too_many_arguments)]
pub(crate) fn admit_match(
    offers: &BTreeMap<(String, String), SameJOffer>,
    capacity: &OrderbookCapacity,
    consumed: &mut OrderbookCapacity,
    maker: &BookOrder,
    taker: &AddOrder,
    price: &BigInt,
    qty: &BigInt,
    reserve: bool,
) -> Result<MatchAdmission, EntityKernelError> {
    let leg = |id: &str, side: Side| {
        let (account, offer_id) = id
            .rsplit_once(':')
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_MALFORMED_BOOK_ORDER"))?;
        let offer = offers
            .get(&(account.into(), offer_id.into()))
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_SAME_SNAPSHOT_MISSING"))?;
        let dimensions =
            pair_dimensions(side, offer.give_token_decimals, offer.want_token_decimals);
        let amount = if side == Side::Ask {
            quote_amount_from_weighted_lots(dimensions, &(price * qty))
        } else {
            base_amount_from_lots(dimensions.base_token_decimals, qty)
        };
        Ok::<_, EntityKernelError>(((account.to_string(), offer.want_token_id), amount))
    };
    let maker_leg = leg(&maker.order_id, maker.side)?;
    let taker_leg = leg(&taker.order_id, taker.side)?;
    let affordable = |(key, amount): &((String, u32), BigInt)| {
        capacity.get(key).is_some_and(|available| {
            available
                - if reserve {
                    consumed.get(key).cloned().unwrap_or_default()
                } else {
                    BigInt::from(0)
                }
                >= *amount
        })
    };
    if !affordable(&maker_leg) {
        return Ok(MatchAdmission::CancelMaker);
    }
    if !affordable(&taker_leg) {
        return Ok(MatchAdmission::CancelTaker);
    }
    // Reserve only after both legs pass; never emit a one-sided fill.
    if reserve {
        for (key, amount) in [maker_leg, taker_leg] {
            *consumed.entry(key).or_default() += amount;
        }
    }
    Ok(MatchAdmission::Fill)
}

/// `None` when the tx data cannot bound the debit.
fn bounded_debit<'a>(
    state: &crate::EntityStateSlice,
    account_id: &str,
    debit: OrderbookDebit<'a>,
) -> Option<(u32, Cow<'a, BigInt>)> {
    match debit {
        OrderbookDebit::Token(token, amount) => Some((token, amount)),
        OrderbookDebit::Offer(id, amount) => {
            let key = (account_id.to_owned(), id.to_owned());
            let offer = state.orderbook.as_ref()?.offers.get(&key)?;
            Some((offer.want_token_id, amount?))
        }
        OrderbookDebit::All => None,
    }
}

/// What this Entity frame already staged for one payer of one Account.
/// Only a cross-j lock names a payer other than this Entity.
pub(crate) fn staged_token_debit(
    state: &crate::EntityStateSlice,
    staged: &[AccountTx],
    account_id: &str,
    token_id: u32,
    payer: AccountSide,
) -> BigInt {
    let payer_is_left = payer == AccountSide::Left;
    let we_pay = (state.entity_id.as_str() < account_id) == payer_is_left;
    staged
        .iter()
        .filter(|tx| we_pay || matches!(tx, AccountTx::CrossPullLock { .. }))
        .filter_map(|tx| orderbook_debit(tx, payer_is_left))
        .filter_map(|debit| bounded_debit(state, account_id, debit))
        .filter(|(token, _)| *token == token_id)
        .map(|(_, amount)| amount.into_owned())
        .sum()
}

/// Transient matching facts. A pending debit suspends a maker without
/// cancelling its signed order or setting a persistent resolving flag.
#[derive(Default)]
pub(crate) struct OrderbookDebits {
    pub pending: BTreeSet<(String, u32)>,
    /// A settlement has no fixed debit even while queued: only its ACK can tell.
    pub settling: BTreeSet<String>,
    // External DisputeStarted can freeze an Account with offers still on the book.
    pub inactive: BTreeSet<String>,
    pub released: BTreeSet<(String, String)>,
}

impl OrderbookDebits {
    pub fn awaits_token(&self, account: &str, token: u32) -> bool {
        self.settling.contains(account) || self.pending.contains(&(account.to_owned(), token))
    }

    /// Account work staged by this Entity frame is queued ahead of the fills.
    pub fn observe_staged<'a>(
        &mut self,
        capacity: &mut OrderbookCapacity,
        state: &crate::EntityStateSlice,
        work: impl Iterator<Item = &'a crate::AccountProposalWork>,
    ) {
        if state.orderbook.is_none() {
            return;
        }
        for work in work {
            let owner_is_left = state.entity_id < work.account_id;
            for tx in &work.txs {
                let Some(debit) = orderbook_debit(tx, owner_is_left) else {
                    continue;
                };
                if debit == OrderbookDebit::All {
                    self.settling.insert(work.account_id.clone());
                }
                let Some((token, amount)) = bounded_debit(state, &work.account_id, debit) else {
                    continue;
                };
                if let Some(available) = capacity.get_mut(&(work.account_id.clone(), token)) {
                    *available -= amount.as_ref();
                }
            }
        }
    }

    pub fn observe_account(
        &mut self,
        account: &str,
        active: bool,
        settling: bool,
        pending_tokens: BTreeSet<u32>,
    ) {
        if active {
            if settling {
                self.settling.insert(account.to_owned());
            }
            self.pending.extend(
                pending_tokens
                    .into_iter()
                    .map(|token| (account.to_owned(), token)),
            );
        } else {
            self.inactive.insert(account.to_owned());
        }
    }

    pub fn observe_acknowledgements(
        &mut self,
        book: &super::OrderbookState,
        commits: &[crate::OrderedAccountCommit],
    ) {
        for commit in commits
            .iter()
            .filter(|commit| !commit.committed_via_new_frame)
        {
            let id = &commit.account_id;
            let mut tokens = BTreeSet::new();
            let mut all = false;
            for row in &commit.transitions {
                // Only the token matters here, so either payer side will do.
                match orderbook_debit(&row.tx, true) {
                    None => continue,
                    Some(OrderbookDebit::Token(token, _)) => {
                        tokens.insert(token);
                    }
                    Some(OrderbookDebit::Offer(offer_id, amount)) => {
                        match book.offers.get(&(id.clone(), offer_id.to_owned())) {
                            Some(offer) if amount.is_some() => {
                                tokens.insert(offer.want_token_id);
                            }
                            _ => all = true,
                        }
                    }
                    Some(OrderbookDebit::All) => all = true,
                }
            }
            if !all && tokens.is_empty() {
                continue;
            }
            // Only pre-existing rows can be released by this ACK.
            for (key, offer) in book.offers.range((id.clone(), String::new())..) {
                if key.0 != *id {
                    break;
                }
                if offer.cross_jurisdiction.is_none()
                    && (all || tokens.contains(&offer.want_token_id))
                {
                    self.released.insert(key.clone());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use xln_rscore_engine::TokenId;

    #[test]
    fn staged_work_takes_capacity_and_a_staged_settlement_suspends() {
        let mut state = crate::EntityStateSlice::empty("hub", 1_000);
        state.orderbook = Some(super::super::OrderbookState::empty(10));
        let work = |account_id: &str, tx| crate::AccountProposalWork {
            account_id: account_id.into(),
            txs: vec![tx],
        };
        let fee = |amount: u8| AccountTx::RequestCollateral {
            token_id: TokenId::new(1).unwrap(),
            amount: 99.into(),
            fee_token_id: None,
            fee_amount: amount.into(),
            policy_version: 1,
        };
        let settle = AccountTx::SettleTransition {
            data: xln_rscore_protocol::CanonicalValue::Null,
        };
        let staged = [work("a", fee(3)), work("a", fee(4)), work("b", settle)];
        let mut capacity = OrderbookCapacity::from([
            (("a".into(), 1), 10.into()),
            (("a".into(), 2), 10.into()),
            (("b".into(), 1), 10.into()),
        ]);
        let mut debits = OrderbookDebits::default();
        debits.observe_staged(&mut capacity, &state, staged.iter());
        let left = capacity.into_values().collect::<Vec<_>>();
        assert_eq!(left, [3.into(), 10.into(), 10.into()]);
        assert!(debits.awaits_token("b", 1) && !debits.awaits_token("a", 1));
        assert!(
            debits.pending.is_empty(),
            "only an un-ACKed frame is pending"
        );
    }
}
