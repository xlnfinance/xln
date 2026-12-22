//! Exact path-keyed restore of live orderbook headers and Patricia page trees.

use std::collections::{BTreeMap, BTreeSet};

use crate::json_read::{InvalidJson, bigint, exact_fields, object, unsigned, unsigned_usize};
use num_bigint::{BigInt, Sign};
use serde_json::{Map, Value};
use thiserror::Error;
use xln_rscore_entity_kernel::{
    BookPricePageEntrySnapshot, BookPricePageSnapshot, BookStateSnapshot,
    OrderbookConsensusMetadata, OrderbookStateSnapshot,
};
use xln_rscore_protocol::PersistentRadixMap;
use xln_rscore_protocol::hex_util::is_canonical_hex;

use crate::radix_branch::verify_radix_branches;
use crate::{StorageMessagePackError, decode_storage_payload};

use super::orderbook_accounts::RestoredOrderbookAccounts;
use super::orderbook_metadata::{OrderbookMetadataRestoreError, hydrate_orderbook_metadata};

const HEADER_TAG: u8 = 0x23;
const BRANCH_TAG: u8 = 0x2d;
const LEAF_TAG: u8 = 0x2e;
const BOOK_PAGE_CAPACITY: usize = 16;
const MAX_ORDERS_PER_PAIR: usize = 10_000;

#[derive(Debug, Error)]
pub enum OrderbookGraphRestoreError {
    #[error("RRS_RESTORE_ORDERBOOK_GRAPH:{0}")]
    Invalid(#[from] InvalidJson),
    #[error(transparent)]
    Storage(#[from] StorageMessagePackError),
    #[error(transparent)]
    Metadata(#[from] OrderbookMetadataRestoreError),
    #[error("RRS_RESTORE_ORDERBOOK_RADIX:{0}")]
    Radix(String),
}

fn invalid(detail: impl Into<String>) -> OrderbookGraphRestoreError {
    OrderbookGraphRestoreError::Invalid(InvalidJson(detail.into()))
}

fn digest_text(
    value: &Value,
    bytes: usize,
    path: &str,
) -> Result<String, OrderbookGraphRestoreError> {
    let value = value
        .as_str()
        .filter(|value| is_canonical_hex(value, bytes))
        .ok_or_else(|| invalid(format!("DIGEST:{path}")))?;
    Ok(value.to_owned())
}

fn parse_digest(value: &str) -> Result<[u8; 32], OrderbookGraphRestoreError> {
    xln_rscore_protocol::hex_util::decode_hex_array_ascii::<32>(value)
        .ok_or_else(|| invalid("ROOT"))
}

fn read_pair(key: &[u8], offset: usize) -> Result<(String, usize), OrderbookGraphRestoreError> {
    let length = key
        .get(offset..offset.saturating_add(2))
        .and_then(|value| <[u8; 2]>::try_from(value).ok())
        .map(u16::from_be_bytes)
        .map(usize::from)
        .filter(|value| *value > 0)
        .ok_or_else(|| invalid("PAIR_KEY"))?;
    let start = offset.saturating_add(2);
    let end = start.saturating_add(length);
    let pair = key
        .get(start..end)
        .and_then(|value| std::str::from_utf8(value).ok())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid("PAIR_KEY"))?;
    Ok((pair.to_owned(), end))
}

fn owner_prefix(
    tag: u8,
    owner: &[u8; 32],
    pair: &str,
    side: u8,
) -> Result<Vec<u8>, OrderbookGraphRestoreError> {
    let pair = pair.as_bytes();
    let length = u16::try_from(pair.len()).map_err(|_| invalid("PAIR_LENGTH"))?;
    if pair.is_empty() {
        return Err(invalid("PAIR_LENGTH"));
    }
    let mut output = Vec::with_capacity(36 + pair.len());
    output.push(tag);
    output.extend_from_slice(owner);
    output.extend_from_slice(&length.to_be_bytes());
    output.extend_from_slice(pair);
    output.push(side);
    Ok(output)
}

fn page_key(payload: &[u8]) -> Result<(BigInt, u16), OrderbookGraphRestoreError> {
    let length = payload
        .first()
        .copied()
        .map(usize::from)
        .filter(|value| *value > 0)
        .ok_or_else(|| invalid("PAGE_KEY"))?;
    if payload.len() != length.saturating_add(3) || payload[1] == 0 {
        return Err(invalid("PAGE_KEY"));
    }
    let sequence = payload
        .get(payload.len().saturating_sub(2)..)
        .and_then(|value| <[u8; 2]>::try_from(value).ok())
        .map(u16::from_be_bytes)
        .ok_or_else(|| invalid("PAGE_KEY"))?;
    Ok((
        BigInt::from_bytes_be(Sign::Plus, &payload[1..1 + length]),
        sequence,
    ))
}

fn page_entry(
    value: &Value,
    slot: usize,
) -> Result<Option<BookPricePageEntrySnapshot>, OrderbookGraphRestoreError> {
    if value.is_null() {
        return Ok(None);
    }
    let value = object(value, "page.entry")?;
    exact_fields(
        value,
        &["orderId", "ownerId", "qtyLots", "seq"],
        "page.entry",
    )?;
    let order_id = value["orderId"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(format!("PAGE_ORDER:{slot}")))?
        .to_owned();
    let owner_id = value["ownerId"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(format!("PAGE_OWNER:{slot}")))?
        .to_owned();
    Ok(Some(BookPricePageEntrySnapshot {
        order_id,
        owner_id,
        qty_lots: bigint(&value["qtyLots"], "page.qtyLots")?,
        seq: unsigned(&value["seq"], "page.seq")?,
    }))
}

fn page_snapshot(
    value: &Value,
    key: &[u8],
) -> Result<BookPricePageSnapshot, OrderbookGraphRestoreError> {
    let (price_ticks, page_sequence) = page_key(key)?;
    let value = object(value, "page")?;
    exact_fields(
        value,
        &["headSlot", "nextSlot", "liveCount", "totalQtyLots", "slots"],
        "page",
    )?;
    let slots = value["slots"]
        .as_array()
        .filter(|value| value.len() == BOOK_PAGE_CAPACITY)
        .ok_or_else(|| invalid("PAGE_SLOTS"))?
        .iter()
        .enumerate()
        .map(|(slot, value)| page_entry(value, slot))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(BookPricePageSnapshot {
        price_ticks,
        page_sequence,
        head_slot: unsigned_usize(&value["headSlot"], "page.headSlot")?,
        next_slot: unsigned_usize(&value["nextSlot"], "page.nextSlot")?,
        live_count: unsigned_usize(&value["liveCount"], "page.liveCount")?,
        total_qty_lots: bigint(&value["totalQtyLots"], "page.totalQtyLots")?,
        slots,
    })
}

fn restore_page_tree(
    rows: &BTreeMap<Vec<u8>, Vec<u8>>,
    owner: &[u8; 32],
    pair: &str,
    side: u8,
    expected_root: &str,
    expected_count: usize,
    used: &mut BTreeSet<Vec<u8>>,
) -> Result<Vec<BookPricePageSnapshot>, OrderbookGraphRestoreError> {
    let leaf_prefix = owner_prefix(LEAF_TAG, owner, pair, side)?;
    let mut leaves = Vec::new();
    let mut tree = PersistentRadixMap::empty();
    for (storage_key, bytes) in rows
        .range(leaf_prefix.clone()..)
        .take_while(|(key, _)| key.starts_with(&leaf_prefix))
    {
        let key = storage_key
            .get(leaf_prefix.len()..)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| invalid("LEAF_KEY"))?;
        let value = decode_storage_payload(bytes)?;
        let page = page_snapshot(&value, key)?;
        tree = tree
            .updated(
                key.to_vec(),
                (),
                page.digest().map_err(|error| invalid(error.to_string()))?,
            )
            .map_err(|error| OrderbookGraphRestoreError::Radix(error.to_string()))?;
        leaves.push(page);
        used.insert(storage_key.clone());
    }
    let expected_root_bytes = parse_digest(expected_root)?;
    if tree.len() != expected_count || tree.root_hash() != expected_root_bytes {
        return Err(invalid(format!("TREE_ROOT:{pair}:{side}")));
    }
    let branch_prefix = owner_prefix(BRANCH_TAG, owner, pair, side)?;
    verify_radix_branches(rows, &branch_prefix, &tree, used).map_err(invalid)?;
    Ok(leaves)
}

fn header(
    value: &Value,
) -> Result<(BookStateSnapshot, String, usize, String, usize), OrderbookGraphRestoreError> {
    let value = object(value, "header")?;
    exact_fields(
        value,
        &[
            "params",
            "bidRootHash",
            "bidLeafCount",
            "askRootHash",
            "askLeafCount",
            "nextSeq",
            "tradeCount",
            "tradeQtySum",
            "lastTradePriceTicks",
            "lastAcceptedUsdAskPriceTicks",
            "eventHash",
            "commitmentHash",
        ],
        "header",
    )?;
    let params = object(&value["params"], "header.params")?;
    exact_fields(
        params,
        &["bucketWidthTicks", "maxOrders", "stpPolicy"],
        "header.params",
    )?;
    let stp_policy = unsigned(&params["stpPolicy"], "header.stpPolicy")?;
    if stp_policy > 1 {
        return Err(invalid("HEADER_STP_POLICY"));
    }
    let bid_root = digest_text(&value["bidRootHash"], 32, "header.bidRootHash")?;
    let ask_root = digest_text(&value["askRootHash"], 32, "header.askRootHash")?;
    let bid_count = unsigned_usize(&value["bidLeafCount"], "header.bidLeafCount")?;
    let ask_count = unsigned_usize(&value["askLeafCount"], "header.askLeafCount")?;
    Ok((
        BookStateSnapshot {
            bucket_width_ticks: bigint(&params["bucketWidthTicks"], "header.bucketWidthTicks")?,
            stp_policy: u8::try_from(stp_policy).map_err(|_| invalid("HEADER_STP_POLICY"))?,
            max_orders: unsigned_usize(&params["maxOrders"], "header.maxOrders")?,
            next_seq: unsigned(&value["nextSeq"], "header.nextSeq")?,
            trade_count: unsigned(&value["tradeCount"], "header.tradeCount")?,
            trade_qty_sum: bigint(&value["tradeQtySum"], "header.tradeQtySum")?,
            last_trade_price_ticks: bigint(
                &value["lastTradePriceTicks"],
                "header.lastTradePriceTicks",
            )?,
            last_accepted_usd_ask_price_ticks: bigint(
                &value["lastAcceptedUsdAskPriceTicks"],
                "header.lastAcceptedUsdAskPriceTicks",
            )?,
            event_hash: bigint(&value["eventHash"], "header.eventHash")?,
            bid_pages: Vec::new(),
            ask_pages: Vec::new(),
            expected_bid_pages_root: bid_root.clone(),
            expected_ask_pages_root: ask_root.clone(),
            expected_commitment_hash: digest_text(
                &value["commitmentHash"],
                32,
                "header.commitmentHash",
            )?,
        },
        bid_root,
        bid_count,
        ask_root,
        ask_count,
    ))
}

pub struct HydratedOrderbook {
    pub snapshot: OrderbookStateSnapshot,
    pub metadata: OrderbookConsensusMetadata,
}

pub fn hydrate_orderbook_graph(
    rows: &BTreeMap<Vec<u8>, Vec<u8>>,
    owner: &[u8; 32],
    core: &Map<String, Value>,
    accounts: RestoredOrderbookAccounts,
) -> Result<Option<HydratedOrderbook>, OrderbookGraphRestoreError> {
    for key in rows.keys().filter(|key| {
        key.first()
            .is_some_and(|tag| [HEADER_TAG, BRANCH_TAG, LEAF_TAG].contains(tag))
    }) {
        if key.get(1..33) != Some(owner.as_slice()) {
            return Err(invalid("FOREIGN_OWNER_ROW"));
        }
    }
    let metadata = hydrate_orderbook_metadata(core)?;
    let header_prefix = [vec![HEADER_TAG], owner.to_vec()].concat();
    let headers = rows
        .range(header_prefix.clone()..)
        .take_while(|(key, _)| key.starts_with(&header_prefix))
        .collect::<Vec<_>>();
    if headers.is_empty() && metadata.is_none() {
        let has_graph_rows = rows.keys().any(|key| {
            key.first()
                .is_some_and(|tag| matches!(*tag, BRANCH_TAG | LEAF_TAG))
        });
        if has_graph_rows {
            return Err(invalid("ORPHAN_TREE_ROWS"));
        }
        return Ok(None);
    }
    let metadata = metadata.ok_or_else(|| invalid("METADATA_MISSING"))?;
    let mut books = BTreeMap::new();
    let mut pair_by_order = BTreeMap::new();
    let mut used = BTreeSet::new();
    for (key, bytes) in headers {
        let (pair, end) = read_pair(key, header_prefix.len())?;
        if end != key.len() {
            return Err(invalid("HEADER_KEY_TRAILING"));
        }
        let (mut snapshot, bid_root, bid_count, ask_root, ask_count) =
            header(&decode_storage_payload(bytes)?)?;
        if snapshot.max_orders != MAX_ORDERS_PER_PAIR {
            return Err(invalid(format!(
                "MAX_ORDERS:{pair}:{}",
                snapshot.max_orders
            )));
        }
        snapshot.bid_pages =
            restore_page_tree(rows, owner, &pair, 0, &bid_root, bid_count, &mut used)?;
        snapshot.ask_pages =
            restore_page_tree(rows, owner, &pair, 1, &ask_root, ask_count, &mut used)?;
        for page in snapshot.bid_pages.iter().chain(&snapshot.ask_pages) {
            for entry in page.slots.iter().flatten() {
                if pair_by_order
                    .insert(entry.order_id.clone(), pair.clone())
                    .is_some()
                {
                    return Err(invalid(format!("ORDER_PAIR_DUPLICATE:{}", entry.order_id)));
                }
            }
        }
        if books.insert(pair.clone(), snapshot).is_some() {
            return Err(invalid(format!("HEADER_DUPLICATE:{pair}")));
        }
        used.insert(key.clone());
    }
    let actual = rows
        .keys()
        .filter(|key| {
            key.first()
                .is_some_and(|tag| [HEADER_TAG, BRANCH_TAG, LEAF_TAG].contains(tag))
        })
        .cloned()
        .collect::<BTreeSet<_>>();
    if actual != used {
        return Err(invalid("UNREACHABLE_ROWS"));
    }
    Ok(Some(HydratedOrderbook {
        snapshot: OrderbookStateSnapshot {
            books,
            pair_dimensions: metadata.pair_dimensions,
            offers: accounts.offers,
            resolving_offers: accounts.resolving_offers,
            pair_by_order,
            max_orders_per_pair: MAX_ORDERS_PER_PAIR,
        },
        metadata: metadata.metadata,
    }))
}

#[cfg(test)]
mod tests {
    use xln_rscore_entity_kernel::BookState;
    use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;
    use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

    use super::*;

    fn text(value: impl Into<String>) -> CanonicalValue {
        CanonicalValue::String(value.into())
    }

    fn number(value: u64) -> CanonicalValue {
        CanonicalValue::Number(CanonicalNumber::try_from_u64(value).expect("safe fixture"))
    }

    fn object(fields: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
        CanonicalValue::Object(
            fields
                .into_iter()
                .map(|(key, value)| (key.to_string(), value))
                .collect(),
        )
    }

    fn decoded(value: CanonicalValue) -> Value {
        crate::decode_storage_payload(
            &crate::encode_storage_payload(&value).expect("encode fixture"),
        )
        .expect("decode fixture")
    }

    fn metadata(owner: &[u8; 32]) -> Map<String, Value> {
        let owner = hex(owner);
        let profile = object(vec![
            ("entityId", text(&owner)),
            ("name", text("hub")),
            (
                "spreadDistribution",
                object(vec![
                    ("makerBps", number(0)),
                    ("takerBps", number(0)),
                    ("hubBps", number(10_000)),
                    ("makerReferrerBps", number(0)),
                    ("takerReferrerBps", number(0)),
                ]),
            ),
            ("referenceTokenId", number(1)),
            ("usdQuoteAuthorityEntityId", text(&owner)),
            ("minTradeSize", CanonicalValue::BigInt(BigInt::from(0))),
            ("supportedPairs", CanonicalValue::Array(vec![text("1/2")])),
        ]);
        Map::from_iter([
            ("orderbookHubProfile".into(), decoded(profile)),
            (
                "orderbookReferrals".into(),
                decoded(CanonicalValue::Map(Vec::new())),
            ),
            (
                "orderbookPairDimensions".into(),
                decoded(CanonicalValue::Map(vec![(
                    text("1/2"),
                    object(vec![
                        ("baseTokenDecimals", number(18)),
                        ("quoteTokenDecimals", number(6)),
                    ]),
                )])),
            ),
        ])
    }

    #[test]
    fn empty_live_book_header_restores_exact_commitment() {
        let owner = [0x11; 32];
        let book = BookState::empty(MAX_ORDERS_PER_PAIR, 1);
        let snapshot = book.snapshot().expect("snapshot empty book");
        let header = object(vec![
            (
                "params",
                object(vec![
                    ("bucketWidthTicks", CanonicalValue::BigInt(BigInt::from(1))),
                    ("maxOrders", number(MAX_ORDERS_PER_PAIR as u64)),
                    ("stpPolicy", number(1)),
                ]),
            ),
            ("bidRootHash", text(snapshot.expected_bid_pages_root)),
            ("bidLeafCount", number(0)),
            ("askRootHash", text(snapshot.expected_ask_pages_root)),
            ("askLeafCount", number(0)),
            ("nextSeq", number(snapshot.next_seq)),
            ("tradeCount", number(snapshot.trade_count)),
            (
                "tradeQtySum",
                CanonicalValue::BigInt(snapshot.trade_qty_sum),
            ),
            (
                "lastTradePriceTicks",
                CanonicalValue::BigInt(snapshot.last_trade_price_ticks),
            ),
            (
                "lastAcceptedUsdAskPriceTicks",
                CanonicalValue::BigInt(snapshot.last_accepted_usd_ask_price_ticks),
            ),
            ("eventHash", CanonicalValue::BigInt(snapshot.event_hash)),
            ("commitmentHash", text(snapshot.expected_commitment_hash)),
        ]);
        let pair = "1/2";
        let mut key = vec![HEADER_TAG];
        key.extend_from_slice(&owner);
        key.extend_from_slice(&(pair.len() as u16).to_be_bytes());
        key.extend_from_slice(pair.as_bytes());
        let rows = BTreeMap::from([(
            key,
            crate::encode_storage_payload(&header).expect("encode header"),
        )]);
        let restored = hydrate_orderbook_graph(
            &rows,
            &owner,
            &metadata(&owner),
            RestoredOrderbookAccounts {
                offers: BTreeMap::new(),
                resolving_offers: BTreeSet::new(),
            },
        )
        .expect("restore exact empty book")
        .expect("orderbook present");
        assert_eq!(restored.snapshot.books.len(), 1);
        assert_eq!(restored.snapshot.pair_dimensions.len(), 1);
    }

    #[test]
    fn orphan_page_tree_without_metadata_is_rejected() {
        let owner = [0x11; 32];
        let mut key = vec![LEAF_TAG];
        key.extend_from_slice(&owner);
        key.extend_from_slice(&[0, 1, b'x', 0, 1, 1]);
        let rows = BTreeMap::from([(key, vec![0x03, 0x80])]);
        let error = match hydrate_orderbook_graph(
            &rows,
            &owner,
            &Map::new(),
            RestoredOrderbookAccounts {
                offers: BTreeMap::new(),
                resolving_offers: BTreeSet::new(),
            },
        ) {
            Ok(_) => panic!("orphan tree must fail"),
            Err(error) => error,
        };
        assert!(error.to_string().contains("ORPHAN_TREE_ROWS"));
    }
}
