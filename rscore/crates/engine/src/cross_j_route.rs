//! Canonical cross-jurisdiction route and route hash (TS
//! `withCanonicalCrossJurisdictionRouteHash`). One implementation serves the
//! Account layer (pull-lock admission rejects a non-canonical route, like TS)
//! and the Entity kernel.
pub use crate::tx::handlers::cross_j_route_shape::validate as require_route_shape;

/// TS `isCrossJurisdictionOpeningRoute`.
pub fn is_opening_route(route: &CanonicalValue) -> bool {
    matches!(route, CanonicalValue::Object(fields) if crate::tx::handlers::cross_j_route_shape::is_opening(fields))
}
use ethabi::Token;
use ethabi::ethereum_types::U256;
use num_bigint::{BigInt, BigUint, Sign};
use sha3::{Digest as _, Keccak256};
use xln_rscore_protocol::hex_util::encode_hex_lower as hex;
use xln_rscore_protocol::{CanonicalValue, trim_ecmascript};

/// Why an order between two networks did not open: one text for the wire, the state and people.
/// TS `CROSS_J_OPENING_REFUSALS`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpeningRefusal {
    NoPermission,
    TooLate,
    Alone,
    Invalid,
    NoMoney,
    AboveLimit,
    Refused,
}

impl OpeningRefusal {
    pub const ALL: [Self; 7] = [
        Self::NoPermission,
        Self::TooLate,
        Self::Alone,
        Self::Invalid,
        Self::NoMoney,
        Self::AboveLimit,
        Self::Refused,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NoPermission => "no-permission",
            Self::TooLate => "too-late",
            Self::Alone => "alone",
            Self::Invalid => "invalid",
            Self::NoMoney => "no-money",
            Self::AboveLimit => "above-limit",
            Self::Refused => "refused",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|reason| reason.as_str() == value)
    }

    /// A leg that has no room: the user pays the source leg, so money is missing. The hub pays the
    /// target leg, so a limit is reached.
    pub fn without_room(leg: Option<&str>) -> Self {
        if leg == Some("source") {
            Self::NoMoney
        } else {
            Self::AboveLimit
        }
    }
}

/// The worst case for putting evidence on a chain. Every window in which somebody has to do it is
/// this long. TS `RESPONSE_SECONDS`.
pub const RESPONSE_SECONDS: u32 = 24 * 60 * 60;
/// The largest book row is ten to this power of lots. TS `MAX_ORDERBOOK_QTY_LOTS`.
pub const MAX_BOOK_QTY_LOTS_POWER: u32 = 24;

/// How long an order may take to open, and how often a route that something still names is looked at again.
const DAY_MS: u64 = 24 * 60 * 60 * 1_000;
/// TS `CROSS_J_ROUTE_RECHECK_MS`.
pub const ROUTE_RECHECK_MS: u64 = DAY_MS;

/// When a Pull of that leg takes no more evidence, in seconds. TS `crossJPullWindowEnd`.
///
/// An order has no term, and its Pulls name no time. The one way to remove it: the user asks the Hub, the Hub commands
/// the orderbook and closes both Pulls, and if the Hub does not answer, the user starts a dispute. Only a dispute runs
/// a clock. The user must be online for it, and no watchtower takes part. Why, and what the windows are for, is written
/// in core/extensions/cross-j/deadlines.ts and proved in proofs/lean/CrossJ.lean (`order_never_expires`,
/// `short_source_window_loses`, `short_target_window_loses`).
pub const fn pull_window_end(is_source: bool, dispute_start: u64) -> u64 {
    let days = if is_source { 1 } else { 3 };
    dispute_start.saturating_add(days * RESPONSE_SECONDS as u64)
}

/// Whether a Source reveal of that second pays nothing: the contract reads a slot that rose after the window as zero.
/// TS `isCrossJSourceRevealLate`.
pub fn is_source_reveal_late(dispute_start: Option<u64>, revealed_at: u64) -> bool {
    dispute_start.is_some_and(|start| start > 0 && revealed_at > pull_window_end(true, start))
}

/// After this second the Source ratio is final, so the user pays for one copy to Target. TS `crossJCarryAfter`.
pub const fn carry_after(target_dispute_start: u64) -> u64 {
    pull_window_end(false, target_dispute_start).saturating_sub(RESPONSE_SECONDS as u64)
}

/// Until this moment the order can still open. It says nothing about how long an open order rests. TS
/// `crossJOpeningEnd`.
pub fn opening_end_ms(route: &CanonicalValue) -> Option<u64> {
    unsigned(route, "createdAt").map(|created_at| created_at.saturating_add(DAY_MS))
}

/// TS `isCrossJOpeningLate`.
pub fn is_opening_late(route: &CanonicalValue, now_ms: u64) -> bool {
    opening_end_ms(route).is_some_and(|end| now_ms >= end)
}

/// Why no order created at that time can open at `now_ms`. TS `crossJOpeningTimeError`.
pub fn opening_time_error(route: &CanonicalValue, now_ms: u64) -> Option<&'static str> {
    if is_opening_late(route, now_ms) {
        return Some("too late to open its Pulls");
    }
    unsigned(route, "createdAt")
        .is_some_and(|created_at| created_at > now_ms.saturating_add(DAY_MS))
        .then_some("the order was created in the future")
}

fn object(value: &CanonicalValue) -> Option<&[(String, CanonicalValue)]> {
    match value {
        CanonicalValue::Object(fields) => Some(fields),
        _ => None,
    }
}

fn object_mut(value: &mut CanonicalValue) -> Option<&mut Vec<(String, CanonicalValue)>> {
    match value {
        CanonicalValue::Object(fields) => Some(fields),
        _ => None,
    }
}

pub(crate) fn field<'a>(value: &'a CanonicalValue, name: &str) -> Option<&'a CanonicalValue> {
    object(value)?
        .iter()
        .find_map(|(key, value)| (key == name).then_some(value))
}

pub fn text<'a>(value: &'a CanonicalValue, name: &str) -> Option<&'a str> {
    match field(value, name)? {
        CanonicalValue::String(value) => Some(value),
        _ => None,
    }
}

fn nested_text<'a>(value: &'a CanonicalValue, parent: &str, name: &str) -> Option<&'a str> {
    text(field(value, parent)?, name)
}

fn unsigned(value: &CanonicalValue, name: &str) -> Option<u64> {
    match field(value, name)? {
        CanonicalValue::Number(value) => value.as_str().parse().ok(),
        _ => None,
    }
}

fn bigint(value: &CanonicalValue, name: &str) -> Option<BigInt> {
    match field(value, name)? {
        CanonicalValue::BigInt(value) => Some(value.clone()),
        CanonicalValue::Number(value) => value.as_str().parse().ok(),
        _ => None,
    }
}

fn required_u32(value: &CanonicalValue, name: &'static str) -> Result<u32, String> {
    unsigned(value, name)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or_else(|| format!("{name}:U32"))
}

fn required_bigint(value: &CanonicalValue, name: &'static str) -> Result<BigInt, String> {
    bigint(value, name).ok_or_else(|| format!("{name}:BIGINT"))
}

fn set(value: &mut CanonicalValue, key: &str, next: CanonicalValue) -> Result<(), String> {
    let fields = object_mut(value).ok_or_else(|| "CROSS_J_OBJECT_REQUIRED".to_string())?;
    if let Some((_, value)) = fields.iter_mut().find(|(field, _)| field == key) {
        *value = next;
    } else {
        fields.push((key.to_string(), next));
    }
    Ok(())
}

fn string(value: impl Into<String>) -> CanonicalValue {
    CanonicalValue::String(value.into())
}

fn normalized(value: &str) -> String {
    trim_ecmascript(value).to_ascii_lowercase()
}

/// TS `toEntityId`: an Entity id is exactly `0x` and 64 lowercase hex digits.
/// A padded or upper-case id is refused, never repaired.
fn entity_id(value: Option<&str>) -> Result<Token, String> {
    let value = value.unwrap_or_default();
    let canonical = value.strip_prefix("0x").is_some_and(|digits| {
        digits.len() == 64
            && digits
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    });
    if !canonical {
        return Err(format!("FINTECH-SAFETY: Invalid EntityId format: {value}"));
    }
    Ok(Token::String(value.to_string()))
}

/// TS canonical liquid tokens (orderbook policy).
pub fn is_canonical_liquid_token(token_id: u32) -> bool {
    matches!(token_id, 1 | 3)
}

pub fn positive_u256(value: &BigInt, name: &'static str) -> Result<U256, String> {
    if value.sign() == Sign::Minus {
        return Err(format!("{name}:NEGATIVE"));
    }
    let bytes = value.to_biguint().unwrap_or_default().to_bytes_be();
    if bytes.len() > 32 {
        return Err(format!("{name}:UINT256"));
    }
    Ok(U256::from_big_endian(&bytes))
}

pub fn signed_u256(value: &BigInt, name: &'static str) -> Result<U256, String> {
    let limit = BigInt::from(1_u8) << 255_u32;
    if value < &-limit.clone() || value >= &limit {
        return Err(format!("{name}:INT256"));
    }
    let bits: BigUint = if value.sign() == Sign::Minus {
        ((BigInt::from(1_u8) << 256_u32) + value)
            .to_biguint()
            .ok_or_else(|| format!("{name}:INT256"))?
    } else {
        value.to_biguint().unwrap_or_default()
    };
    Ok(U256::from_big_endian(&bits.to_bytes_be()))
}

pub fn parse_stack(value: &str) -> Result<(u64, String), String> {
    let normalized = normalized(value);
    let mut parts = normalized.split(':').map(str::to_string);
    let prefix = parts.next().unwrap_or_default();
    let chain = parts.next().unwrap_or_default();
    let address = parts.next().unwrap_or_default();
    if prefix != "stack"
        || parts.next().is_some()
        || address.len() != 42
        || !address.starts_with("0x")
        || !address[2..].bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(format!("CROSS_J_BOOK_JURISDICTION_INVALID:{normalized}"));
    }
    let chain = chain
        .parse::<u64>()
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| format!("CROSS_J_BOOK_JURISDICTION_INVALID:{normalized}"))?;
    Ok((chain, address))
}

pub fn canonical_source_is_base(route: &CanonicalValue) -> Result<bool, String> {
    let source = field(route, "source").ok_or_else(|| "SOURCE_MISSING".to_string())?;
    let target = field(route, "target").ok_or_else(|| "TARGET_MISSING".to_string())?;
    let source_j = text(source, "jurisdiction").ok_or_else(|| "SOURCE_JURISDICTION".to_string())?;
    let target_j = text(target, "jurisdiction").ok_or_else(|| "TARGET_JURISDICTION".to_string())?;
    let source_stack = parse_stack(source_j)?;
    let target_stack = parse_stack(target_j)?;
    let source_token = required_u32(source, "tokenId")?;
    let target_token = required_u32(target, "tokenId")?;
    let (_, _, source_is_base) =
        canonical_market_assets(&source_stack, source_token, &target_stack, target_token);
    Ok(source_is_base)
}

/// Why no book ever accepts this order, whatever its state, or `None`. The Hub asks before it
/// stores the intent, and each Account asks again before it locks money for the order.
/// TS `crossJurisdictionOrderTermsError`.
pub fn order_terms_error(route: &CanonicalValue) -> Result<Option<String>, String> {
    use crate::swap::market::{ORDERBOOK_PRICE_SCALE, lot_scale, token_scale};
    if !text(route, "orderId").is_some_and(crate::swap::is_canonical_offer_id) {
        return Ok(Some(crate::ValidationRejection::SwapOfferId.message()));
    }
    let leg = |name: &str| field(route, name).ok_or_else(|| "LEG_MISSING".to_string());
    let (source, target) = (leg("source")?, leg("target")?);
    let source_is_base = canonical_source_is_base(route)?;
    let (base, quote) = if source_is_base {
        (source, target)
    } else {
        (target, source)
    };
    let terms = |leg: &CanonicalValue| {
        let token = required_u32(leg, "tokenId")?;
        let decimals = xln_rscore_protocol::canonical_token_decimals(token)
            .ok_or_else(|| format!("TOKEN_METADATA_UNAVAILABLE:{token}"))?;
        Ok::<_, String>((required_bigint(leg, "amount")?, decimals))
    };
    let (base_amount, base_decimals) = terms(base)?;
    let lot = lot_scale(base_decimals);
    if base_amount < lot {
        return Ok(Some(format!(
            "Order too small for lot size ({lot} base units)"
        )));
    }
    if &base_amount % &lot != BigInt::from(0) {
        return Ok(Some(format!(
            "Cross-j base amount must align to lot size ({lot} base units)"
        )));
    }
    // The book holds no larger row, and a committed order that it cannot hold would stop the Hub.
    let max_lots = BigInt::from(10_u8).pow(MAX_BOOK_QTY_LOTS_POWER);
    if &base_amount / &lot > max_lots {
        return Ok(Some(format!(
            "Order too large for the book ({max_lots} lots)"
        )));
    }
    let (quote_amount, quote_decimals) = terms(quote)?;
    let numerator = quote_amount * token_scale(base_decimals) * BigInt::from(ORDERBOOK_PRICE_SCALE);
    let denominator = base_amount * token_scale(quote_decimals);
    // A seller's price rounds up, so only a buyer's price can round to nothing.
    let is_priced = numerator >= denominator || (source_is_base && numerator > BigInt::from(0));
    Ok((!is_priced).then(|| {
        "Invalid cross-j price ratio or order too small after canonical quantization".into()
    }))
}

/// TS `deriveCanonicalCrossJurisdictionMarketForLegs` uses liquidity, then lexical
/// asset keys. Book ownership separately compares numeric chain IDs.
pub fn canonical_market_assets(
    source_stack: &(u64, String),
    source_token: u32,
    target_stack: &(u64, String),
    target_token: u32,
) -> (String, String, bool) {
    let source_key = format!("stack:{}:{}:{source_token}", source_stack.0, source_stack.1);
    let target_key = format!("stack:{}:{}:{target_token}", target_stack.0, target_stack.1);
    let source_liquid = is_canonical_liquid_token(source_token);
    let target_liquid = is_canonical_liquid_token(target_token);
    let source_is_base = if source_liquid != target_liquid {
        !source_liquid
    } else {
        source_key <= target_key
    };
    (source_key, target_key, source_is_base)
}

pub fn canonical_book_and_venue(route: &CanonicalValue) -> Result<(String, String), String> {
    let source = field(route, "source").ok_or_else(|| "SOURCE_MISSING".to_string())?;
    let target = field(route, "target").ok_or_else(|| "TARGET_MISSING".to_string())?;
    let source_j = text(source, "jurisdiction").ok_or_else(|| "SOURCE_JURISDICTION".to_string())?;
    let target_j = text(target, "jurisdiction").ok_or_else(|| "TARGET_JURISDICTION".to_string())?;
    let source_stack = parse_stack(source_j)?;
    let target_stack = parse_stack(target_j)?;
    if source_stack == target_stack {
        return Err("DISTINCT_STACKS_REQUIRED".to_string());
    }
    let source_hub = nested_text(route, "source", "counterpartyEntityId")
        .map(normalized)
        .ok_or_else(|| "SOURCE_HUB_MISSING".to_string())?;
    let target_hub = nested_text(route, "target", "entityId")
        .map(normalized)
        .ok_or_else(|| "TARGET_HUB_MISSING".to_string())?;
    let book_owner = if source_stack < target_stack {
        source_hub
    } else {
        target_hub
    };
    let source_token = required_u32(source, "tokenId")?;
    let target_token = required_u32(target, "tokenId")?;
    let (source_key, target_key, source_is_base) =
        canonical_market_assets(&source_stack, source_token, &target_stack, target_token);
    let (base, quote) = if source_is_base {
        (source_key, target_key)
    } else {
        (target_key, source_key)
    };
    Ok((book_owner, format!("cross:{base}/{quote}")))
}

/// The Pull that a `cross_pull_lock` creates: its route alone names the terms. TS `crossJurisdictionLegPull`.
pub fn opening_pull(lock: &CanonicalValue) -> Option<&CanonicalValue> {
    let route = field(lock, "route")?;
    match text(lock, "leg")? {
        "source" => field(route, "sourcePull"),
        "target" => field(route, "targetPull"),
        _ => None,
    }
}

/// Same route-derived IDs, ladder, token, amount and payer direction on both
/// legs prevent a malicious counterparty from flipping the payer sign or
/// inflating a pull while matching `routeHash` (ladder derives from routeHash).
pub fn validate_pull_binding(route: &CanonicalValue) -> Result<(), String> {
    let source = field(route, "sourcePull").ok_or("Cross-j opening pulls missing")?;
    let target = field(route, "targetPull").ok_or("Cross-j opening pulls missing")?;
    let hash = text(route, "routeHash").ok_or("Cross-j route hash missing")?;
    for (leg, pull) in [("source", source), ("target", target)] {
        for name in ["fullHash", "partialRoot"] {
            if !text(pull, name).is_some_and(canonical_pull_hash) {
                return Err("Invalid pull hashladder commitment".into());
            }
        }
        let expected = format!(
            "0x{}",
            hex(&Keccak256::digest(
                format!("xln:cross-j:pull-id:v1:{hash}:{leg}").as_bytes()
            ))
        );
        if text(pull, "pullId") != Some(expected.as_str()) {
            return Err("Cross-j pull ID does not match route".into());
        }
        let route_leg = field(route, leg).ok_or("Cross-j opening pulls missing")?;
        let expected_token = required_u32(route_leg, "tokenId")
            .map_err(|_| "Cross-j pull tokenId does not match route".to_string())?;
        if unsigned(pull, "tokenId") != Some(u64::from(expected_token)) {
            return Err("Cross-j pull tokenId does not match route".into());
        }
        let expected_amount = required_bigint(route_leg, "amount")
            .map_err(|_| "Cross-j pull amount does not match route".to_string())?;
        if expected_amount <= 0.into() || bigint(pull, "amount").as_ref() != Some(&expected_amount)
        {
            return Err("Cross-j pull amount does not match route".into());
        }
        let beneficiary = text(route_leg, "counterpartyEntityId")
            .map(normalized)
            .filter(|value| !value.is_empty())
            .ok_or("Cross-j pull signedAmount does not match route")?;
        let payer = text(route_leg, "entityId")
            .map(normalized)
            .filter(|value| !value.is_empty())
            .ok_or("Cross-j pull signedAmount does not match route")?;
        if beneficiary == payer {
            return Err("Cross-j pull signedAmount does not match route".into());
        }
        let expected_signed = if beneficiary < payer {
            expected_amount
        } else {
            -expected_amount
        };
        if bigint(pull, "signedAmount").as_ref() != Some(&expected_signed) {
            return Err("Cross-j pull signedAmount does not match route".into());
        }
    }
    if text(source, "fullHash") != text(target, "fullHash")
        || text(source, "partialRoot") != text(target, "partialRoot")
    {
        return Err("Cross-j pull ladders do not match".into());
    }
    Ok(())
}

fn canonical_pull_hash(value: &str) -> bool {
    value.len() == 66
        && value.starts_with("0x")
        && value[2..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// What the order is: the terms its user signs. TS `deriveCrossJurisdictionRouteHash`.
pub fn route_hash(route: &CanonicalValue) -> Result<String, String> {
    let s = |value: Option<&str>| Token::String(value.map(normalized).unwrap_or_default());
    let mut tokens = vec![
        Token::String(text(route, "orderId").unwrap_or_default().to_string()),
        s(text(route, "sourceSignerId")),
        s(text(route, "sourceHubSignerId")),
        s(text(route, "targetHubSignerId")),
        s(text(route, "targetSignerId")),
    ];
    for name in ["source", "target"] {
        let leg = field(route, name).ok_or_else(|| format!("{name}:MISSING"))?;
        tokens.extend([
            s(text(leg, "jurisdiction")),
            entity_id(text(leg, "entityId"))?,
            entity_id(text(leg, "counterpartyEntityId"))?,
            Token::Uint(U256::from(required_u32(leg, "tokenId")?)),
            Token::Uint(positive_u256(&required_bigint(leg, "amount")?, "AMOUNT")?),
        ]);
    }
    // The opening deadline must be an exact integer in both engines.
    const LAST_CREATED_MS: u64 = (1_u64 << 53) - 1 - DAY_MS;
    let created_at = unsigned(route, "createdAt")
        .filter(|ms| (1..=LAST_CREATED_MS).contains(ms))
        .ok_or_else(|| "CROSS_J_CREATED_AT_INVALID".to_string())?;
    tokens.push(Token::Uint(U256::from(created_at)));
    Ok(format!(
        "0x{}",
        hex(&Keccak256::digest(ethabi::encode(&tokens)))
    ))
}

pub fn canonical_route(route: &CanonicalValue) -> Result<CanonicalValue, String> {
    if object(route).is_none() {
        return Err("ROUTE_OBJECT".to_string());
    }
    // An order between two Accounts of one chain has no book.
    canonical_book_and_venue(route)?;
    for name in ["source", "target"] {
        let leg = field(route, name).ok_or_else(|| format!("{name}:MISSING"))?;
        if required_bigint(leg, "amount")? <= BigInt::from(0) {
            return Err("AMOUNT_NON_POSITIVE".to_string());
        }
    }
    let expected = route_hash(route)?;
    if let Some(actual) = text(route, "routeHash")
        && normalized(actual) != expected
    {
        let order_id = text(route, "orderId").unwrap_or_default();
        return Err(format!("CROSS_J_ROUTE_HASH_MISMATCH:{order_id}"));
    }
    let mut canonical = route.clone();
    set(&mut canonical, "routeHash", string(expected))?;
    Ok(canonical)
}

#[cfg(test)]
mod deadline_tests {
    use super::*;
    use xln_rscore_protocol::CanonicalNumber;

    #[test]
    fn an_order_larger_than_a_book_row_is_refused_before_any_pull() {
        let object = |fields: Vec<(&str, CanonicalValue)>| {
            CanonicalValue::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
        };
        let leg = |chain: u32, amount: BigInt| {
            object(vec![
                (
                    "jurisdiction",
                    CanonicalValue::String(format!("stack:{chain}:0x{}", "11".repeat(20))),
                ),
                (
                    "tokenId",
                    CanonicalValue::Number(CanonicalNumber::from_u32(1)),
                ),
                ("amount", CanonicalValue::BigInt(amount)),
            ])
        };
        let decimals = xln_rscore_protocol::canonical_token_decimals(1).expect("token");
        let lot = crate::swap::market::lot_scale(decimals);
        let max = BigInt::from(10_u8).pow(MAX_BOOK_QTY_LOTS_POWER);
        let order = |lots: BigInt| {
            object(vec![
                ("orderId", CanonicalValue::String("large".into())),
                ("source", leg(1, &lots * &lot)),
                ("target", leg(2, lots * &lot)),
            ])
        };
        assert_eq!(order_terms_error(&order(max.clone())), Ok(None));
        assert_eq!(
            order_terms_error(&order(&max + 1)),
            Ok(Some(format!("Order too large for the book ({max} lots)")))
        );
    }

    #[test]
    fn a_dispute_opens_the_windows_and_only_the_opening_is_timed_by_the_order() {
        const DAY: u64 = RESPONSE_SECONDS as u64;
        assert_eq!(pull_window_end(true, 100), 100 + DAY);
        assert_eq!(pull_window_end(false, 100), 100 + 3 * DAY);
        assert_eq!(carry_after(100), 100 + 2 * DAY);
        assert!(!is_source_reveal_late(None, u64::MAX));
        assert!(!is_source_reveal_late(Some(100), 100 + DAY));
        assert!(is_source_reveal_late(Some(100), 101 + DAY));

        let created_at = CanonicalNumber::try_from_u64(2 * DAY_MS).unwrap();
        let route = CanonicalValue::Object(vec![(
            "createdAt".into(),
            CanonicalValue::Number(created_at),
        )]);
        assert!(opening_time_error(&route, DAY_MS - 1).is_some());
        assert_eq!(opening_time_error(&route, DAY_MS), None);
        assert_eq!(opening_time_error(&route, 3 * DAY_MS - 1), None);
        assert!(opening_time_error(&route, 3 * DAY_MS).is_some());
    }
}
