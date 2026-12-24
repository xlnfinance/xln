//! Authenticated Entity commands queue local Account inputs; only bank governance sets policy.
use super::LocalAccountFinancialView;
use crate::lendbook::{codec::*, requests::approve_covered, state::*};
use crate::{
    CanonicalEntityTx, EntityFrameEvent, EntityKernelError as E, EntityStateSlice, EntityTxKind,
};
use std::collections::BTreeMap;
use xln_rscore_engine::AccountTx;
use xln_rscore_protocol::CanonicalValue as V;
fn reject(kind: &'static str, detail: impl Into<String>) -> E {
    E::RejectedEntityTx {
        kind,
        detail: detail.into(),
    }
}
pub(super) fn apply(
    state: &mut EntityStateSlice,
    tx: CanonicalEntityTx,
    views: &BTreeMap<String, LocalAccountFinancialView>,
    out: &mut Vec<(String, AccountTx)>,
    events: &mut Vec<EntityFrameEvent>,
    wakes: &mut Vec<String>,
) -> Result<(), E> {
    let kind = tx.kind.as_str();
    // Input decoding is a sender reject. Mutation/invariant failures are outside it.
    let result = prepare(state, &tx, views).map_err(|e| match e {
        E::RejectedEntityTx { .. } => e,
        E::SnapshotInvalid { detail } => reject(kind, detail),
        _ => reject(kind, e.to_string()),
    })?;
    match result {
        Prepared::Policy {
            row,
            facility,
            message,
        } => {
            let book = state.lending.get_or_insert_with(Default::default);
            if facility {
                let key = facility_key(&row)?;
                let granted = big(&row, "maxPrincipal")?;
                put(
                    book.facilities.get_or_insert_with(Vec::new),
                    key.clone(),
                    row,
                );
                approve_covered(Some(book), &key, &granted)?;
            } else {
                put(
                    book.terms.get_or_insert_with(Vec::new),
                    terms_key(&row)?,
                    row,
                );
            }
            events.push(EntityFrameEvent::Status { message });
        }
        Prepared::Refusal { key, row, message } => {
            let book = state.lending.get_or_insert_with(Default::default);
            put(book.requests.get_or_insert_with(Vec::new), key, row);
            events.push(EntityFrameEvent::Status { message });
        }
        Prepared::Account { hub, tx, message } => {
            out.push((hub, *tx));
            events.push(EntityFrameEvent::Status { message });
            wakes.push(state.entity_id.clone());
        }
    }
    Ok(())
}
enum Prepared {
    Policy {
        row: V,
        facility: bool,
        message: String,
    },
    Refusal {
        key: String,
        row: V,
        message: String,
    },
    Account {
        hub: String,
        tx: Box<AccountTx>,
        message: String,
    },
}
fn prepare(
    state: &EntityStateSlice,
    tx: &CanonicalEntityTx,
    views: &BTreeMap<String, LocalAccountFinancialView>,
) -> Result<Prepared, E> {
    let d = &tx.wire_data;
    let kind = tx.kind.as_str();
    if matches!(
        tx.kind,
        EntityTxKind::LendingSetTerms | EntityTxKind::LendingApprove | EntityTxKind::LendingRefuse
    ) {
        if !state.profile.is_hub {
            return Err(reject(kind, "LENDING_POLICY_BANK_REQUIRED"));
        }
        if tx.kind == EntityTxKind::LendingSetTerms {
            return Ok(Prepared::Policy {
                row: d.clone(),
                facility: false,
                message: format!(
                    "Bank terms set: token={} term={}",
                    number(d, "tokenId")?,
                    text(d, "termId")?
                ),
            });
        }
        let borrower = text(d, "borrowerEntityId")?;
        if tx.kind == EntityTxKind::LendingRefuse {
            let id = text(d, "requestId")?;
            let requests = state.lending.as_ref().and_then(|b| b.requests.as_ref());
            let Some((key, open)) = requests.into_iter().flatten().find(|(_, v)| {
                text(v, "requestId") == Ok(id)
                    && text(v, "borrowerEntityId") == Ok(borrower)
                    && text(v, "status") == Ok("open")
            }) else {
                return Err(reject(kind, format!("LENDING_REQUEST_NOT_OPEN:{id}")));
            };
            let mut row = open.clone();
            set(&mut row, "status", s("refused"));
            set(&mut row, "reason", s(text(d, "reason")?));
            return Ok(Prepared::Refusal {
                key: key.clone(),
                row,
                message: format!("Bank request refused: {id}"),
            });
        }
        let token = account_token(number(d, "tokenId")?)
            .ok_or_else(|| reject(kind, "LENDING_FACILITY_ACCOUNT_UNAVAILABLE"))?;
        let view = views
            .get(borrower)
            .filter(|v| v.active && v.owner_out_capacity.contains_key(&token))
            .ok_or_else(|| reject(kind, "LENDING_FACILITY_ACCOUNT_UNAVAILABLE"))?;
        if get(d, "expectedJNonce").is_ok() && number(d, "expectedJNonce")? != view.lending.j_nonce
        {
            return Err(reject(kind, "LENDING_FACILITY_EPOCH_MISMATCH"));
        }
        let mut row = d.clone();
        if let V::Object(fields) = &mut row {
            fields.retain(|(name, _)| name != "expectedJNonce");
        }
        set(&mut row, "chainId", n(view.lending.chain_id));
        set(
            &mut row,
            "depositoryAddress",
            s(&view.lending.depository_address),
        );
        set(&mut row, "jNonce", n(view.lending.j_nonce));
        validate_facility(&row)?;
        return Ok(Prepared::Policy {
            row,
            facility: true,
            message: format!(
                "Bank facility set: borrower={borrower} token={} term={} principal={}",
                number(d, "tokenId")?,
                text(d, "termId")?,
                big(d, "maxPrincipal")?
            ),
        });
    }
    let hub = crate::cross_j::trim_ecmascript(text(d, "hubEntityId")?).to_lowercase();
    let view = views.get(&hub).ok_or_else(|| {
        reject(
            kind,
            format!(
                "LENDING_HUB_ACCOUNT_MISSING:{}",
                if hub.is_empty() { "missing" } else { &hub }
            ),
        )
    })?;
    let owner = state.entity_id.to_lowercase();
    let id_field = match tx.kind {
        EntityTxKind::LendingOffer | EntityTxKind::LendingClosePosition => "positionId",
        EntityTxKind::LendingBorrow => "requestId",
        _ => "loanId",
    };
    let raw_id = text(d, id_field)?;
    let id = crate::cross_j::trim_ecmascript(raw_id).to_lowercase();
    let prefix = match id_field {
        "positionId" => "lend",
        "requestId" => "borrow",
        _ => "loan",
    };
    if !id.strip_prefix(&format!("{prefix}-")).is_some_and(|v| {
        v.len() == 16
            && v.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }) {
        return Err(reject(kind, format!("LENDING_INTENT_ID_INVALID:{raw_id}")));
    }
    if tx.kind == EntityTxKind::LendingClosePosition {
        return Ok(Prepared::Account {
            hub: hub.clone(),
            tx: Box::new(AccountTx::LendingCloseRequest {
                position_id: id,
                hub_entity_id: hub,
                lender_entity_id: owner,
            }),
            message: format!("Lending position close requested: {raw_id}"),
        });
    }
    let amount = big(d, "amount")?;
    if amount <= 0.into() {
        return Err(reject(
            kind,
            format!(
                "{}_AMOUNT_MUST_BE_POSITIVE",
                match tx.kind {
                    EntityTxKind::LendingOffer => "LENDING_FUND",
                    EntityTxKind::LendingBorrow => "LENDING_BORROW",
                    _ => "LENDING_REPAY",
                }
            ),
        ));
    }
    let raw_token = number(d, "tokenId")?;
    let not_enabled = || reject(kind, format!("LENDING_TOKEN_NOT_ENABLED:{raw_token}"));
    let token_id = account_token(raw_token).ok_or_else(not_enabled)?;
    let tx = match tx.kind {
        EntityTxKind::LendingOffer => {
            let term_id = term(text(d, "termId")?)?;
            let bps = number(d, "interestBps")?;
            if bps > 10000 {
                return Err(err("LENDING_INVALID_INTEREST_BPS"));
            }
            if !view.owner_out_capacity.contains_key(&token_id) {
                return Err(not_enabled());
            }
            AccountTx::LendingFund {
                position_id: id,
                hub_entity_id: hub.clone(),
                lender_entity_id: owner,
                token_id,
                amount: amount.clone(),
                term_id,
                interest_bps: bps as i64,
            }
        }
        EntityTxKind::LendingBorrow => {
            let bps = number(d, "maxInterestBps")?;
            if bps > 10000 {
                return Err(err("LENDING_INVALID_INTEREST_BPS"));
            }
            AccountTx::LendingBorrowRequest {
                request_id: id,
                hub_entity_id: hub.clone(),
                borrower_entity_id: owner,
                token_id,
                amount: amount.clone(),
                term_id: term(text(d, "termId")?)?,
                max_interest_bps: bps as i64,
                max_late_ms: number(d, "maxLateMs")?,
                expires_at: number(d, "expiresAt")?,
            }
        }
        EntityTxKind::LendingRepay => {
            let claim = view
                .lending
                .claims
                .get(&id)
                .ok_or_else(|| reject(kind, format!("LENDING_LOAN_NOT_FOUND:{id}")))?;
            AccountTx::LendingRepay {
                loan_id: id,
                hub_entity_id: hub.clone(),
                borrower_entity_id: owner,
                token_id,
                amount: amount.clone(),
                claim_hash: claim.hash(),
            }
        }
        _ => return Err(err("LENDING_COMMAND_INVALID")),
    };
    let message = match tx {
        AccountTx::LendingFund { .. } => {
            format!("Lending pool funding requested: {amount} token={raw_token}")
        }
        AccountTx::LendingBorrowRequest { .. } => {
            format!("Loan requested: {amount} token={raw_token}")
        }
        _ => format!("Loan repayment requested: {raw_id}"),
    };
    Ok(Prepared::Account {
        hub,
        tx: Box::new(tx),
        message,
    })
}
