//! Local Entity settings are checkpointed independently of bilateral state.
//! Storage uses unsigned decimal text, signed commands use native BigInt.
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use num_bigint::BigInt;
use sha3::{Digest, Keccak256};
use xln_rscore_engine::canonical_pair_orientation;
use xln_rscore_engine::credit_policy::{
    CreditMarket, CreditPolicy, CreditorContext, DEFAULT_MAX_QUOTE_AGE_MS,
    DEFAULT_MAX_REBALANCE_FEE_BPS, QuoteBook, QuoteOrder,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue as Value};

type Fields = Vec<(String, Value)>;
type Checked<T> = Result<T, String>;
type QuoteBookMap = BTreeMap<(u32, u32), QuoteBook>;

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct CreditState {
    // Preserve absence vs empty objects and exact stored decimal text.
    fields: [Option<Arc<Value>>; 3],
}

fn object(value: &Value) -> Checked<&Fields> {
    let Value::Object(fields) = value else {
        return Err("CREDIT_OBJECT".into());
    };
    let mut names = BTreeSet::new();
    if fields
        .iter()
        .any(|(k, _)| k.trim().is_empty() || !names.insert(k))
    {
        return Err("CREDIT_FIELD".into());
    }
    Ok(fields)
}

fn exact(value: &Value, required: &[&str], optional: &[&str]) -> Checked<()> {
    if object(value)?
        .iter()
        .any(|(key, _)| !required.contains(&key.as_str()) && !optional.contains(&key.as_str()))
        || required.iter().any(|name| value.field(name).is_none())
    {
        return Err("CREDIT_FIELDS".into());
    }
    Ok(())
}

fn text<'a>(row: &'a Value, name: &str) -> Checked<&'a str> {
    row.text_field(name)
        // ECMAScript trim includes BOM and excludes NEL.
        .map(|s| s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("CREDIT_TEXT:{name}"))
}

fn number(row: &Value, name: &str) -> Checked<u64> {
    row.u64_field(name)
        .filter(|v| *v <= 9_007_199_254_740_991)
        .ok_or_else(|| format!("CREDIT_NUMBER:{name}"))
}

fn unsigned(raw: &str) -> Checked<BigInt> {
    if raw.is_empty()
        || raw.len() > 1 && raw.starts_with('0')
        || !raw.bytes().all(|c| c.is_ascii_digit())
    {
        return Err("CREDIT_DECIMAL".into());
    }
    raw.parse().map_err(|_| "CREDIT_DECIMAL".into())
}

fn amount(raw: &Value) -> Checked<BigInt> {
    let Value::String(s) = raw else {
        return Err("CREDIT_AMOUNT".into());
    };
    unsigned(s)
}

fn token(raw: &str) -> Checked<u32> {
    raw.parse::<u32>()
        .ok()
        .filter(|id| *id > 0 && id.to_string() == raw)
        .ok_or_else(|| "CREDIT_TOKEN_ID".into())
}

fn parse_policy(
    value: &Value,
    anchors: Option<&crate::EntityTokenUsdAnchors>,
) -> Checked<(CreditPolicy, QuoteBookMap)> {
    exact(
        value,
        &["usdCreditLimitMinor", "updatedAt"],
        &[
            "maxQuoteAgeMs",
            "maxRebalanceFeeBps",
            "tokenHardLimits",
            "observedQuotes",
        ],
    )?;
    number(value, "updatedAt")?;
    let usd_limit_minor = match value.field("usdCreditLimitMinor") {
        Some(Value::Null) => None,
        Some(s) => Some(amount(s)?),
        None => return Err("CREDIT_LIMIT".into()),
    };
    let mut token_hard_limits = BTreeMap::new();
    if let Some(caps) = value.field("tokenHardLimits") {
        for (k, v) in object(caps)? {
            token_hard_limits.insert(token(k)?, amount(v)?);
        }
    }
    let max_quote_age_ms = value
        .field("maxQuoteAgeMs")
        .map(|_| number(value, "maxQuoteAgeMs"))
        .transpose()?
        .unwrap_or(DEFAULT_MAX_QUOTE_AGE_MS);
    let fee = value
        .field("maxRebalanceFeeBps")
        .map(|_| number(value, "maxRebalanceFeeBps"))
        .transpose()?
        .unwrap_or(u64::from(DEFAULT_MAX_REBALANCE_FEE_BPS));
    if max_quote_age_ms == 0 || fee > 10_000 {
        return Err("CREDIT_PARAMETERS".into());
    }
    let mut observed_quotes = BTreeMap::new();
    if let Some(books) = value.field("observedQuotes") {
        for (key, raw) in object(books)? {
            let book = parse_book(key, raw, anchors)?;
            let (a, b) = (book.base_id, book.quote_id);
            observed_quotes.insert((a.min(b), a.max(b)), book);
        }
    }
    Ok((
        CreditPolicy {
            usd_limit_minor,
            token_hard_limits,
            max_quote_age_ms,
            max_rebalance_fee_bps: fee as u16,
        },
        observed_quotes,
    ))
}

fn orders(book: &Value, name: &str, seen: &mut BTreeSet<String>) -> Checked<Vec<QuoteOrder>> {
    let Some(Value::Array(rows)) = book.field(name) else {
        return Err("CREDIT_QUOTE_ROWS".into());
    };
    if rows.len() > 64 {
        return Err("CREDIT_QUOTE_DEPTH".into());
    }
    rows.iter()
        .map(|row| {
            exact(
                row,
                &["orderId", "ownerId", "priceTicks", "qtyLots", "placedAt"],
                &[],
            )?;
            let order_id = text(row, "orderId")?.to_owned();
            let owner_id = text(row, "ownerId")?.to_lowercase();
            let price_ticks = amount(row.field("priceTicks").ok_or("CREDIT_PRICE")?)?;
            let qty_lots = amount(row.field("qtyLots").ok_or("CREDIT_LOTS")?)?;
            let time = number(row, "placedAt")?;
            if time == 0
                || price_ticks == BigInt::ZERO
                || qty_lots == BigInt::ZERO
                || !seen.insert(order_id.to_lowercase())
            {
                return Err("CREDIT_ORDER".into());
            }
            Ok(QuoteOrder {
                order_id,
                owner_id,
                price_ticks,
                qty_lots,
                placed_at: Some(time),
            })
        })
        .collect()
}

fn pair_tokens(key: &str) -> Checked<(u32, u32)> {
    let (a, b) = key.split_once('/').ok_or("CREDIT_PAIR")?;
    let (a, b) = (token(a)?, token(b)?);
    if a >= b {
        return Err("CREDIT_PAIR".into());
    }
    Ok((a, b))
}

fn parse_book(
    key: &str,
    book: &Value,
    anchors: Option<&crate::EntityTokenUsdAnchors>,
) -> Checked<QuoteBook> {
    exact(
        book,
        &[
            "pairId",
            "baseTokenDecimals",
            "quoteTokenDecimals",
            "bids",
            "asks",
        ],
        &[],
    )?;
    let (a, b) = pair_tokens(key)?;
    if book.text_field("pairId") != Some(key) {
        return Err("CREDIT_PAIR".into());
    }
    let (base_id, quote_id) = canonical_pair_orientation(a, b);
    let decimals = |name: &str, id| {
        let n = number(book, name)?;
        // Storage has no authority context. Check the signed precision on
        // configuration and again before using a restored book for credit.
        let anchor = anchors.and_then(|rows| rows.get(id));
        if n > 255 || anchor.is_some_and(|row| u64::from(row.decimals) != n) {
            return Err("CREDIT_DECIMALS".to_string());
        }
        Ok(n as u8)
    };
    let mut seen = BTreeSet::new();
    Ok(QuoteBook {
        base_id,
        quote_id,
        base_decimals: decimals("baseTokenDecimals", base_id)?,
        quote_decimals: decimals("quoteTokenDecimals", quote_id)?,
        bids: orders(book, "bids", &mut seen)?,
        asks: orders(book, "asks", &mut seen)?,
    })
}

impl CreditState {
    pub fn from_storage(
        policies: Option<&Value>,
        placed_at: Option<&Value>,
        quotes: Option<&Value>,
    ) -> Checked<Self> {
        if let Some(value) = policies {
            for (peer, policy) in object(value)? {
                if !peer.starts_with("0x")
                    || peer.len() != 66
                    || !peer[2..]
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                {
                    return Err("CREDIT_COUNTERPARTY".into());
                }
                parse_policy(policy, None)?;
            }
        }
        if let Some(value) = placed_at {
            for (_, pair) in object(value)? {
                for (order, _) in object(pair)? {
                    if number(pair, order)? == 0 {
                        return Err("CREDIT_ORDER_TIMESTAMP".into());
                    }
                }
            }
        }
        if let Some(value) = quotes {
            for (key, book) in object(value)? {
                parse_book(key, book, None)?;
            }
        }
        Ok(Self {
            fields: [policies, placed_at, quotes].map(|v| v.cloned().map(Arc::new)),
        })
    }

    pub fn storage_fields(&self) -> [Option<Value>; 3] {
        self.fields.each_ref().map(|v| v.as_deref().cloned())
    }
}

fn merge(field: &mut Option<Arc<Value>>, updates: Fields) -> Checked<()> {
    if updates.is_empty() {
        return Ok(());
    }
    let mut rows = BTreeMap::new();
    if let Some(value) = field.as_deref() {
        rows.extend(object(value)?.iter().cloned());
    }
    rows.extend(updates);
    *field = Some(Arc::new(Value::Object(rows.into_iter().collect())));
    Ok(())
}

fn stored_number(n: u64) -> Checked<Value> {
    CanonicalNumber::try_from_u64(n)
        .map(Value::Number)
        .map_err(|e| e.to_string())
}

// Match normalizeObservedQuoteBooks at command admission. Restoring a
// checkpoint validates its contents without rewriting stored bytes.
fn stored_book(key: &str, book: QuoteBook) -> Checked<Value> {
    fn side(rows: Vec<QuoteOrder>) -> Checked<Value> {
        let mut orders = Vec::with_capacity(rows.len());
        for order in rows {
            orders.push(Value::Object(vec![
                ("orderId".into(), Value::String(order.order_id)),
                ("ownerId".into(), Value::String(order.owner_id)),
                (
                    "priceTicks".into(),
                    Value::String(order.price_ticks.to_string()),
                ),
                ("qtyLots".into(), Value::String(order.qty_lots.to_string())),
                (
                    "placedAt".into(),
                    stored_number(order.placed_at.ok_or("CREDIT_ORDER_TIMESTAMP")?)?,
                ),
            ]));
        }
        Ok(Value::Array(orders))
    }
    Ok(Value::Object(vec![
        ("pairId".into(), Value::String(key.into())),
        (
            "baseTokenDecimals".into(),
            stored_number(book.base_decimals.into())?,
        ),
        (
            "quoteTokenDecimals".into(),
            stored_number(book.quote_decimals.into())?,
        ),
        ("bids".into(), side(book.bids)?),
        ("asks".into(), side(book.asks)?),
    ]))
}

fn decimal(value: &Value) -> Checked<Value> {
    match value {
        Value::BigInt(amount) if *amount >= BigInt::ZERO => Ok(Value::String(amount.to_string())),
        _ => Err("CREDIT_EXPECTED_UNSIGNED_AMOUNT".into()),
    }
}

fn cmp_utf16(left: &str, right: &str) -> std::cmp::Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

// Match escapeObservedId in TS. Keep ordinary IDs unchanged and sort raw tuples.
fn escape_observed_id(id: &str) -> std::borrow::Cow<'_, str> {
    if !id.contains(['%', ',', ';', '|', '[', ']']) {
        return std::borrow::Cow::Borrowed(id);
    }
    id.replace('%', "%25")
        .replace(',', "%2C")
        .replace(';', "%3B")
        .replace('|', "%7C")
        .replace('[', "%5B")
        .replace(']', "%5D")
        .into()
}

fn format_observed_order_side(book: &Value, side: &str) -> Checked<String> {
    let Some(Value::Array(rows)) = book.field(side) else {
        return Err(format!("CREDIT_FINGERPRINT_SIDE:{side}"));
    };
    let mut orders = Vec::with_capacity(rows.len());
    for row in rows {
        let order_id = row
            .text_field("orderId")
            .ok_or("CREDIT_FINGERPRINT_ORDER_ID")?;
        let owner_id = row
            .text_field("ownerId")
            .ok_or("CREDIT_FINGERPRINT_OWNER_ID")?;
        let price_ticks = row
            .text_field("priceTicks")
            .ok_or("CREDIT_FINGERPRINT_PRICE")?;
        let qty_lots = row.text_field("qtyLots").ok_or("CREDIT_FINGERPRINT_QTY")?;
        let placed_at = number(row, "placedAt")?.to_string();
        orders.push((order_id, owner_id, price_ticks, qty_lots, placed_at));
    }
    orders.sort_by(|left, right| {
        cmp_utf16(left.0, right.0)
            .then_with(|| cmp_utf16(left.1, right.1))
            .then_with(|| cmp_utf16(left.2, right.2))
            .then_with(|| cmp_utf16(left.3, right.3))
            .then_with(|| cmp_utf16(&left.4, &right.4))
    });
    Ok(orders
        .into_iter()
        .map(|(order_id, owner_id, price_ticks, qty_lots, placed_at)| {
            let order_id = escape_observed_id(order_id);
            let owner_id = escape_observed_id(owner_id);
            format!("{order_id},{owner_id},{price_ticks},{qty_lots},{placed_at}")
        })
        .collect::<Vec<_>>()
        .join(";"))
}

fn observed_quotes_digest(raw_quotes: &Value) -> Checked<Option<String>> {
    let mut pairs = object(raw_quotes)?.iter().collect::<Vec<_>>();
    if pairs.is_empty() {
        return Ok(None);
    }
    pairs.sort_by(|(left_pair, _), (right_pair, _)| cmp_utf16(left_pair, right_pair));
    let mut formatted = Vec::with_capacity(pairs.len());
    for (pair_id, book) in pairs {
        let base_dec = number(book, "baseTokenDecimals")?;
        let quote_dec = number(book, "quoteTokenDecimals")?;
        let bids = format_observed_order_side(book, "bids")?;
        let asks = format_observed_order_side(book, "asks")?;
        formatted.push(format!(
            "{pair_id}:{base_dec}/{quote_dec}:B[{bids}]:A[{asks}]"
        ));
    }
    let canonical = formatted.join("|");
    Ok(Some(format!(
        "0x{}",
        hex::encode(Keccak256::digest(canonical.as_bytes()))
    )))
}

fn format_creditor_policy_fingerprint(previous: Option<&Value>) -> Checked<String> {
    let Some(record) = previous else {
        return Ok("unconfigured".into());
    };
    let usd = match record.field("usdCreditLimitMinor") {
        Some(Value::Null) | None => "null".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => return Err(format!("CREDIT_FINGERPRINT_USD:{other:?}")),
    };
    let age = match record.field("maxQuoteAgeMs") {
        Some(_) => number(record, "maxQuoteAgeMs")?.to_string(),
        None => String::new(),
    };
    let fee = match record.field("maxRebalanceFeeBps") {
        Some(_) => number(record, "maxRebalanceFeeBps")?.to_string(),
        None => String::new(),
    };
    let updated_at = number(record, "updatedAt")?;
    let mut caps = Vec::new();
    if let Some(limits) = record.field("tokenHardLimits") {
        for (token_key, val) in object(limits)? {
            let token_id = token_key
                .parse::<u32>()
                .map_err(|_| "CREDIT_FINGERPRINT_TOKEN_ID".to_owned())?;
            let limit = match val {
                Value::String(s) => s.clone(),
                other => return Err(format!("CREDIT_FINGERPRINT_CAP:{other:?}")),
            };
            caps.push((token_id, token_key.clone(), limit));
        }
        caps.sort_by_key(|(id, _, _)| *id);
    }
    let caps_str = caps
        .into_iter()
        .map(|(_, k, v)| format!("{k}:{v}"))
        .collect::<Vec<_>>()
        .join(",");
    let base = format!("v1|usd={usd}|age={age}|fee={fee}|ts={updated_at}|caps={caps_str}");
    if let Some(raw_quotes) = record.field("observedQuotes")
        && let Some(digest) = observed_quotes_digest(raw_quotes)?
    {
        return Ok(format!("{base}|quotes={digest}"));
    }
    Ok(base)
}

impl CreditState {
    pub(crate) fn max_rebalance_fee_bps(&self, peer: &str) -> Checked<u16> {
        self.fields[0]
            .as_deref()
            .and_then(|records| records.field(peer))
            .map(|row| parse_policy(row, None))
            .transpose()
            .map(|record| {
                record.map_or(DEFAULT_MAX_REBALANCE_FEE_BPS, |(p, _)| {
                    p.max_rebalance_fee_bps
                })
            })
    }

    pub(crate) fn configure(
        &mut self,
        peer: &str,
        command: &Value,
        now: u64,
        anchors: &crate::EntityTokenUsdAnchors,
    ) -> Checked<u16> {
        let limit = match command.field("usdCreditLimitMinor") {
            Some(Value::Null) => Value::Null,
            Some(value) => decimal(value)?,
            None => return Err("CREDIT_LIMIT".into()),
        };
        let mut row = vec![
            ("usdCreditLimitMinor".into(), limit),
            ("updatedAt".into(), stored_number(now)?),
        ];
        if let Some(value) = command.field("tokenHardLimits") {
            let caps = object(value)?
                .iter()
                .map(|(id, v)| Ok((id.clone(), decimal(v)?)))
                .collect::<Checked<Fields>>()?;
            if !caps.is_empty() {
                row.push(("tokenHardLimits".into(), Value::Object(caps)));
            }
        }
        if let Some(age) = command.field("maxQuoteAgeMs") {
            row.push(("maxQuoteAgeMs".into(), age.clone()));
        }
        let previous = self.fields[0]
            .as_deref()
            .and_then(|policies| policies.field(peer));
        if let Some(expected) = command.field("expectedPolicyFingerprint") {
            let Value::String(expected) = expected else {
                return Err("ACCOUNT_CREDIT_POLICY_EXPECTED_FINGERPRINT_INVALID".into());
            };
            if expected != &format_creditor_policy_fingerprint(previous)? {
                return Err("ACCOUNT_CREDIT_POLICY_STALE_REVISION".into());
            }
        }
        if let Some(fee) = command.field("maxRebalanceFeeBps") {
            row.push(("maxRebalanceFeeBps".into(), fee.clone()));
        }
        if let Some(books) = command.field("observedQuotes") {
            let books = object(books)?;
            let mut normalized = Vec::with_capacity(books.len());
            for (key, raw) in books {
                let book = parse_book(key, raw, Some(anchors))?;
                if book
                    .bids
                    .iter()
                    .chain(&book.asks)
                    .any(|o| o.placed_at.is_none_or(|t| t > now))
                {
                    return Err("CREDIT_ORDER".into());
                }
                normalized.push((key.clone(), stored_book(key, book)?));
            }
            if !normalized.is_empty() {
                row.push(("observedQuotes".into(), Value::Object(normalized)));
            }
        } else if command.field("expectedPolicyFingerprint").is_some()
            && let Some(prev_quotes) = previous.and_then(|p| p.field("observedQuotes"))
        {
            row.push(("observedQuotes".into(), prev_quotes.clone()));
        }
        let policy = Value::Object(row);
        let (parsed_policy, _) = parse_policy(&policy, Some(anchors))?;
        let max_fee_bps = parsed_policy.max_rebalance_fee_bps;
        let mut next = self.clone();
        merge(&mut next.fields[0], vec![(peer.into(), policy)])?;
        *self = next;
        Ok(max_fee_bps)
    }

    fn observed_market(&self, anchors: &crate::EntityTokenUsdAnchors) -> Checked<CreditMarket> {
        let mut market = CreditMarket {
            anchors: anchors.rows().to_vec(),
            ..Default::default()
        };
        if let Some(books) = self.fields[2].as_deref() {
            for (key, raw) in object(books)? {
                // As for peer books, usd_minor checks current precision per valuation.
                let book = parse_book(key, raw, None)?;
                let (a, b) = (book.base_id, book.quote_id);
                market.books.insert((a.min(b), a.max(b)), book);
            }
        }
        Ok(market)
    }

    pub(crate) fn contexts(
        &self,
        state: &crate::EntityStateSlice,
        anchors: &crate::EntityTokenUsdAnchors,
    ) -> Checked<BTreeMap<xln_rscore_batch::AccountId, Arc<CreditorContext>>> {
        use crate::swapbook::Side;
        let mut result = BTreeMap::new();
        let Some(policies) = self.fields[0].as_deref() else {
            return Ok(result);
        };
        let shared_market = self.observed_market(anchors)?;
        let reference_id = state
            .orderbook_metadata
            .as_ref()
            .map(|m| m.hub_profile.reference_token_id);
        let mut local_books = BTreeMap::new();
        let mut shadowed_local_pairs = BTreeSet::new();
        if let Some(local) = &state.orderbook {
            for (key, book) in &local.books {
                if key.starts_with("cross:") {
                    continue;
                }
                let (a, b) = pair_tokens(key)?;
                shadowed_local_pairs.insert((a, b));
                let (base_id, quote_id) = canonical_pair_orientation(a, b);
                let Some(dims) = local.pair_dimensions.get(key) else {
                    continue;
                };
                let (Ok(base_decimals), Ok(quote_decimals)) = (
                    u8::try_from(dims.base_token_decimals),
                    u8::try_from(dims.quote_token_decimals),
                ) else {
                    continue;
                };
                // Skip local books whose precision disagrees with committed token anchors.
                if anchors
                    .get(base_id)
                    .is_some_and(|row| row.decimals != u32::from(base_decimals))
                    || anchors
                        .get(quote_id)
                        .is_some_and(|row| row.decimals != u32::from(quote_decimals))
                {
                    continue;
                }
                let times = self.fields[1].as_deref().and_then(|m| m.field(key));
                let levels = |side| -> Checked<Vec<QuoteOrder>> {
                    let mut rows = Vec::new();
                    for level in book.side_levels(side, 64).map_err(|e| e.to_string())? {
                        for order_id in level.order_ids {
                            let order = book.orders.get(&order_id).ok_or("CREDIT_BOOK_ORDER")?;
                            rows.push(QuoteOrder {
                                placed_at: times.and_then(|m| m.u64_field(&order_id)),
                                order_id,
                                owner_id: order.owner_id.clone(),
                                price_ticks: level.price_ticks.clone(),
                                qty_lots: order.qty_lots.clone(),
                            });
                        }
                    }
                    Ok(rows)
                };
                local_books.insert(
                    (a, b),
                    QuoteBook {
                        base_id,
                        quote_id,
                        base_decimals,
                        quote_decimals,
                        bids: levels(Side::Bid)?,
                        asks: levels(Side::Ask)?,
                    },
                );
            }
        }
        let mut default_books = shared_market.books.clone();
        for pair in &shadowed_local_pairs {
            default_books.remove(pair);
        }
        for (pair, book) in &local_books {
            default_books.insert(*pair, book.clone());
        }
        let default_market = Arc::new(CreditMarket {
            anchors: anchors.rows().to_vec(),
            reference_id,
            books: default_books,
        });
        for (peer, row) in object(policies)? {
            // A stored book may predate an anchor change. Preserve peer scope and
            // let CreditMarket::usd_minor reject only the affected pair as Missing.
            let (policy, peer_quotes) = parse_policy(row, None)?;
            let market = if peer_quotes.is_empty() {
                Arc::clone(&default_market)
            } else {
                let mut books = peer_quotes;
                for pair in &shadowed_local_pairs {
                    books.remove(pair);
                }
                for (pair, book) in &local_books {
                    books.insert(*pair, book.clone());
                }
                Arc::new(CreditMarket {
                    anchors: anchors.rows().to_vec(),
                    reference_id,
                    books,
                })
            };
            let entity = xln_rscore_engine::EntityId::parse(peer).map_err(|e| e.to_string())?;
            result.insert(
                xln_rscore_batch::AccountId::from_bytes(*entity.as_bytes()),
                Arc::new(CreditorContext {
                    policy,
                    timestamp: state.timestamp,
                    market,
                }),
            );
        }
        Ok(result)
    }
}

pub(crate) type PreviousPrices = BTreeMap<String, BTreeMap<String, BigInt>>;

impl CreditState {
    /// Resting orders retain their age when their remaining quantity changes.
    /// Only a new order or a changed price starts a new freshness interval.
    /// Callers pass `touched_previous_prices` from `matcher.rs::previous_prices`,
    /// which contains every pair touched in this frame (mapping newly listed
    /// pairs to an empty map so their resting orders are stamped at `now`, while
    /// untouched pairs remain unmodified).
    pub(crate) fn stamp_books(
        &mut self,
        touched_previous_prices: PreviousPrices,
        books: &crate::swapbook::OrderbookState,
        now: u64,
    ) -> Checked<()> {
        if touched_previous_prices.is_empty() {
            return Ok(());
        }
        let mut times: BTreeMap<String, Value> = match self.fields[1].as_deref() {
            Some(old) => object(old)?.iter().cloned().collect(),
            None => BTreeMap::new(),
        };
        for (key, prices) in touched_previous_prices {
            let old = times.remove(&key);
            let Some(book) = books.books.get(&key) else {
                continue;
            };
            let mut current = Vec::new();
            for (id, order) in &book.orders {
                let placed_at = if prices.get(id) == Some(&order.price_ticks) {
                    let Some(ts) = old.as_ref().and_then(|v| v.u64_field(id)) else {
                        continue;
                    };
                    ts
                } else {
                    now
                };
                if placed_at > 0 {
                    current.push((id.clone(), stored_number(placed_at)?));
                }
            }
            if !current.is_empty() {
                times.insert(key, Value::Object(current));
            }
        }
        self.fields[1] =
            (!times.is_empty()).then(|| Arc::new(Value::Object(times.into_iter().collect())));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use xln_rscore_protocol::TokenUsdAnchor;

    #[test]
    fn credit_book_keys_use_sorted_distinct_token_ids() {
        assert_eq!(pair_tokens("2/10"), Ok((2, 10)));
        for key in ["10/2", "2/2", "02/10"] {
            assert!(pair_tokens(key).is_err(), "{key}");
        }
    }

    #[test]
    fn observed_order_ids_are_normalized_before_checkpointing() {
        let order = |id: &str, owner: &str| {
            Value::Object(vec![
                ("orderId".into(), Value::String(id.into())),
                ("ownerId".into(), Value::String(owner.into())),
                (
                    "priceTicks".into(),
                    Value::String("9007199254740993".into()),
                ),
                ("qtyLots".into(), Value::String("2".into())),
                ("placedAt".into(), stored_number(99).unwrap()),
            ])
        };
        let quotes = |bid, ask| {
            Value::Object(vec![(
                "1/2".into(),
                Value::Object(vec![
                    ("pairId".into(), Value::String("1/2".into())),
                    ("baseTokenDecimals".into(), stored_number(18).unwrap()),
                    ("quoteTokenDecimals".into(), stored_number(6).unwrap()),
                    ("bids".into(), Value::Array(vec![bid])),
                    ("asks".into(), Value::Array(vec![ask])),
                ]),
            )])
        };
        let command = |ask: &str| {
            Value::Object(vec![
                ("usdCreditLimitMinor".into(), Value::Null),
                (
                    "observedQuotes".into(),
                    quotes(order(" \u{feff}Bid-1 ", " 0xAbCD "), order(ask, "\tMkÉr\n")),
                ),
            ])
        };
        let anchors = crate::EntityTokenUsdAnchors::empty();
        let peer = format!("0x{}", "ab".repeat(32));
        let mut state = CreditState::default();
        state
            .configure(&peer, &command(" Ask-2 "), 100, &anchors)
            .unwrap();
        let [policies, times, stored] = state.storage_fields();
        assert_eq!(stored, None);
        assert_eq!(
            policies
                .as_ref()
                .and_then(|p| p.field(&peer))
                .and_then(|r| r.field("observedQuotes"))
                .cloned(),
            Some(quotes(order("Bid-1", "0xabcd"), order("Ask-2", "mkér")))
        );
        let restored =
            CreditState::from_storage(policies.as_ref(), times.as_ref(), stored.as_ref()).unwrap();
        assert_eq!(
            state.configure(&peer, &command(" bID-1 "), 101, &anchors),
            Err("CREDIT_ORDER".into())
        );
        assert_eq!(state, restored);
    }

    #[test]
    fn observed_decimals_follow_the_entity_jurisdiction_across_restart() {
        let reference = |decimals| {
            crate::EntityTokenUsdAnchors::from_anchors([TokenUsdAnchor {
                token_id: 1,
                decimals,
                usd_micros: 1_000_000,
            }])
        };
        let book = Value::Object(vec![
            ("pairId".into(), Value::String("1/2".into())),
            ("baseTokenDecimals".into(), stored_number(18).unwrap()),
            ("quoteTokenDecimals".into(), stored_number(8).unwrap()),
            ("bids".into(), Value::Array(vec![])),
            (
                "asks".into(),
                Value::Array(vec![Value::Object(vec![
                    ("orderId".into(), Value::String("ask".into())),
                    ("ownerId".into(), Value::String("maker".into())),
                    ("priceTicks".into(), Value::String("1000000".into())),
                    ("qtyLots".into(), Value::String("1".into())),
                    ("placedAt".into(), stored_number(90).unwrap()),
                ])]),
            ),
        ]);
        let quotes = Value::Object(vec![("1/2".into(), book)]);
        let command = Value::Object(vec![
            ("usdCreditLimitMinor".into(), Value::BigInt(100.into())),
            ("observedQuotes".into(), quotes),
        ]);
        let peer = format!("0x{}", "ab".repeat(32));
        let mut state = CreditState::default();
        assert!(
            state
                .configure(&peer, &command, 100, &reference(6))
                .is_err()
        );
        assert_eq!(state, CreditState::default());
        state
            .configure(&peer, &command, 100, &reference(8))
            .unwrap();
        let other = format!("0x{}", "cd".repeat(32));
        let plain = Value::Object(vec![(
            "usdCreditLimitMinor".into(),
            Value::BigInt(200.into()),
        )]);
        state.configure(&other, &plain, 100, &reference(8)).unwrap();
        let [policies, times, quotes] = state.storage_fields();
        assert_eq!(quotes, None);
        let restored =
            CreditState::from_storage(policies.as_ref(), times.as_ref(), quotes.as_ref()).unwrap();
        let peer_policy = restored.fields[0]
            .as_deref()
            .and_then(|m| m.field(&peer))
            .unwrap();
        assert!(parse_policy(peer_policy, Some(&reference(6))).is_err());
        assert_eq!(
            parse_policy(peer_policy, Some(&reference(8))).unwrap().1[&(1, 2)].quote_decimals,
            8
        );

        let slice = crate::EntityStateSlice::empty(format!("0x{}", "01".repeat(32)), 1);
        let a = xln_rscore_batch::AccountId::from_bytes([0xab; 32]);
        let b = xln_rscore_batch::AccountId::from_bytes([0xcd; 32]);
        let original = restored.contexts(&slice, &reference(8)).unwrap();
        assert_eq!(
            original[&a].market.usd_minor(2, &1.into(), &peer, 110, 100),
            Ok(1.into())
        );
        for shared in [None, command.field("observedQuotes")] {
            let credit =
                CreditState::from_storage(policies.as_ref(), times.as_ref(), shared).unwrap();
            let contexts = credit.contexts(&slice, &reference(6)).unwrap();
            assert_eq!(contexts[&a].policy.usd_limit_minor, Some(100.into()));
            assert_eq!(contexts[&b].policy.usd_limit_minor, Some(200.into()));
            assert_eq!(
                contexts[&a].market.usd_minor(2, &1.into(), &peer, 110, 100),
                Err(xln_rscore_engine::credit_policy::QuoteError::Missing)
            );
            assert_eq!(
                contexts[&b]
                    .market
                    .usd_minor(1, &1.into(), &other, 110, 100),
                Ok(1.into())
            );
        }
    }

    #[test]
    fn multi_hub_observed_quotes_stay_isolated_across_configuration_orders() {
        let book = |price_ticks: &str, id: &str| {
            Value::Object(vec![(
                "1/2".into(),
                Value::Object(vec![
                    ("pairId".into(), Value::String("1/2".into())),
                    ("baseTokenDecimals".into(), stored_number(18).unwrap()),
                    ("quoteTokenDecimals".into(), stored_number(6).unwrap()),
                    ("bids".into(), Value::Array(vec![])),
                    (
                        "asks".into(),
                        Value::Array(vec![Value::Object(vec![
                            ("orderId".into(), Value::String(id.into())),
                            (
                                "ownerId".into(),
                                Value::String(format!("0x{}", "cc".repeat(32))),
                            ),
                            ("priceTicks".into(), Value::String(price_ticks.into())),
                            ("qtyLots".into(), Value::String("5000000".into())),
                            ("placedAt".into(), stored_number(90).unwrap()),
                        ])]),
                    ),
                ]),
            )])
        };
        let cmd = |price_ticks: &str, id: &str| {
            Value::Object(vec![
                (
                    "usdCreditLimitMinor".into(),
                    Value::BigInt(50_000_000_000u64.into()),
                ),
                ("observedQuotes".into(), book(price_ticks, id)),
            ])
        };
        let anchors = crate::EntityTokenUsdAnchors::from_anchors([TokenUsdAnchor {
            token_id: 1,
            decimals: 6,
            usd_micros: 1_000_000,
        }]);
        let hub_a = format!("0x{}", "aa".repeat(32));
        let hub_b = format!("0x{}", "bb".repeat(32));
        let mut ab = CreditState::default();
        ab.configure(&hub_a, &cmd("2000000000", "ask-a"), 100, &anchors)
            .unwrap();
        ab.configure(&hub_b, &cmd("1000000000", "ask-b"), 100, &anchors)
            .unwrap();
        let mut ba = CreditState::default();
        ba.configure(&hub_b, &cmd("1000000000", "ask-b"), 100, &anchors)
            .unwrap();
        ba.configure(&hub_a, &cmd("2000000000", "ask-a"), 100, &anchors)
            .unwrap();
        assert_eq!(ab, ba);
        let policies = ab.storage_fields()[0].clone().unwrap();
        assert_eq!(
            parse_policy(policies.field(&hub_a).unwrap(), Some(&anchors))
                .unwrap()
                .1[&(1, 2)]
                .asks[0]
                .price_ticks,
            BigInt::from(2_000_000_000u64)
        );
        assert_eq!(
            parse_policy(policies.field(&hub_b).unwrap(), Some(&anchors))
                .unwrap()
                .1[&(1, 2)]
                .asks[0]
                .price_ticks,
            BigInt::from(1_000_000_000u64)
        );
    }

    #[test]
    fn configure_rejects_future_dated_observed_order_timestamps() {
        let book = Value::Object(vec![(
            "1/2".into(),
            Value::Object(vec![
                ("pairId".into(), Value::String("1/2".into())),
                ("baseTokenDecimals".into(), stored_number(18).unwrap()),
                ("quoteTokenDecimals".into(), stored_number(6).unwrap()),
                ("bids".into(), Value::Array(Vec::new())),
                (
                    "asks".into(),
                    Value::Array(vec![Value::Object(vec![
                        ("orderId".into(), Value::String("future-ask".into())),
                        (
                            "ownerId".into(),
                            Value::String(format!("0x{}", "cc".repeat(32))),
                        ),
                        ("priceTicks".into(), Value::String("2000000000".into())),
                        ("qtyLots".into(), Value::String("5000000".into())),
                        ("placedAt".into(), stored_number(1_000_001).unwrap()),
                    ])]),
                ),
            ]),
        )]);
        let cmd = Value::Object(vec![
            (
                "usdCreditLimitMinor".into(),
                Value::BigInt(50_000_000_000u64.into()),
            ),
            ("observedQuotes".into(), book),
        ]);
        let anchors = crate::EntityTokenUsdAnchors::from_anchors([TokenUsdAnchor {
            token_id: 1,
            decimals: 6,
            usd_micros: 1_000_000,
        }]);
        let mut state = CreditState::default();
        assert_eq!(
            state.configure(&format!("0x{}", "aa".repeat(32)), &cmd, 1_000_000, &anchors),
            Err("CREDIT_ORDER".into())
        );
    }

    #[test]
    fn configure_rejects_stale_expected_policy_fingerprint() {
        let peer = format!("0x{}", "bb".repeat(32));
        let anchors = crate::EntityTokenUsdAnchors::from_anchors([TokenUsdAnchor {
            token_id: 1,
            decimals: 6,
            usd_micros: 1_000_000,
        }]);
        let mut state = CreditState::default();
        let first = Value::Object(vec![
            (
                "usdCreditLimitMinor".into(),
                Value::BigInt(50_000_000_000u64.into()),
            ),
            (
                "expectedPolicyFingerprint".into(),
                Value::String("unconfigured".into()),
            ),
        ]);
        state.configure(&peer, &first, 1_000, &anchors).unwrap();
        let stale = Value::Object(vec![
            ("usdCreditLimitMinor".into(), Value::BigInt(0u64.into())),
            (
                "expectedPolicyFingerprint".into(),
                Value::String("unconfigured".into()),
            ),
        ]);
        assert_eq!(
            state.configure(&peer, &stale, 2_000, &anchors),
            Err("ACCOUNT_CREDIT_POLICY_STALE_REVISION".into())
        );
        let expected_fp = "v1|usd=50000000000|age=|fee=|ts=1000|caps=";
        let valid = Value::Object(vec![
            ("usdCreditLimitMinor".into(), Value::BigInt(0u64.into())),
            (
                "expectedPolicyFingerprint".into(),
                Value::String(expected_fp.into()),
            ),
        ]);
        state.configure(&peer, &valid, 2_000, &anchors).unwrap();
    }

    #[test]
    fn full_replace_without_fingerprint_clears_omitted_fee_bps() {
        let peer = format!("0x{}", "cc".repeat(32));
        let anchors = crate::EntityTokenUsdAnchors::from_anchors([TokenUsdAnchor {
            token_id: 1,
            decimals: 6,
            usd_micros: 1_000_000,
        }]);
        let mut state = CreditState::default();
        let initial = Value::Object(vec![
            (
                "usdCreditLimitMinor".into(),
                Value::BigInt(50_000_000_000u64.into()),
            ),
            (
                "maxRebalanceFeeBps".into(),
                Value::Number(xln_rscore_protocol::CanonicalNumber::from_u16(100)),
            ),
        ]);
        state.configure(&peer, &initial, 1_000, &anchors).unwrap();
        assert_eq!(state.max_rebalance_fee_bps(&peer).unwrap(), 100);
        let replace = Value::Object(vec![(
            "usdCreditLimitMinor".into(),
            Value::BigInt(50_000_000_000u64.into()),
        )]);
        state.configure(&peer, &replace, 2_000, &anchors).unwrap();
        assert_eq!(
            state.max_rebalance_fee_bps(&peer).unwrap(),
            DEFAULT_MAX_REBALANCE_FEE_BPS
        );
    }

    #[test]
    fn contexts_share_default_market_arc_across_policies_without_peer_quotes() {
        let peer_a = format!("0x{}", "a1".repeat(32));
        let peer_b = format!("0x{}", "b2".repeat(32));
        let anchors = crate::EntityTokenUsdAnchors::from_anchors([TokenUsdAnchor {
            token_id: 1,
            decimals: 6,
            usd_micros: 1_000_000,
        }]);
        let mut state = CreditState::default();
        let policy = Value::Object(vec![(
            "usdCreditLimitMinor".into(),
            Value::BigInt(50_000_000_000u64.into()),
        )]);
        state.configure(&peer_a, &policy, 1_000, &anchors).unwrap();
        state.configure(&peer_b, &policy, 1_000, &anchors).unwrap();
        let mut slice = crate::EntityStateSlice::empty(format!("0x{}", "01".repeat(32)), 1);
        slice.credit = state;
        let contexts = slice.credit.contexts(&slice, &anchors).unwrap();
        let id_a = xln_rscore_batch::AccountId::from_bytes([0xa1; 32]);
        let id_b = xln_rscore_batch::AccountId::from_bytes([0xb2; 32]);
        assert!(Arc::ptr_eq(
            &contexts[&id_a].market,
            &contexts[&id_b].market
        ));
    }

    #[test]
    fn policy_fingerprint_includes_canonical_observed_quotes_digest() {
        let peer = format!("0x{}", "dd".repeat(32));
        let owner = format!("0x{}", "cc".repeat(32));
        let anchors = crate::EntityTokenUsdAnchors::from_anchors([TokenUsdAnchor {
            token_id: 1,
            decimals: 6,
            usd_micros: 1_000_000,
        }]);
        let order_for = |id: &str, owner_id: &str, price_ticks: &str| {
            Value::Object(vec![
                ("orderId".into(), Value::String(id.into())),
                ("ownerId".into(), Value::String(owner_id.into())),
                ("priceTicks".into(), Value::String(price_ticks.into())),
                ("qtyLots".into(), Value::String("5000000".into())),
                ("placedAt".into(), stored_number(900).unwrap()),
            ])
        };
        let make_order = |id: &str, price_ticks: &str| order_for(id, &owner, price_ticks);
        let make_cmd = |asks: Vec<Value>| {
            Value::Object(vec![
                (
                    "usdCreditLimitMinor".into(),
                    Value::BigInt(50_000_000_000u64.into()),
                ),
                (
                    "observedQuotes".into(),
                    Value::Object(vec![(
                        "1/2".into(),
                        Value::Object(vec![
                            ("pairId".into(), Value::String("1/2".into())),
                            ("baseTokenDecimals".into(), stored_number(18).unwrap()),
                            ("quoteTokenDecimals".into(), stored_number(6).unwrap()),
                            ("bids".into(), Value::Array(vec![])),
                            ("asks".into(), Value::Array(asks)),
                        ]),
                    )]),
                ),
            ])
        };
        let mut state_a = CreditState::default();
        state_a
            .configure(
                &peer,
                &make_cmd(vec![
                    make_order("ask-2", "2000000000"),
                    make_order("ask-1", "1000000000"),
                ]),
                1_000,
                &anchors,
            )
            .unwrap();
        let mut state_b = CreditState::default();
        state_b
            .configure(
                &peer,
                &make_cmd(vec![
                    make_order("ask-1", "1000000000"),
                    make_order("ask-2", "2000000000"),
                ]),
                1_000,
                &anchors,
            )
            .unwrap();
        let fp_a = format_creditor_policy_fingerprint(
            state_a.fields[0].as_deref().and_then(|m| m.field(&peer)),
        )
        .unwrap();
        let fp_b = format_creditor_policy_fingerprint(
            state_b.fields[0].as_deref().and_then(|m| m.field(&peer)),
        )
        .unwrap();
        let expected_canonical = format!(
            "1/2:18/6:B[]:A[ask-1,{owner},1000000000,5000000,900;ask-2,{owner},2000000000,5000000,900]"
        );
        let expected_digest = format!(
            "0x{}",
            hex::encode(Keccak256::digest(expected_canonical.as_bytes()))
        );
        assert_eq!(
            fp_a,
            format!("v1|usd=50000000000|age=|fee=|ts=1000|caps=|quotes={expected_digest}")
        );
        assert_eq!(fp_a, fp_b);

        let mut state_c = CreditState::default();
        state_c
            .configure(
                &peer,
                &make_cmd(vec![
                    make_order("ask-1", "1000000000"),
                    make_order("ask-2", "2500000000"),
                ]),
                1_000,
                &anchors,
            )
            .unwrap();
        let fp_c = format_creditor_policy_fingerprint(
            state_c.fields[0].as_deref().and_then(|m| m.field(&peer)),
        )
        .unwrap();
        assert_ne!(fp_a, fp_c);

        // Same timestamp, different order and owner IDs. A stale edit must fail.
        assert_eq!(escape_observed_id("%[,;|]"), "%25%5B%2C%3B%7C%5D");
        let mut state = CreditState::default();
        let first = make_cmd(vec![make_order("desk,west", "1000000000")]);
        state.configure(&peer, &first, 1_000, &anchors).unwrap();
        let prior = format_creditor_policy_fingerprint(
            state.fields[0].as_deref().and_then(|m| m.field(&peer)),
        )
        .unwrap();
        let second = make_cmd(vec![order_for(
            "desk",
            &format!("west,{owner}"),
            "1000000000",
        )]);
        state.configure(&peer, &second, 1_000, &anchors).unwrap();
        let edit = Value::Object(vec![
            ("usdCreditLimitMinor".into(), Value::BigInt(100.into())),
            ("expectedPolicyFingerprint".into(), Value::String(prior)),
        ]);
        assert_eq!(
            state.configure(&peer, &edit, 1_001, &anchors),
            Err("ACCOUNT_CREDIT_POLICY_STALE_REVISION".into())
        );
    }
}
