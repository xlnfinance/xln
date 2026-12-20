//! Twin of core/account/credit-policy/valuation.ts. Only a committed one-dollar
//! anchor is cash. Every other asset has to clear the actual depth of a book.
use std::collections::BTreeMap;

use num_bigint::BigInt;
use num_integer::Integer;
use xln_rscore_protocol::{TokenUsdAnchor, USD_MICROS_PER_DOLLAR};

use crate::swap::market::{ORDERBOOK_PRICE_SCALE, lot_scale, token_scale};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QuoteOrder {
    pub order_id: String,
    pub owner_id: String,
    pub price_ticks: BigInt,
    pub qty_lots: BigInt,
    pub placed_at: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QuoteBook {
    pub base_id: u32,
    pub quote_id: u32,
    pub base_decimals: u8,
    pub quote_decimals: u8,
    pub bids: Vec<QuoteOrder>,
    pub asks: Vec<QuoteOrder>,
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct CreditMarket {
    pub anchors: Vec<TokenUsdAnchor>,
    pub reference_id: Option<u32>,
    /// Keys are sorted ids. The book, not its key, specifies price direction.
    pub books: BTreeMap<(u32, u32), QuoteBook>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QuoteError {
    Missing,
    Stale,
    InsufficientDepth,
}

impl QuoteError {
    pub(super) const fn status(self) -> &'static str {
        match self {
            Self::Missing => "MISSING_QUOTE",
            Self::Stale => "STALE_QUOTE",
            Self::InsufficientDepth => "INSUFFICIENT_QUOTE_DEPTH",
        }
    }
}

impl CreditMarket {
    fn stable(&self, id: u32) -> Option<&TokenUsdAnchor> {
        self.anchors
            .iter()
            .find(|a| a.token_id == id && a.usd_micros == USD_MICROS_PER_DOLLAR)
    }

    pub fn usd_minor(
        &self,
        token: u32,
        amount: &BigInt,
        debtor: &str,
        now: u64,
        max_age: u64,
    ) -> Result<BigInt, QuoteError> {
        if amount <= &BigInt::ZERO {
            return Ok(BigInt::ZERO);
        }
        if let Some(anchor) = self.stable(token) {
            if anchor.decimals > 255 {
                return Err(QuoteError::Missing);
            }
            return Ok((amount * USD_MICROS_PER_DOLLAR).div_ceil(&token_scale(anchor.decimals)));
        }
        if max_age == 0 {
            return Err(QuoteError::Stale);
        }
        let reference = self
            .reference_id
            .and_then(|id| self.stable(id))
            .or_else(|| {
                self.anchors
                    .iter()
                    .find(|a| a.usd_micros == USD_MICROS_PER_DOLLAR)
            })
            .ok_or(QuoteError::Missing)?;
        let id = reference.token_id;
        let book = self
            .books
            .get(&(id.min(token), id.max(token)))
            .ok_or(QuoteError::Missing)?;
        let buying_base = match (book.base_id, book.quote_id) {
            (base, quote) if base == token && quote == id => true,
            (base, quote) if base == id && quote == token => false,
            _ => return Err(QuoteError::Missing),
        };
        // An unanchored asset takes its precision from the selected book.
        // A committed reference fixes precision on either side of the pair.
        if self.anchors.iter().any(|anchor| {
            (anchor.token_id == book.base_id && anchor.decimals != u32::from(book.base_decimals))
                || (anchor.token_id == book.quote_id
                    && anchor.decimals != u32::from(book.quote_decimals))
        }) {
            return Err(QuoteError::Missing);
        }
        let orders = if buying_base { &book.asks } else { &book.bids };
        let mut levels: Vec<_> = orders.iter().collect();
        levels.sort_by(|a, b| {
            if buying_base {
                a.price_ticks.cmp(&b.price_ticks)
            } else {
                b.price_ticks.cmp(&a.price_ticks)
            }
        });
        let base_unit = token_scale(book.base_decimals.into());
        let quote_unit = token_scale(book.quote_decimals.into());
        let lot = lot_scale(book.base_decimals.into());
        let tick_base = &base_unit * ORDERBOOK_PRICE_SCALE;
        let debtor = debtor.trim().to_ascii_lowercase();
        let prefix = format!("{debtor}:");
        let mut remaining = amount.clone();
        let mut cost = BigInt::ZERO;
        let mut stale = false;
        for order in levels {
            let owner = order.owner_id.trim();
            if order.qty_lots <= BigInt::ZERO
                || order.price_ticks <= BigInt::ZERO
                || owner.is_empty()
                || (!debtor.is_empty()
                    && (owner.eq_ignore_ascii_case(&debtor)
                        || order
                            .order_id
                            .trim()
                            .to_ascii_lowercase()
                            .starts_with(&prefix)))
            {
                continue;
            }
            if !order
                .placed_at
                .is_some_and(|t| t > 0 && t <= now && now - t <= max_age)
            {
                stale = true;
                continue;
            }
            let base = &order.qty_lots * &lot;
            if buying_base {
                let take = base.min(remaining.clone());
                cost += &take * &order.price_ticks;
                remaining -= take;
            } else {
                // Available quote rounds down; the base cost rounds up per fill.
                let rate = &quote_unit * &order.price_ticks;
                let take = (base * &rate / &tick_base).min(remaining.clone());
                cost += (&take * &tick_base).div_ceil(&rate);
                remaining -= take;
            }
            if remaining == BigInt::ZERO {
                let denominator = if buying_base { &tick_base } else { &base_unit };
                return Ok((cost * USD_MICROS_PER_DOLLAR).div_ceil(denominator));
            }
        }
        Err(if stale {
            QuoteError::Stale
        } else if remaining < *amount {
            QuoteError::InsufficientDepth
        } else {
            QuoteError::Missing
        })
    }
}
