use super::book::{AddOrder, MatchAdmission};
use super::math::{base_amount_from_lots, pair_dimensions, quote_amount_from_weighted_lots};
use super::{BookOrder, SameJOffer, Side};
use crate::EntityKernelError;
use num_bigint::BigInt;
use std::collections::{BTreeMap, BTreeSet};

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

/// Transient matching facts. A pending debit suspends a maker without
/// cancelling its signed order or setting a persistent resolving flag.
#[derive(Default)]
pub(crate) struct OrderbookDebits {
    pub pending: BTreeSet<(String, u32)>,
    // External DisputeStarted can freeze an Account with offers still on the book.
    pub inactive: BTreeSet<String>,
    pub released: BTreeSet<(String, String)>,
}

impl OrderbookDebits {
    pub fn observe_account(&mut self, account: &str, active: bool, pending_tokens: BTreeSet<u32>) {
        if active {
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
        use xln_rscore_batch::{OrderbookDebit, orderbook_debit};
        for commit in commits
            .iter()
            .filter(|commit| !commit.committed_via_new_frame)
        {
            let id = &commit.account_id;
            let mut tokens = BTreeSet::new();
            let mut all = false;
            for row in &commit.transitions {
                match orderbook_debit(&row.tx) {
                    None => continue,
                    Some(OrderbookDebit::Token(token)) => {
                        tokens.insert(token);
                    }
                    Some(OrderbookDebit::Offer(offer_id)) => {
                        if let Some(offer) = book.offers.get(&(id.clone(), offer_id.to_owned())) {
                            tokens.insert(offer.want_token_id);
                        } else {
                            all = true;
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
