use num_bigint::BigInt;
use serde::Deserialize;
use sha2::{Digest as _, Sha256};
use xln_rscore_batch::{ResidentCrossJOpeningAccountView, cross_j_close_order_id};
use xln_rscore_engine::{AccountFrame, AccountTx, canonical_tx_digest, parse_root_hex};
use xln_rscore_entity_kernel::{
    CrossJOpeningProposalSelection, CrossJOpeningSiblingEntityView, EntityCanonicalCollection,
    can_propose_beside_waiting_legs, select_cross_j_opening_proposal,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

const SOURCE_USER: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
const SOURCE_HUB: &str = "0x2222222222222222222222222222222222222222222222222222222222222222";
const TARGET_HUB: &str = "0x3333333333333333333333333333333333333333333333333333333333333333";
const TARGET_USER: &str = "0x4444444444444444444444444444444444444444444444444444444444444444";
const OTHER_TARGET_USER: &str =
    "0x4545454545454545454545454545454545454545454545454545454545454545";
const SECOND_SOURCE_USER: &str =
    "0x1212121212121212121212121212121212121212121212121212121212121212";
const SOURCE_USER_SIGNER: &str = "0x5151515151515151515151515151515151515151";
const SOURCE_HUB_SIGNER: &str = "0x5252525252525252525252525252525252525252";
const TARGET_HUB_SIGNER: &str = "0x5353535353535353535353535353535353535353";
const TARGET_USER_SIGNER: &str = "0x5454545454545454545454545454545454545454";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    version: u64,
    canonical_source: String,
    frame: FrameVector,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FrameVector {
    height: u64,
    timestamp: u64,
    j_height: u64,
    prev_frame_hash: String,
    account_state_root: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    local_role: String,
    local_mempool: Vec<String>,
    sibling_mempool: Vec<String>,
    sibling_pending: Option<Vec<String>>,
    local_room: Option<i64>,
    sibling_room: Option<i64>,
    #[serde(default)]
    local_frozen: bool,
    #[serde(default)]
    sibling_frozen: bool,
    #[serde(default)]
    sibling_event: bool,
    #[serde(default)]
    sibling_disputed: bool,
    second_pending: Option<Vec<String>>,
    expected: Expected,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Expected {
    kind: String,
    selected: Vec<String>,
    selected_tx_digests: Vec<String>,
    work: bool,
    frame_hash: Option<String>,
}

struct Role<'a> {
    entity_id: &'a str,
    signer_id: &'a str,
    account_id: &'a str,
    sibling_role: &'a str,
}

fn role(name: &str) -> Role<'static> {
    match name {
        "source-user" => Role {
            entity_id: SOURCE_USER,
            signer_id: SOURCE_USER_SIGNER,
            account_id: SOURCE_HUB,
            sibling_role: "target-user",
        },
        "source-hub" => Role {
            entity_id: SOURCE_HUB,
            signer_id: SOURCE_HUB_SIGNER,
            account_id: SOURCE_USER,
            sibling_role: "target-hub",
        },
        "target-hub" => Role {
            entity_id: TARGET_HUB,
            signer_id: TARGET_HUB_SIGNER,
            account_id: TARGET_USER,
            sibling_role: "source-hub",
        },
        "target-user" => Role {
            entity_id: TARGET_USER,
            signer_id: TARGET_USER_SIGNER,
            account_id: TARGET_HUB,
            sibling_role: "source-user",
        },
        other => panic!("unknown role {other}"),
    }
}

fn object(entries: impl IntoIterator<Item = (&'static str, CanonicalValue)>) -> CanonicalValue {
    CanonicalValue::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_string(), value))
            .collect(),
    )
}

fn string(value: &str) -> CanonicalValue {
    CanonicalValue::String(value.to_string())
}

fn number(value: u64) -> CanonicalValue {
    CanonicalValue::Number(CanonicalNumber::try_from_u64(value).expect("safe fixture number"))
}

fn repeated_hash(label: &str) -> String {
    let byte = Sha256::digest(label.as_bytes())[0];
    format!("0x{}", format!("{byte:02x}").repeat(32))
}

/// An order whose id ends in `-big` needs a hundred times the room.
fn scaled(order_id: &str, amount: i64) -> i64 {
    amount * if order_id.ends_with("-big") { 100 } else { 1 }
}

fn view(
    role: &Role<'_>,
    mempool: Vec<AccountTx>,
    pending_frame_txs: Option<Vec<AccountTx>>,
    room: Option<i64>,
    frozen: bool,
) -> ResidentCrossJOpeningAccountView {
    let blocked_pull_ids = mempool
        .iter()
        .filter_map(|tx| {
            let AccountTx::CrossPullLock { data } = tx else {
                return None;
            };
            let CanonicalValue::BigInt(amount) = field(data, "amount") else {
                panic!("fixture pull amount")
            };
            (frozen || -amount > BigInt::from(room?)).then(|| text(data, "pullId").to_string())
        })
        .collect();
    ResidentCrossJOpeningAccountView {
        counterparty_entity_id: role.account_id.to_string(),
        has_other_work: mempool.iter().any(|tx| match label(tx).as_str() {
            "ordinary" => !frozen,
            other => other == "submit",
        }),
        closes_can_go: !frozen,
        active: true,
        mempool,
        pending_frame_txs,
        blocked_pull_ids,
    }
}

fn route(order_id: &str) -> CanonicalValue {
    let target_user = if order_id.ends_with("-other") {
        OTHER_TARGET_USER
    } else {
        TARGET_USER
    };
    let source_user = if order_id.ends_with("-second") {
        SECOND_SOURCE_USER
    } else {
        SOURCE_USER
    };
    object([
        ("orderId", string(order_id)),
        (
            "routeHash",
            string(&repeated_hash(&format!("route:{order_id}"))),
        ),
        ("makerEntityId", string(source_user)),
        ("hubEntityId", string(SOURCE_HUB)),
        ("sourceSignerId", string(SOURCE_USER_SIGNER)),
        ("sourceHubSignerId", string(SOURCE_HUB_SIGNER)),
        ("targetHubSignerId", string(TARGET_HUB_SIGNER)),
        ("targetSignerId", string(TARGET_USER_SIGNER)),
        (
            "sourceDisputeConfig",
            object([
                ("leftResponseSeconds", number(10)),
                ("rightResponseSeconds", number(10)),
            ]),
        ),
        (
            "targetDisputeConfig",
            object([
                ("leftResponseSeconds", number(10)),
                ("rightResponseSeconds", number(10)),
            ]),
        ),
        (
            "source",
            object([
                (
                    "jurisdiction",
                    string(&format!("stack:1:0x{}", "61".repeat(20))),
                ),
                ("entityId", string(source_user)),
                ("counterpartyEntityId", string(SOURCE_HUB)),
                ("tokenId", number(1)),
                (
                    "amount",
                    CanonicalValue::BigInt(scaled(order_id, 10).into()),
                ),
            ]),
        ),
        (
            "target",
            object([
                (
                    "jurisdiction",
                    string(&format!("stack:2:0x{}", "62".repeat(20))),
                ),
                ("entityId", string(TARGET_HUB)),
                ("counterpartyEntityId", string(target_user)),
                ("tokenId", number(2)),
                (
                    "amount",
                    CanonicalValue::BigInt(scaled(order_id, 20).into()),
                ),
            ]),
        ),
        ("status", string("intent")),
        ("createdAt", number(1_000)),
        ("updatedAt", number(1_000)),
        ("expiresAt", number(61_000)),
    ])
}

fn tx(label: &str, role_name: &str) -> AccountTx {
    if label == "ordinary" {
        return AccountTx::SwapCancelRequest {
            offer_id: "ordinary".into(),
        };
    }
    if label == "submit" {
        return AccountTx::SettleTransition {
            data: object([
                ("kind", string("submit")),
                ("revision", number(1)),
                ("workspaceHash", string(&format!("0x{}", "74".repeat(32)))),
            ]),
        };
    }
    let (kind, order_id) = label.split_once(':').expect("kind:order fixture label");
    let route = route(order_id);
    if kind == "offer" {
        return AccountTx::SwapOffer {
            offer_id: order_id.to_string(),
            give_token_id: 1,
            give_token_decimals: 6,
            give_amount: scaled(order_id, 10).into(),
            want_token_id: 2,
            want_token_decimals: 6,
            want_amount: scaled(order_id, 20).into(),
            max_fee: BigInt::from(0),
            min_net_receive: scaled(order_id, 20).into(),
            time_in_force: Some(0),
            price_ticks: None,
            cross_jurisdiction: Some(route),
        };
    }
    let source = matches!(role_name, "source-user" | "source-hub");
    let leg = if source { "source" } else { "target" };
    if kind == "close" {
        return close(order_id, leg);
    }
    assert_eq!(kind, "pull", "fixture transaction kind");
    AccountTx::CrossPullLock {
        data: object([
            ("pullId", string(&format!("{order_id}-{leg}"))),
            ("tokenId", number(if source { 1 } else { 2 })),
            (
                "amount",
                CanonicalValue::BigInt(scaled(order_id, if source { -10 } else { -20 }).into()),
            ),
            (
                "fullHash",
                string(&repeated_hash(&format!("full:{order_id}"))),
            ),
            (
                "partialRoot",
                string(&repeated_hash(&format!("partial:{order_id}"))),
            ),
            (
                "crossJurisdiction",
                object([
                    ("orderId", string(order_id)),
                    (
                        "routeHash",
                        string(&repeated_hash(&format!("route:{order_id}"))),
                    ),
                    ("leg", string(leg)),
                ]),
            ),
            ("crossJurisdictionRoute", route),
        ]),
    }
}

fn close(order_id: &str, leg: &str) -> AccountTx {
    AccountTx::CrossPullClose {
        data: object([
            ("pullId", string(&format!("{order_id}-{leg}"))),
            ("binary", string("0x")),
            (
                "proof",
                object([
                    ("orderId", string(order_id)),
                    (
                        "routeHash",
                        string(&repeated_hash(&format!("route:{order_id}"))),
                    ),
                    ("sourcePullId", string(&format!("{order_id}-source"))),
                    ("targetPullId", string(&format!("{order_id}-target"))),
                    ("fillRatio", number(0)),
                    ("cumulativeSourceAmount", CanonicalValue::BigInt(0.into())),
                    ("cumulativeTargetAmount", CanonicalValue::BigInt(0.into())),
                    (
                        "binaryHash",
                        string(&repeated_hash(&format!("binary:{order_id}"))),
                    ),
                    ("closeMode", string("pure_cancel")),
                ]),
            ),
        ]),
    }
}

/// Both Entities know every order of the case, except the one that is gone.
fn open_routes(case: &Case) -> EntityCanonicalCollection {
    let pending = [&case.sibling_pending, &case.second_pending];
    let labels = [&case.local_mempool, &case.sibling_mempool].into_iter();
    let labels = labels.chain(pending.into_iter().flatten()).flatten();
    let orders = labels.filter_map(|label| Some(label.split_once(':')?.1));
    let mut routes = EntityCanonicalCollection::empty();
    for order_id in orders.filter(|order_id| *order_id != "ghost") {
        routes
            .insert(order_id.to_string(), route(order_id))
            .expect("fixture route");
    }
    routes
}

fn label(tx: &AccountTx) -> String {
    if let Some(order_id) = cross_j_close_order_id(tx) {
        return format!("close:{order_id}");
    }
    let data = match tx {
        AccountTx::CrossPullLock { data } => data,
        AccountTx::SwapOffer {
            cross_jurisdiction: Some(data),
            ..
        } => return format!("offer:{}", text(data, "orderId")),
        AccountTx::SettleTransition { .. } => return "submit".into(),
        _ => return "ordinary".into(),
    };
    let binding = field(data, "crossJurisdiction");
    format!("pull:{}", text(binding, "orderId"))
}

fn field<'a>(value: &'a CanonicalValue, name: &str) -> &'a CanonicalValue {
    let CanonicalValue::Object(fields) = value else {
        panic!("fixture object")
    };
    fields
        .iter()
        .find_map(|(key, value)| (key == name).then_some(value))
        .unwrap_or_else(|| panic!("fixture field {name}"))
}

fn text<'a>(value: &'a CanonicalValue, name: &str) -> &'a str {
    let CanonicalValue::String(value) = field(value, name) else {
        panic!("fixture text {name}")
    };
    value
}

fn digest(tx: &AccountTx) -> String {
    format!(
        "0x{}",
        hex::encode(canonical_tx_digest(tx).expect("canonical transaction digest"))
    )
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/cross-j-opening/parity-v1.json"
    )))
    .expect("TypeScript cross-J opening fixture")
}

#[test]
fn rust_selector_matches_every_typescript_cross_j_opening_vector() {
    let fixture = fixture();
    assert_eq!(fixture.version, 1);
    assert_eq!(
        fixture.canonical_source,
        "TypeScript selectCrossJOpeningAccountProposalTxs"
    );
    assert_eq!(fixture.cases.len(), 35);

    for case in fixture.cases {
        let local = role(&case.local_role);
        let sibling = role(local.sibling_role);
        let routes = open_routes(&case);
        let local_txs = case
            .local_mempool
            .iter()
            .map(|label| tx(label, &case.local_role))
            .collect::<Vec<_>>();
        let sibling_txs = case
            .sibling_mempool
            .iter()
            .map(|label| tx(label, local.sibling_role))
            .collect::<Vec<_>>();
        let pending = case.sibling_pending.as_ref().map(|labels| {
            labels
                .iter()
                .map(|label| tx(label, local.sibling_role))
                .collect::<Vec<_>>()
        });
        let mut sibling_account = view(
            &sibling,
            sibling_txs,
            pending,
            case.sibling_room,
            case.sibling_frozen,
        );
        sibling_account.active = !case.sibling_disputed;
        let mut siblings = vec![CrossJOpeningSiblingEntityView {
            entity_id: sibling.entity_id.to_string(),
            signer_id: sibling.signer_id.to_string(),
            routes: Some(routes.clone()),
            accounts: vec![sibling_account],
            has_pending_j_event: case.sibling_event,
        }];
        if let Some(labels) = &case.second_pending {
            let frozen = labels.iter().map(|label| tx(label, "source-hub"));
            siblings.push(CrossJOpeningSiblingEntityView {
                entity_id: local.entity_id.to_string(),
                signer_id: local.signer_id.to_string(),
                routes: Some(routes.clone()),
                accounts: vec![ResidentCrossJOpeningAccountView {
                    counterparty_entity_id: SECOND_SOURCE_USER.to_string(),
                    pending_frame_txs: Some(frozen.collect()),
                    ..Default::default()
                }],
                has_pending_j_event: false,
            });
        }
        let local_view = view(
            &local,
            local_txs.clone(),
            None,
            case.local_room,
            case.local_frozen,
        );
        let selection =
            select_cross_j_opening_proposal(local.entity_id, Some(&routes), &local_view, &siblings)
                .unwrap_or_else(|error| panic!("{}: {error}", case.name));
        assert_eq!(
            can_propose_beside_waiting_legs(&selection, &local_view),
            case.expected.work,
            "{} work",
            case.name,
        );
        let selected = match selection {
            CrossJOpeningProposalSelection::Ordinary => {
                assert_eq!(case.expected.kind, "ordinary", "{} kind", case.name);
                Vec::new()
            }
            CrossJOpeningProposalSelection::Wait { held_closes } => {
                // The Account worker then proposes whatever is no opening and no held close.
                let free = local_txs
                    .into_iter()
                    .filter(|tx| match cross_j_close_order_id(tx) {
                        Some(order_id) => !held_closes.contains(order_id),
                        None => matches!(label(tx).as_str(), "ordinary" | "submit"),
                    })
                    .collect::<Vec<_>>();
                let kind = if free.is_empty() { "wait" } else { "selected" };
                assert_eq!(case.expected.kind, kind, "{} kind", case.name);
                free
            }
            CrossJOpeningProposalSelection::Selected(txs) => {
                assert_eq!(case.expected.kind, "selected", "{} kind", case.name);
                txs
            }
        };
        assert_eq!(
            selected.iter().map(label).collect::<Vec<_>>(),
            case.expected.selected,
            "{} selected order",
            case.name,
        );
        assert_eq!(
            selected.iter().map(digest).collect::<Vec<_>>(),
            case.expected.selected_tx_digests,
            "{} selected transaction digests",
            case.name,
        );
        if let Some(expected_hash) = case.expected.frame_hash {
            let frame = AccountFrame {
                height: fixture.frame.height,
                timestamp: fixture.frame.timestamp,
                j_height: fixture.frame.j_height,
                txs: selected,
                prev_frame_hash: fixture.frame.prev_frame_hash.clone(),
                account_state_root: parse_root_hex(&fixture.frame.account_state_root)
                    .expect("fixture Account root"),
            };
            assert_eq!(
                format!(
                    "0x{}",
                    hex::encode(frame.hash().expect("Account frame hash"))
                ),
                expected_hash,
                "{} literal frame hash",
                case.name,
            );
        }
    }
}
