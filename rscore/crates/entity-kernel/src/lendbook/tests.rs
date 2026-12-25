#[path = "../../../../fixtures/lending-oracle.rs"]
mod lending_oracle;

use super::state::*;
use super::*;
use crate::{
    CanonicalEntityTx, DeterministicContext, EntityStateSlice, EntityTxKind,
    LocalAccountFinancialView,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use xln_rscore_engine::{AccountTx, Side, TokenId, lending::LendingCovenant};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue as V};
const HUB: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
const PEER: &str = "0x2222222222222222222222222222222222222222222222222222222222222222";
pub(crate) fn canonical(v: &Value) -> V {
    match v {
        Value::Null => V::Null,
        Value::Bool(v) => V::Bool(*v),
        Value::String(v) => s(v),
        Value::Number(v) => V::Number(CanonicalNumber::parse_js_canonical(&v.to_string()).unwrap()),
        Value::Array(v) => V::Array(v.iter().map(canonical).collect()),
        Value::Object(v) => match v.get("__xlnType").and_then(Value::as_str) {
            Some("BigInt") => V::BigInt(v["value"].as_str().unwrap().parse().unwrap()),
            Some("Map") => V::Map(
                v["value"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|p| (canonical(&p[0]), canonical(&p[1])))
                    .collect(),
            ),
            _ => V::Object(v.iter().map(|(k, v)| (k.clone(), canonical(v))).collect()),
        },
    }
}
fn equal(a: &V, b: &V) {
    assert_eq!(
        xln_rscore_protocol::encode_canonical_consensus_bytes(a).unwrap(),
        xln_rscore_protocol::encode_canonical_consensus_bytes(b).unwrap()
    );
}
pub(crate) fn view() -> LocalAccountFinancialView {
    let mut lending = xln_rscore_engine::lending::LendingAccountView {
        chain_id: 31337,
        depository_address: format!("0x{}", "88".repeat(20)),
        ..Default::default()
    };
    lending.claims.insert(
        "loan-0327fd9035d42518".into(),
        LendingCovenant {
            kind: "loan".into(),
            token_id: 1,
            creditor_is_left: true,
            principal: 2500.into(),
            interest_bps: 100,
            opened_at: 1000,
            accrued_at: 1000,
            accrued_interest: 0.into(),
            interest_remainder: 0.into(),
            term_ms: 86400000,
            late_ms: 86400000,
        },
    );
    LocalAccountFinancialView {
        stage1_settled_outbound_lock_ids: Default::default(),
        lending,
        dispute_config: xln_rscore_engine::AccountDisputeConfig::new(10, 10).unwrap(),
        active: true,
        owner_side: Side::Left,
        owner_out_capacity: BTreeMap::from([(TokenId::new(1).unwrap(), 20000.into())]),
        owner_peer_credit_limit: BTreeMap::new(),
        signed_peer_credit_limit: BTreeMap::new(),
        public_pinned: false,
        settlement_workspace: None,
        settlement_transition_pending: false,
        settlement_sent: false,
        settlement_auto_approvable: None,
        queued_debits: Default::default(),
        settlement_execution: Err("no settlement".into()),
        auto_rebalance: Vec::new(),
        rebalance_active_quote: None,
        submitted_rebalance_tokens: Vec::new(),
        htlc_locks: BTreeMap::new(),
        pending_htlc_lock_ids: BTreeSet::new(),
        pulls: BTreeMap::new(),
        pending_cross_pull_close_ids: BTreeSet::new(),
        queued_order_ids: Default::default(),
        outstanding_txs: 0,
        staged: Vec::new(),
        pull_preflights: Vec::new(),
        delta_token_ids: Vec::new(),
        dispute: None,
    }
}
#[test]
fn policies_and_ts_bank_snapshot_round_trip() {
    let fixture = lending_oracle::lending_oracle("entity-kernel/lending");
    for row in fixture["policies"].as_array().unwrap() {
        let mut state = EntityStateSlice::empty(HUB, 1000);
        state.profile.is_hub = row["isHub"].as_bool().unwrap();
        state.known_accounts.insert(PEER.into());
        let input = &row["tx"];
        let kind = EntityTxKind::parse(input["type"].as_str().unwrap()).unwrap();
        let tx = CanonicalEntityTx::from_frame_projection(kind, canonical(&input["data"])).unwrap();
        let result = crate::local_financial::apply_local_entity_financial_txs(
            &mut state,
            &mut crate::paybook::PaybookChanges::default(),
            vec![crate::LocalEntityFinancialTx::LendingCommand(tx)],
            &DeterministicContext::hlt_default(),
            &BTreeMap::from([(PEER.into(), view())]),
            None,
            &crate::EntityTokenUsdAnchors::empty(),
            None,
        );
        if row.get("error").is_some() {
            assert!(
                matches!(result,Err(crate::EntityKernelError::RejectedEntityTx{detail,..}) if detail=="LENDING_POLICY_BANK_REQUIRED")
            );
        } else {
            let result = result.unwrap();
            equal(
                &canonical_lending_state(state.lending.as_ref().unwrap()).unwrap(),
                &canonical(&row["lending"]),
            );
            assert_eq!(result.events.len(), row["events"].as_array().unwrap().len());
        }
    }
    // TS-produced current book includes exact bank terms/facilities and closed records.
    let snapshot = canonical(&fixture["snapshot"]);
    let restored = decode_canonical_lending_state(&snapshot).unwrap();
    equal(&canonical_lending_state(&restored).unwrap(), &snapshot);
    // An Account clock may step back, leaving a saving older than its creation.
    let mut stepped_back = fixture["snapshot"].clone();
    let mut savings = 0;
    for entry in stepped_back["savings"]["value"].as_array_mut().unwrap() {
        entry[1]["updatedAt"] = 0.into();
        savings += 1;
    }
    assert!(savings > 0);
    decode_canonical_lending_state(&canonical(&stepped_back)).unwrap();
    // Every intermediate committed lifecycle snapshot must also restore exactly.
    for step in fixture["steps"].as_array().unwrap() {
        let book =
            canonical(&serde_json::from_str::<Value>(step["book"].as_str().unwrap()).unwrap());
        let restored = decode_canonical_lending_state(&book).unwrap();
        equal(&canonical_lending_state(&restored).unwrap(), &book);
        let time = step
            .get("time")
            .or_else(|| step.get("defaultAt"))
            .unwrap()
            .as_u64()
            .unwrap();
        equal(
            &summarize_lending_state(Some(&restored), time, PEER, None, None, &BTreeMap::new())
                .unwrap(),
            &canonical(&step["projection"]),
        );
    }
}
fn account_tx(value: &Value) -> AccountTx {
    let d = canonical(&value["data"]);
    let kind = value["type"].as_str().unwrap();
    let id = |k| text(&d, k).unwrap().to_owned();
    let num = |k| number(&d, k).unwrap();
    let amount = || big(&d, "amount").unwrap();
    let token = || TokenId::new(u32::try_from(num("tokenId")).unwrap()).unwrap();
    let term = || codec::term(text(&d, "termId").unwrap()).unwrap();
    match kind {
        "lending_rate" => AccountTx::LendingRate {
            position_id: id("positionId"),
            hub_entity_id: id("hubEntityId"),
            lender_entity_id: id("lenderEntityId"),
            token_id: token(),
            claim_hash: id("claimHash"),
            interest_bps: num("interestBps") as i64,
        },
        "lending_fund" => AccountTx::LendingFund {
            position_id: id("positionId"),
            hub_entity_id: id("hubEntityId"),
            lender_entity_id: id("lenderEntityId"),
            token_id: token(),
            amount: amount(),
            term_id: term(),
            interest_bps: num("interestBps") as i64,
        },
        "lending_borrow_request" => AccountTx::LendingBorrowRequest {
            request_id: id("requestId"),
            hub_entity_id: id("hubEntityId"),
            borrower_entity_id: id("borrowerEntityId"),
            token_id: token(),
            amount: amount(),
            term_id: term(),
            max_interest_bps: num("maxInterestBps") as i64,
            max_late_ms: num("maxLateMs"),
            expires_at: num("expiresAt"),
        },
        "lending_disburse" => AccountTx::LendingDisburse {
            loan_id: id("loanId"),
            hub_entity_id: id("hubEntityId"),
            borrower_entity_id: id("borrowerEntityId"),
            token_id: token(),
            amount: amount(),
            term_id: term(),
            interest_bps: num("interestBps") as i64,
            request_id: id("requestId"),
            max_interest_bps: num("maxInterestBps") as i64,
            max_late_ms: num("maxLateMs"),
            late_ms: num("lateMs"),
            expires_at: num("expiresAt"),
        },
        "lending_repay" => AccountTx::LendingRepay {
            loan_id: id("loanId"),
            hub_entity_id: id("hubEntityId"),
            borrower_entity_id: id("borrowerEntityId"),
            token_id: token(),
            amount: amount(),
            claim_hash: id("claimHash"),
        },
        "lending_close_request" => AccountTx::LendingCloseRequest {
            position_id: id("positionId"),
            hub_entity_id: id("hubEntityId"),
            lender_entity_id: id("lenderEntityId"),
        },
        "lending_close_payout" => AccountTx::LendingClosePayout {
            position_id: id("positionId"),
            hub_entity_id: id("hubEntityId"),
            lender_entity_id: id("lenderEntityId"),
            token_id: token(),
            amount: amount(),
        },
        _ => panic!("{kind}"),
    }
}
#[test]
fn committed_book_lifecycle_matches_typescript() {
    let fixture = lending_oracle::lending_oracle("entity-kernel/lending");
    let mut state = EntityStateSlice::empty(HUB, 1000);
    state.profile.is_hub = true;
    state.known_accounts.insert(PEER.into());
    state.lending = Some(LendingState {
        terms: Some(Vec::new()),
        facilities: Some(Vec::new()),
        ..Default::default()
    });
    for row in fixture["policies"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| v["isHub"] == true)
    {
        let book = decode_canonical_lending_state(&canonical(&row["lending"])).unwrap();
        if book.terms.is_some() {
            state.lending.as_mut().unwrap().terms = book.terms;
        }
        if book.facilities.is_some() {
            state.lending.as_mut().unwrap().facilities = book.facilities;
        }
    }
    let view = view();
    let mut events = Vec::new();
    for step in fixture["steps"].as_array().unwrap() {
        let mut outputs = Vec::new();
        if let Some(time) = step.get("defaultAt") {
            state.timestamp = time.as_u64().unwrap();
            let id = state.lending.as_ref().unwrap().loans[0].0.clone();
            settle_overdue_lending_loans(
                &mut state,
                &[OverdueLendingLoan {
                    loan_id: id,
                    borrower_entity_id: PEER.into(),
                    token_id: TokenId::new(1).unwrap(),
                    committed_credit_limit: 0.into(),
                }],
                &mut outputs,
            )
            .unwrap();
        } else {
            state.timestamp = step["time"].as_u64().unwrap();
            let tx = account_tx(&step["tx"]);
            let commit = crate::OrderedAccountCommit {
                account_id: PEER.into(),
                domain: xln_rscore_engine::AccountDomain::new(
                    31337,
                    xln_rscore_engine::DepositoryAddress::parse(&format!("0x{}", "88".repeat(20)))
                        .unwrap(),
                )
                .unwrap(),
                committed_via_new_frame: true,
                frame_state_hash: "".into(),
                frame_height: 1,
                frame_timestamp: state.timestamp,
                inbound_position: 0,
                transitions: Vec::new(),
            };
            apply_committed_lending_followup(
                &mut state,
                &commit,
                &crate::CommittedAccountTransition {
                    tx,
                    outputs: Vec::new(),
                },
                Some(&view),
                &mut outputs,
                &mut events,
            )
            .unwrap();
            let expected = step["outputs"].as_array().unwrap();
            assert_eq!(outputs.len(), expected.len());
            for ((peer, tx), expected) in outputs.iter().zip(expected) {
                assert_eq!(peer, expected["accountId"].as_str().unwrap());
                assert_eq!(tx, &account_tx(&expected["tx"]));
            }
        }
        let expected =
            canonical(&serde_json::from_str::<Value>(step["book"].as_str().unwrap()).unwrap());
        equal(
            &canonical_lending_state(state.lending.as_ref().unwrap()).unwrap(),
            &expected,
        );
    }
    assert!(events.is_empty());
}

/// TypeScript frees the same loan in `core/__tests__/finance/lending/rejected-draw.test.ts`.
#[test]
fn a_refused_draw_frees_only_its_own_opening_loan() {
    let fixture = lending_oracle::lending_oracle("entity-kernel/lending");
    let reserved = &fixture["steps"][1];
    let book: Value = serde_json::from_str(reserved["book"].as_str().unwrap()).unwrap();
    let draw = &reserved["outputs"][0]["tx"];
    let id = draw["data"]["loanId"].as_str().unwrap();
    let binding = Err(err(format!("LENDING_REJECTED_DRAW_BINDING:{id}")));
    for (field, value, status, expected, loans) in [
        ("loanId", id, "opening", Ok(()), 0),
        ("loanId", id, "active", Ok(()), 1),
        ("loanId", "loan-1111111111111111", "opening", Ok(()), 1),
        ("requestId", id, "opening", binding.clone(), 1),
        ("borrowerEntityId", HUB, "opening", binding, 1),
    ] {
        let mut state = EntityStateSlice::empty(HUB, 1000);
        let lending = state
            .lending
            .insert(decode_canonical_lending_state(&canonical(&book)).unwrap());
        assert_eq!(lending.loans.len(), 1);
        set(&mut lending.loans[0].1, "status", s(status));
        let mut draw = draw.clone();
        draw["data"][field] = value.into();
        let freed = free_refused_draws(&mut state, &[account_tx(&draw)]);
        assert_eq!(freed, expected, "{field} {status}");
        assert_eq!(state.lending.unwrap().loans.len(), loans, "{field}");
    }
}

#[test]
fn servicing_and_dispute_retirement_match_ts() {
    let fixture = lending_oracle::lending_oracle("entity-kernel/lending-servicing");
    for row in fixture["cases"].as_array().unwrap() {
        let mut state = EntityStateSlice::empty(HUB, row["time"].as_u64().unwrap());
        state.lending = Some(decode_canonical_lending_state(&canonical(&row["book"])).unwrap());
        state.known_accounts.insert(PEER.into());
        let mut view = view();
        view.lending.busy = row["busy"].as_bool().unwrap();
        view.lending.claims.clear();
        for pair in row["claims"].as_array().unwrap() {
            view.lending.claims.insert(
                pair[0].as_str().unwrap().into(),
                LendingCovenant::decode(&canonical(&pair[1])).unwrap(),
            );
        }
        let amount = |name: &str| {
            row[name]["value"]
                .as_str()
                .unwrap()
                .parse::<num_bigint::BigInt>()
                .unwrap()
        };
        view.owner_out_capacity
            .insert(TokenId::new(1).unwrap(), amount("outCapacity"));
        view.lending
            .coupon_capacity
            .insert((1, true), amount("leftCoupon"));
        view.lending
            .coupon_capacity
            .insert((1, false), amount("rightCoupon"));
        let views = BTreeMap::from([(PEER.into(), view.clone())]);
        let withdrawals = servicing::withdrawals(&state, &views).unwrap();
        let renewals = servicing::renewals(&state, &views).unwrap();
        assert_eq!(
            withdrawals.len(),
            row["withdrawals"].as_array().unwrap().len(),
            "{}",
            row["name"]
        );
        for ((peer, tx), expected) in withdrawals
            .iter()
            .zip(row["withdrawals"].as_array().unwrap())
        {
            assert_eq!(peer, expected["accountId"].as_str().unwrap());
            assert_eq!(tx, &account_tx(&expected["tx"]));
        }
        assert_eq!(
            renewals.len(),
            row["renewals"].as_array().unwrap().len(),
            "{}",
            row["name"]
        );
        for ((time, peer, tx), expected) in renewals.iter().zip(row["renewals"].as_array().unwrap())
        {
            assert_eq!(*time, expected["triggerAt"].as_u64().unwrap());
            assert_eq!(peer, expected["accountId"].as_str().unwrap());
            assert_eq!(tx, &account_tx(&expected["tx"]));
        }
        equal(
            &summarize_lending_state(
                state.lending.as_ref(),
                state.timestamp,
                PEER,
                None,
                None,
                &BTreeMap::from([(PEER.into(), view.lending.clone())]),
            )
            .unwrap(),
            &canonical(&row["projection"]),
        );
        let claims = view
            .lending
            .claims
            .iter()
            .map(|(id, claim)| xln_rscore_batch::DisputedLendingClaim {
                id: id.clone(),
                kind: claim.kind.clone(),
                token_id: claim.token_id,
                creditor_is_left: claim.creditor_is_left,
            })
            .collect::<Vec<_>>();
        servicing::retire_disputed(
            &mut state,
            PEER,
            view.owner_side == xln_rscore_engine::Side::Left,
            &claims,
        )
        .unwrap();
        equal(
            &canonical_lending_state(state.lending.as_ref().unwrap()).unwrap(),
            &canonical(&row["retired"]),
        );
    }
}

#[test]
fn invalid_policies_die_before_the_board_can_sign_them() {
    let fixture = lending_oracle::lending_oracle("entity-kernel/lending");
    for row in fixture["invalidPolicies"].as_array().unwrap() {
        let mut state = EntityStateSlice::empty(HUB, 1000);
        state.profile.is_hub = true;
        state.known_accounts.insert(PEER.into());
        let input = &row["tx"];
        let tx = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::parse(input["type"].as_str().unwrap()).unwrap(),
            canonical(&input["data"]),
        )
        .unwrap();
        let decoded = crate::decode_local_entity_tx(&tx);
        if row.get("error").is_some() {
            assert!(decoded.is_err(), "{}", row["mode"]);
            continue;
        }
        decoded.unwrap();
        crate::local_financial::apply_local_entity_financial_txs(
            &mut state,
            &mut crate::paybook::PaybookChanges::default(),
            vec![crate::LocalEntityFinancialTx::LendingCommand(tx)],
            &DeterministicContext::hlt_default(),
            &BTreeMap::from([(PEER.into(), view())]),
            None,
            &crate::EntityTokenUsdAnchors::empty(),
            None,
        )
        .unwrap();
        equal(
            &canonical_lending_state(state.lending.as_ref().unwrap()).unwrap(),
            &canonical(&row["lending"]),
        );
    }
}

#[test]
fn default_terms_match_typescript_governance_commands() {
    let fixture = lending_oracle::lending_oracle("entity-kernel/lending");
    let domain = xln_rscore_engine::AccountDomain::new(
        31337,
        xln_rscore_engine::DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).unwrap(),
    )
    .unwrap();
    let actual = crate::build_default_bank_terms_txs(&domain, &[1, 2, 3], 1000).unwrap();
    assert_eq!(actual.len(), 12);
    for (tx, expected) in actual.iter().zip(fixture["defaults"].as_array().unwrap()) {
        assert_eq!(tx.kind.as_str(), expected["type"].as_str().unwrap());
        equal(&tx.wire_data, &canonical(&expected["data"]));
    }
}

fn oversized_token_reject(kind: &str, expected: &str) {
    let fixture = lending_oracle::lending_oracle("entity-kernel/lending-tokens");
    let row = fixture
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["tx"]["type"] == kind)
        .unwrap();
    assert_eq!(
        row["entityError"], expected,
        "canonical TS Entity rejection"
    );
    assert_eq!(row["entity"]["events"], serde_json::json!([]));
    assert_eq!(row["entity"]["outputs"], serde_json::json!([]));
    assert_eq!(row["entity"]["accountTxs"], serde_json::json!([]));
    assert_eq!(row["entity"]["stateUnchanged"], true);
    let mut state = EntityStateSlice::empty(HUB, 1000);
    state.profile.is_hub = true;
    state.known_accounts.insert(PEER.into());
    let before = state.clone();
    let mut view = view();
    view.lending
        .claims
        .get_mut("loan-0327fd9035d42518")
        .unwrap()
        .creditor_is_left = false;
    let tx = CanonicalEntityTx::from_frame_projection(
        EntityTxKind::parse(kind).unwrap(),
        canonical(&row["tx"]["data"]),
    )
    .unwrap();
    let result = crate::local_financial::apply_local_entity_financial_txs(
        &mut state,
        &mut crate::paybook::PaybookChanges::default(),
        vec![crate::LocalEntityFinancialTx::LendingCommand(tx)],
        &DeterministicContext::hlt_default(),
        &BTreeMap::from([(PEER.into(), view)]),
        None,
        &crate::EntityTokenUsdAnchors::empty(),
        None,
    );
    assert!(
        matches!(result, Err(crate::EntityKernelError::RejectedEntityTx { detail, .. }) if detail == expected),
        "{kind} must reject {expected}"
    );
    assert_eq!(
        state, before,
        "rejection must preserve the entire Entity state"
    );
}
#[test]
fn a_command_the_counterparty_must_refuse_dies_at_the_entity_decoder_like_ts() {
    let fixture = lending_oracle::lending_oracle("entity-kernel/lending-tokens");
    let rows = fixture.as_array().unwrap();
    assert_eq!(rows.len(), 7);
    for row in rows {
        let decoded = |data: &Value| {
            let kind = EntityTxKind::parse(row["tx"]["type"].as_str().unwrap()).unwrap();
            let tx = CanonicalEntityTx::from_frame_projection(kind, canonical(data)).unwrap();
            crate::decode_local_entity_tx(&tx)
        };
        let refused = row["entityError"].as_str().unwrap().contains("_DOMAIN:");
        assert_eq!(
            decoded(&row["tx"]["data"]).is_err(),
            refused,
            "{}",
            row["tx"]
        );
        let amount = if row["tx"]["type"] == "lendingApprove" {
            "maxPrincipal"
        } else {
            "amount"
        };
        let mut data = row["tx"]["data"].clone();
        data["tokenId"] = 1.into();
        let limit: num_bigint::BigInt = num_bigint::BigInt::from(1) << 256;
        for (amount_value, accepted) in [(&limit - 1, true), (limit.clone(), false)] {
            data[amount]["value"] = amount_value.to_string().into();
            assert_eq!(decoded(&data).is_ok(), accepted, "{data}");
        }
    }
}
#[test]
fn oversized_token_offer_matches_ts_rejection_without_mutation() {
    oversized_token_reject("lendingOffer", "LENDING_TOKEN_NOT_ENABLED:65535");
}
#[test]
fn oversized_token_approval_matches_ts_rejection_without_mutation() {
    oversized_token_reject("lendingApprove", "LENDING_FACILITY_ACCOUNT_UNAVAILABLE");
}
#[test]
fn hub_and_intent_ids_trim_the_ecmascript_set_like_ts() {
    const ID: &str = "lend-0123456789abcdef";
    let close = |hub: &str, id: &str| {
        let mut state = EntityStateSlice::empty(HUB, 1000);
        state.known_accounts.insert(PEER.into());
        let tx = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::LendingClosePosition,
            obj(vec![("hubEntityId", s(hub)), ("positionId", s(id))]),
        )
        .unwrap();
        crate::local_financial::apply_local_entity_financial_txs(
            &mut state,
            &mut crate::paybook::PaybookChanges::default(),
            vec![crate::LocalEntityFinancialTx::LendingCommand(tx)],
            &DeterministicContext::hlt_default(),
            &BTreeMap::from([(PEER.into(), view())]),
            None,
            &crate::EntityTokenUsdAnchors::empty(),
            None,
        )
    };
    // U+FEFF is ECMAScript white space: TS trims it from either id and queues the close.
    let queued = |hub: &str, position: &str| {
        let result = close(hub, position).unwrap();
        let expected = AccountTx::LendingCloseRequest {
            position_id: ID.into(),
            hub_entity_id: PEER.into(),
            lender_entity_id: HUB.into(),
        };
        assert_eq!(result.account_txs, [(PEER.to_string(), expected)]);
        let message = format!("Lending position close requested: {position}");
        let status = crate::EntityFrameEvent::Status { message };
        assert_eq!(result.events, [status]);
    };
    for hub in [format!("\u{feff}{PEER}"), format!("{PEER}\u{feff}")] {
        queued(&hub, ID);
    }
    for position in [format!("\u{feff}{ID}"), format!("{ID}\u{feff}")] {
        queued(PEER, &position);
    }
    // U+0085 is not: TS keeps it, finds no Account for that hub and refuses that id.
    let refused = |hub: &str, position: &str, expected: String| {
        assert!(
            matches!(close(hub, position), Err(crate::EntityKernelError::RejectedEntityTx { detail, .. }) if detail == expected),
            "{expected}"
        );
    };
    for hub in [format!("\u{85}{PEER}"), format!("{PEER}\u{85}")] {
        let expected = format!("LENDING_HUB_ACCOUNT_MISSING:{hub}");
        refused(&hub, ID, expected);
    }
    for position in [format!("\u{85}{ID}"), format!("{ID}\u{85}")] {
        let expected = format!("LENDING_INTENT_ID_INVALID:{position}");
        refused(PEER, &position, expected);
    }
}
#[test]
fn repayment_raw_tokens_commit_entity_then_reject_at_account_like_ts() {
    let fixture = lending_oracle::lending_oracle("entity-kernel/lending-tokens");
    for row in fixture
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["tx"]["type"] == "lendingRepay" && r["entityError"] == "")
    {
        let mut state = EntityStateSlice::empty(HUB, 1000);
        state.known_accounts.insert(PEER.into());
        let before = state.clone();
        let mut view = view();
        view.lending
            .claims
            .get_mut("loan-0327fd9035d42518")
            .unwrap()
            .creditor_is_left = false;
        let tx = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::LendingRepay,
            canonical(&row["tx"]["data"]),
        )
        .unwrap();
        let result = crate::local_financial::apply_local_entity_financial_txs(
            &mut state,
            &mut crate::paybook::PaybookChanges::default(),
            vec![crate::LocalEntityFinancialTx::LendingCommand(tx)],
            &DeterministicContext::hlt_default(),
            &BTreeMap::from([(PEER.into(), view.clone())]),
            None,
            &crate::EntityTokenUsdAnchors::empty(),
            None,
        )
        .expect("TS commits a repayment with a wrong token at Entity admission");
        assert_eq!(row["entityError"], "");
        assert_eq!(
            state == before,
            row["entity"]["stateUnchanged"].as_bool().unwrap()
        );
        let events = result
            .events
            .iter()
            .map(|e| match e {
                crate::EntityFrameEvent::Status { message } => {
                    serde_json::json!({"type":"status", "message":message})
                }
                other => panic!("unexpected event {other:?}"),
            })
            .collect::<Vec<_>>();
        equal(
            &canonical(&serde_json::json!(events)),
            &canonical(&row["entity"]["events"]),
        );
        let wakes = result
            .wake_targets
            .iter()
            .map(|target| serde_json::json!({"entityId": target, "signerId": HUB, "entityTxs": []}))
            .collect::<Vec<_>>();
        equal(
            &canonical(&serde_json::json!(wakes)),
            &canonical(&row["entity"]["outputs"]),
        );
        assert!(result.outputs.is_empty());
        assert_eq!(result.account_txs.len(), 1);
        let (target, queued) = &result.account_txs[0];
        assert_eq!(target, PEER);
        equal(
            &xln_rscore_engine::canonical_tx_value(queued).unwrap(),
            &canonical(&row["entity"]["accountTxs"][0]["tx"]),
        );
        let a = repayment_account(&view, &row["claimsRoot"]);
        let root = a.state().payment_profile_account_state_root().unwrap();
        assert_eq!(format!("0x{}", hex::encode(root)), row["accountRoot"]);
        let transition = xln_rscore_engine::SequentialAccountEngine::apply_with_context(
            &a,
            Side::Left,
            queued,
            &xln_rscore_engine::AccountExecutionContext::new(1000, 1000, 0, 1, 0),
        )
        .unwrap();
        let xln_rscore_engine::AccountVerdict::Rejected(rejection) = transition.verdict() else {
            panic!("mismatched token must reject at Account")
        };
        assert_eq!(rejection.message(), "LENDING_REPAY_COVENANT_MISMATCH");
        assert_eq!(
            rejection.message(),
            row["accountResult"]["rejection"]["message"]
        );
        assert_eq!(rejection.code(), row["accountResult"]["rejection"]["code"]);
        assert_eq!(
            serde_json::json!(transition.events()),
            row["accountResult"]["events"]
        );
        assert_eq!(
            transition.outputs().len(),
            row["accountResult"]["outputCount"].as_u64().unwrap() as usize
        );
        assert!(transition.committed().is_none());
        assert_eq!(
            a.state().payment_profile_account_state_root().unwrap(),
            root
        );
        assert_eq!(row["accountResult"]["stateUnchanged"], true);
    }
}
fn repayment_account(
    view: &LocalAccountFinancialView,
    claims_root: &Value,
) -> xln_rscore_engine::AccountReplica {
    use xln_rscore_engine::*;
    let owner = EntityId::parse(HUB).unwrap();
    let identity = AccountIdentity::new(
        AccountDomain::new(
            31337,
            DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).unwrap(),
        )
        .unwrap(),
        owner.clone(),
        EntityId::parse(PEER).unwrap(),
        WatchSeed::parse(&format!("0x{}", "99".repeat(32))).unwrap(),
    )
    .unwrap();
    let delta = Delta::new(
        TokenId::new(1).unwrap(),
        10000.into(),
        0.into(),
        0.into(),
        10000.into(),
        10000.into(),
        0.into(),
        0.into(),
        0.into(),
        0.into(),
    )
    .unwrap();
    let mut state = AccountState::restore_full(AccountStateSeed {
        identity,
        dispute_config: view.dispute_config,
        deltas: vec![delta],
        locks: vec![],
        j_nonce: 0,
        last_finalized_j_height: 0,
        carried: CarriedSections {
            subcontracts_root: hex::decode(claims_root.as_str().unwrap().trim_start_matches("0x"))
                .unwrap()
                .try_into()
                .unwrap(),
            ..Default::default()
        },
        rebalance_fee_policies: vec![],
        swap_offers: vec![],
        lending_intents: vec![(
            "disburse:loan-0327fd9035d42518".into(),
            LendingIntentKind::Disburse,
        )],
        pulls: vec![],
        settlement_workspace: None,
    })
    .unwrap();
    state
        .restore_lending_claims(
            view.lending
                .claims
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
        )
        .unwrap();
    AccountReplica::new(owner, state).unwrap()
}

#[test]
fn retire_disputed_enforces_counterparty_token_kind_and_role_bindings() {
    let other_peer = "0x3333333333333333333333333333333333333333333333333333333333333333";
    let mut state = EntityStateSlice::empty(HUB, 500);
    state.lending = Some(crate::lendbook::state::LendingState {
        loans: vec![(
            "pos-1".into(),
            V::Object(vec![
                ("status".into(), s("active")),
                ("borrowerEntityId".into(), s(other_peer)),
                ("tokenId".into(), n(1)),
                ("updatedAt".into(), n(100)),
            ]),
        )],
        savings: vec![(
            "sav-1".into(),
            V::Object(vec![
                ("status".into(), s("open")),
                ("lenderEntityId".into(), s(PEER)),
                ("tokenId".into(), n(2)),
                ("updatedAt".into(), n(100)),
            ]),
        )],
        ..crate::lendbook::state::LendingState::default()
    });
    let claims = vec![
        // Wrong counterparty for pos-1.
        xln_rscore_batch::DisputedLendingClaim {
            id: "pos-1".into(),
            kind: "loan".into(),
            token_id: 1,
            creditor_is_left: true,
        },
        // Wrong token for sav-1.
        xln_rscore_batch::DisputedLendingClaim {
            id: "sav-1".into(),
            kind: "savings".into(),
            token_id: 1,
            creditor_is_left: false,
        },
        // Wrong role (creditor_is_left == bank_is_left) for sav-1.
        xln_rscore_batch::DisputedLendingClaim {
            id: "sav-1".into(),
            kind: "savings".into(),
            token_id: 2,
            creditor_is_left: true,
        },
    ];
    servicing::retire_disputed(&mut state, PEER, true, &claims).unwrap();
    let book = state.lending.as_ref().unwrap();
    assert_eq!(text(&book.loans[0].1, "status").unwrap(), "active");
    assert_eq!(text(&book.savings[0].1, "status").unwrap(), "open");

    // Matching 4-field binding retires sav-1.
    let valid = vec![xln_rscore_batch::DisputedLendingClaim {
        id: "sav-1".into(),
        kind: "savings".into(),
        token_id: 2,
        creditor_is_left: false,
    }];
    servicing::retire_disputed(&mut state, PEER, true, &valid).unwrap();
    let book = state.lending.as_ref().unwrap();
    assert_eq!(text(&book.loans[0].1, "status").unwrap(), "active");
    assert_eq!(text(&book.savings[0].1, "status").unwrap(), "disputed");
}

#[test]
fn projection_returns_error_instead_of_panicking_on_malformed_updated_at() {
    let book = LendingState {
        loans: vec![(
            "loan-bad".into(),
            V::Object(vec![
                ("loanId".into(), s("loan-bad")),
                ("status".into(), s("repaid")),
                ("principalAmount".into(), V::BigInt(100.into())),
                ("borrowerEntityId".into(), s(PEER)),
                ("updatedAt".into(), s("not-a-number")),
            ]),
        )],
        ..LendingState::default()
    };
    let accounts = BTreeMap::new();
    let result = projection::summarize_lending_state(Some(&book), 100, "", None, None, &accounts);
    assert!(result.is_err());
}
#[test]
fn a_person_answers_the_open_requests_like_ts() {
    let ask = |term_id: &'static str, request_id: &'static str, created_at: u64| {
        move |book: &mut LendingState, amount: &num_bigint::BigInt, reason: Option<&str>| {
            let asked = super::requests::Asked {
                request_id,
                borrower: PEER,
                token_id: 1,
                term_id,
                amount,
                created_at,
            };
            match reason {
                Some(reason) => super::requests::put_declined_loan(book, &asked, reason),
                None => super::requests::put_credit_request(book, &asked),
            }
        }
    };
    let amount = num_bigint::BigInt::from(2_500);
    let mut state = EntityStateSlice::empty(HUB, 1000);
    state.known_accounts.insert(PEER.into());
    let mut book = LendingState::default();
    ask("1d", "borrow-1111111111111111", 20)(&mut book, &amount, Some("no active bank approval"));
    ask("credit", "credit-2222222222222222", 10)(&mut book, &amount, None);
    ask("1h", "borrow-3333333333333333", 30)(
        &mut book,
        &amount,
        Some("bank rate exceeds requested maximum"),
    );
    // Nothing is kept for terms the bank never published or an amount no Account can hold.
    ask("1m", "borrow-4444444444444444", 40)(&mut book, &amount, Some("bank terms unavailable"));
    let above = num_bigint::BigInt::from(1) << 256;
    ask("1m", "borrow-4444444444444444", 40)(&mut book, &above, Some("no active bank approval"));
    state.lending = Some(book);
    let statuses = |state: &EntityStateSlice| {
        let rows = state.lending.as_ref().unwrap().requests.as_ref().unwrap();
        rows.iter()
            .map(|(_, row)| {
                let of = |key| text(row, key).unwrap().to_string();
                [of("termId"), of("status"), of("reason")]
            })
            .collect::<Vec<_>>()
    };
    let row = |term: &str, status: &str, reason: &str| {
        [term.to_string(), status.to_string(), reason.to_string()]
    };
    let too_dear = row("1h", "refused", "bank rate exceeds requested maximum");
    assert_eq!(
        statuses(&state),
        [
            row("1d", "open", ""),
            row("credit", "open", ""),
            too_dear.clone()
        ]
    );
    let waiting = open_lending_requests(state.lending.as_ref()).unwrap();
    assert_eq!(
        waiting
            .iter()
            .map(|row| text(row, "termId").unwrap())
            .collect::<Vec<_>>(),
        ["credit", "1d"]
    );

    let run = |state: &mut EntityStateSlice, kind, data| {
        let tx = CanonicalEntityTx::from_frame_projection(kind, data).unwrap();
        crate::local_financial::apply_local_entity_financial_txs(
            state,
            &mut crate::paybook::PaybookChanges::default(),
            vec![crate::LocalEntityFinancialTx::LendingCommand(tx)],
            &DeterministicContext::hlt_default(),
            &BTreeMap::from([(PEER.into(), view())]),
            None,
            &crate::EntityTokenUsdAnchors::empty(),
            None,
        )
    };
    let refusal = |id: &str, reason: &str| {
        obj(vec![
            ("borrowerEntityId", s(PEER)),
            ("requestId", s(id)),
            ("reason", s(reason)),
        ])
    };
    let credit = "credit-2222222222222222";
    let refused = |state: &mut EntityStateSlice, expected: &str| {
        let before = state.clone();
        let result = run(
            state,
            EntityTxKind::LendingRefuse,
            refusal(credit, "Too much for now"),
        );
        assert!(
            matches!(result, Err(crate::EntityKernelError::RejectedEntityTx { detail, .. }) if detail == expected),
            "{expected}"
        );
        assert_eq!(*state, before);
    };
    refused(&mut state, "LENDING_POLICY_BANK_REQUIRED");
    state.profile.is_hub = true;
    let result = run(
        &mut state,
        EntityTxKind::LendingRefuse,
        refusal(credit, "Too much for now"),
    )
    .unwrap();
    let message = format!("Bank request refused: {credit}");
    assert_eq!(result.events, [crate::EntityFrameEvent::Status { message }]);
    refused(&mut state, &format!("LENDING_REQUEST_NOT_OPEN:{credit}"));

    let approve = |state: &mut EntityStateSlice, term: &str, principal: u64| {
        let data = obj(vec![
            ("borrowerEntityId", s(PEER)),
            ("tokenId", n(1)),
            ("termId", s(term)),
            ("maxPrincipal", V::BigInt(principal.into())),
            ("expiresAt", n(9_000)),
        ]);
        run(state, EntityTxKind::LendingApprove, data).unwrap();
    };
    // Only a grant that covers the request answers it.
    for (principal, status) in [(2_499, "open"), (2_500, "approved")] {
        approve(&mut state, "1d", principal);
        assert_eq!(
            statuses(&state),
            [
                row("1d", status, ""),
                row("credit", "refused", "Too much for now"),
                too_dear.clone()
            ]
        );
    }
    // All unpaid loans of a term share its cap, so a grant that leaves too little
    // beside the running one answers nothing.
    let loan = |status: &str| {
        obj(vec![
            ("borrowerEntityId", s(PEER)),
            ("tokenId", n(1)),
            ("termId", s("1h")),
            ("principalAmount", V::BigInt(800.into())),
            ("status", s(status)),
        ])
    };
    let running = vec![
        ("running".to_string(), loan("active")),
        ("paid".to_string(), loan("repaid")),
    ];
    let kept = std::mem::replace(&mut state.lending.as_mut().unwrap().loans, running);
    approve(&mut state, "1h", 3_299);
    assert_eq!(statuses(&state)[2], too_dear);
    state.lending.as_mut().unwrap().loans = kept;
    // It answers a refused one too: the newest word of the bank stands.
    approve(&mut state, "1h", 2_500);
    assert_eq!(statuses(&state)[2], row("1h", "approved", ""));

    let book = state.lending.as_ref().unwrap();
    let projected = |user: &str| {
        summarize_lending_state(Some(book), 1000, user, Some(1.0), None, &BTreeMap::new()).unwrap()
    };
    let V::Array(own) = get(&projected(PEER), "requests").unwrap().clone() else {
        panic!("requests")
    };
    assert_eq!(own.len(), 3);
    assert!(optional(&projected(HUB), "requests").is_none());
    let stored = canonical_lending_state(book).unwrap();
    assert_eq!(&decode_canonical_lending_state(&stored).unwrap(), book);
    let mut moved = book.clone();
    moved.requests.as_mut().unwrap()[0].0 = format!("{HUB}:1:1d");
    let error = decode_canonical_lending_state(&canonical_lending_state(&moved).unwrap());
    assert_eq!(error, Err(err("LENDING_REQUEST_KEY_INVALID")));

    for (reason, accepted) in [
        ("Too much for now".to_string(), true),
        ("\u{1f600}".repeat(140), true),
        ("\u{1f600}".repeat(141), false),
        (String::new(), false),
        ("late\u{feff}".to_string(), false),
    ] {
        let tx = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::LendingRefuse,
            refusal(credit, &reason),
        )
        .unwrap();
        assert_eq!(
            crate::decode_local_entity_tx(&tx).is_ok(),
            accepted,
            "{reason}"
        );
    }
}
