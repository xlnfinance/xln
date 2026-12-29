use super::state::*;
use crate::EntityKernelError as E;
use num_bigint::BigInt;
use std::collections::BTreeMap;
use xln_rscore_engine::lending::LendingAccountView;
use xln_rscore_protocol::CanonicalValue as V;

#[derive(Default)]
struct PrincipalTotals {
    savings: BigInt,
    loans: BigInt,
    active: BigInt,
}

pub fn summarize_lending_state(
    book: Option<&LendingState>,
    time: u64,
    user: &str,
    token: Option<f64>,
    request: Option<&str>,
    accounts: &BTreeMap<String, LendingAccountView>,
) -> Result<V, E> {
    let empty = LendingState::default();
    let book = book.unwrap_or(&empty);
    let mut totals = BTreeMap::<u64, PrincipalTotals>::new();
    let token = if let Some(id) = token {
        if !(1.0..=f64::from(u16::MAX)).contains(&id) || id.fract() != 0.0 {
            return Err(err("LENDING_TOKEN_ID_INVALID"));
        }
        // A filtered wallet needs explicit zeros even before its first position.
        let id = id as u64;
        totals.entry(id).or_default();
        Some(id)
    } else {
        None
    };
    let matching_token = |v: &V| -> Result<Option<u64>, E> {
        let id = number(v, "tokenId")?;
        Ok(token.is_none_or(|t| id == t).then_some(id))
    };
    let token_matches = |v: &V| matching_token(v).map(|id| id.is_some());
    let mut savings = Vec::new();
    let mut loans = Vec::new();
    // Totals cover the bank, regardless of whose positions are visible.
    for (id, v) in &book.savings {
        let Some(token_id) = matching_token(v)? else {
            continue;
        };
        let sum = totals.entry(token_id).or_default();
        let status = text(v, "status")?;
        if matches!(status, "open" | "queued") {
            sum.savings += big(v, "principalAmount")?;
        }
        let lender = text(v, "lenderEntityId")?;
        if !user.is_empty() && lender.to_lowercase() != user {
            continue;
        }
        let demand = text(v, "termId")? == "demand";
        let claim = if demand && matches!(status, "open" | "queued") {
            Some(
                accounts
                    .get(lender)
                    .and_then(|a| a.claims.get(id))
                    .ok_or_else(|| err("LENDING_DEMAND_ACCOUNT_MISSING"))?,
            )
        } else {
            None
        };
        if let Some(c) = claim
            && (c.kind != "demand"
                || u64::from(c.token_id) != token_id
                || c.principal != big(v, "principalAmount")?)
        {
            return Err(err("LENDING_DEMAND_CLAIM_BINDING"));
        }
        let mut row = v.clone();
        if let Some(c) = claim {
            set(&mut row, "interestBps", n(c.interest_bps));
        }
        set(
            &mut row,
            "closeAmount",
            V::BigInt(close_amount(v, time, claim)?),
        );
        set(
            &mut row,
            "matured",
            V::Bool(!demand && time >= number(v, "createdAt")? + number(v, "termMs")?),
        );
        set(
            &mut row,
            "rateExpiresAt",
            claim.map_or(V::Null, |c| n(c.opened_at + c.term_ms)),
        );
        savings.push(row);
    }
    for (_, v) in &book.loans {
        let Some(token_id) = matching_token(v)? else {
            continue;
        };
        let sum = totals.entry(token_id).or_default();
        let status = text(v, "status")?;
        let principal = big(v, "principalAmount")?;
        if !matches!(status, "repaid" | "disputed") {
            sum.loans += &principal;
        }
        if matches!(status, "opening" | "active" | "closing") {
            sum.active += principal;
        }
        if !user.is_empty() && text(v, "borrowerEntityId")?.to_lowercase() != user {
            continue;
        }
        let mut row = v.clone();
        if matches!(status, "active" | "defaulted") {
            set(
                &mut row,
                "repaymentAmount",
                V::BigInt(big(v, "repaidAmount")? + loan_clock(v)?.exit(time)),
            );
        }
        loans.push(row);
    }
    let sort = |rows: &mut Vec<V>, id: &str| -> Result<(), E> {
        let mut keyed = Vec::with_capacity(rows.len());
        for row in rows.drain(..) {
            let updated_at = number(&row, "updatedAt")?;
            let row_id = text(&row, id)?.to_owned();
            keyed.push((updated_at, row_id, row));
        }
        keyed.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        rows.extend(keyed.into_iter().map(|(_, _, row)| row));
        Ok(())
    };
    sort(&mut savings, "positionId")?;
    sort(&mut loans, "loanId")?;
    let terms = book
        .terms
        .iter()
        .flatten()
        .filter_map(|(_, v)| match token_matches(v) {
            Ok(true) => Some(Ok(v.clone())),
            Ok(false) => None,
            Err(e) => Some(Err(e)),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let facilities = book
        .facilities
        .iter()
        .flatten()
        .filter_map(|(_, v)| {
            match token_matches(v).and_then(|yes| Ok(yes && text(v, "borrowerEntityId")? == user)) {
                Ok(true) => Some(Ok(v.clone())),
                Ok(false) => None,
                Err(e) => Some(Err(e)),
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    let requests = book
        .requests
        .iter()
        .flatten()
        .filter_map(|(_, v)| {
            match token_matches(v).and_then(|yes| Ok(yes && text(v, "borrowerEntityId")? == user)) {
                Ok(true) => Some(Ok(v.clone())),
                Ok(false) => None,
                Err(e) => Some(Err(e)),
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    let request_status = if let Some(id) = request {
        let loan = book.loans.iter().find(|(_, v)| {
            text(v, "requestId") == Ok(id) && text(v, "borrowerEntityId") == Ok(user)
        });
        s(if let Some((_, v)) = loan {
            text(v, "status")?
        } else if accounts.get(user).is_some_and(|a| {
            a.intents.get(&format!("borrow:{id}"))
                == Some(&xln_rscore_engine::LendingIntentKind::Borrow)
        }) {
            "not-funded"
        } else {
            "unseen"
        })
    } else {
        V::Null
    };
    let totals_by_token = totals
        .into_iter()
        .map(|(id, sum)| {
            obj(vec![
                ("tokenId", n(id)),
                ("savingsPrincipalAmount", s(sum.savings.to_string())),
                ("loanPrincipalAmount", s(sum.loans.to_string())),
                ("activePrincipalAmount", s(sum.active.to_string())),
            ])
        })
        .collect();
    let mut fields = vec![
        ("requestStatus", request_status),
        ("savings", V::Array(savings)),
        ("loans", V::Array(loans)),
        ("terms", V::Array(terms)),
        ("facilities", V::Array(facilities)),
        ("totalsByToken", V::Array(totals_by_token)),
    ];
    // Absent when nobody asked, like the bank's own state.
    if !requests.is_empty() {
        fields.push(("requests", V::Array(requests)));
    }
    Ok(obj(fields))
}
