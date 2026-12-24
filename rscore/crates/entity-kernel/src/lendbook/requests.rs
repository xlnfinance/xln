//! What borrowers asked the bank for and what the bank answered. Mirrors
//! `core/books/lend/requests.ts`.
use super::codec::{exact, hex_id};
use super::state::*;
use crate::EntityKernelError as E;
use num_bigint::BigInt;
use xln_rscore_protocol::CanonicalValue as V;

const REASON_MAX_LENGTH: usize = 280;
const OPEN_REQUESTS_SHOWN: usize = 100;

/// Without published terms there is nothing to ask for, so only the tokens and
/// terms of the bank itself take room in its state.
const NOT_KEPT: [&str; 3] = [
    "borrower authorization expired",
    "loan requires a fixed term",
    "bank terms unavailable",
];

/// Only a person at the bank can change these. Any other refusal follows from
/// the terms or the Account and is itself the answer.
const PERSON_DECIDES: [&str; 3] = [
    "no active bank approval",
    "approval belongs to another Account epoch",
    "approved facility exhausted",
];

pub(crate) struct Asked<'a> {
    pub request_id: &'a str,
    pub borrower: &'a str,
    pub token_id: u64,
    /// A loan term, or `credit` for a credit line, which has no term.
    pub term_id: &'a str,
    pub amount: &'a BigInt,
    pub created_at: u64,
}

fn uint256_max() -> BigInt {
    (BigInt::from(1) << 256) - 1
}

pub(crate) fn request_key(borrower: &str, token_id: u64, term_id: &str) -> String {
    format!("{borrower}:{token_id}:{term_id}")
}

/// The bank keeps the newest request per borrower, token and term. A borrower
/// who asks again replaces the old one, so requests can never fill the state.
fn put_request(book: &mut LendingState, asked: &Asked<'_>, status: &str, reason: &str) {
    // No Account can hold more, so nobody can grant it, and the stored form refuses it.
    if *asked.amount > uint256_max() {
        return;
    }
    put(
        book.requests.get_or_insert_with(Vec::new),
        request_key(asked.borrower, asked.token_id, asked.term_id),
        obj(vec![
            ("requestId", s(asked.request_id)),
            ("borrowerEntityId", s(asked.borrower)),
            ("tokenId", n(asked.token_id)),
            ("termId", s(asked.term_id)),
            ("amount", V::BigInt(asked.amount.clone())),
            ("createdAt", n(asked.created_at)),
            ("status", s(status)),
            ("reason", s(reason)),
        ]),
    );
}

/// A request for credit always waits for a person.
pub(crate) fn put_credit_request(book: &mut LendingState, asked: &Asked<'_>) {
    put_request(book, asked, "open", "");
}

/// A loan that the bank did not fund: a person decides, or the reason is
/// already the answer.
pub(crate) fn put_declined_loan(book: &mut LendingState, asked: &Asked<'_>, reason: &str) {
    if asked.term_id == "demand" || NOT_KEPT.contains(&reason) {
        return;
    }
    if PERSON_DECIDES.contains(&reason) {
        put_request(book, asked, "open", "");
    } else {
        put_request(book, asked, "refused", reason);
    }
}

/// A grant that covers the request is its answer, also after a refusal: the
/// newest word of the bank stands. A facility caps all unpaid loans of its term
/// together, so it must cover the running ones as well. A smaller grant changes
/// nothing, so an open request still waits for a word from the bank.
pub(crate) fn approve_covered(
    book: Option<&mut LendingState>,
    key: &str,
    granted: &BigInt,
) -> Result<(), E> {
    let Some(LendingState {
        loans,
        requests: Some(requests),
        ..
    }) = book
    else {
        return Ok(());
    };
    let Some(request) = find_mut(requests, key) else {
        return Ok(());
    };
    let mut needed = big(request, "amount")?;
    for (_, loan) in loans.iter() {
        if text(loan, "borrowerEntityId")? == text(request, "borrowerEntityId")?
            && number(loan, "tokenId")? == number(request, "tokenId")?
            && text(loan, "termId")? == text(request, "termId")?
            && !matches!(text(loan, "status")?, "repaid" | "disputed")
        {
            needed += big(loan, "principalAmount")?;
        }
    }
    if *granted >= needed {
        set(request, "status", s("approved"));
        set(request, "reason", s(""));
    }
    Ok(())
}

/// What waits for a person at the bank, longest first. A view takes no more at
/// once; the next ones follow as these are answered.
pub fn open_lending_requests(book: Option<&LendingState>) -> Result<Vec<V>, E> {
    let mut open = Vec::new();
    for (_, row) in book
        .and_then(|book| book.requests.as_ref())
        .into_iter()
        .flatten()
    {
        if text(row, "status")? == "open" {
            open.push((number(row, "createdAt")?, row));
        }
    }
    open.sort_by_key(|(created_at, _)| *created_at);
    Ok(open
        .into_iter()
        .take(OPEN_REQUESTS_SHOWN)
        .map(|(_, row)| row.clone())
        .collect())
}

/// The value range of `lendingRefuse`; its fields are checked by the schema table.
pub fn refusal_ranges(v: &V) -> Result<(), E> {
    let reason = text(v, "reason")?;
    if reason.is_empty()
        || crate::cross_j::trim_ecmascript(reason) != reason
        || reason.encode_utf16().count() > REASON_MAX_LENGTH
    {
        return Err(err("LENDING_REFUSAL_REASON_INVALID"));
    }
    Ok(())
}

pub(super) fn validate_request(v: &V) -> Result<(), E> {
    exact(
        v,
        &[
            "requestId",
            "borrowerEntityId",
            "tokenId",
            "termId",
            "amount",
            "createdAt",
            "status",
            "reason",
        ],
        &[],
        "LENDING_REQUEST_FIELDS",
    )?;
    let prefix = match text(v, "termId")? {
        "credit" => "credit-",
        "1h" | "1d" | "1m" => "borrow-",
        _ => return Err(err("LENDING_REQUEST_TERM_INVALID")),
    };
    let id = text(v, "requestId")?.strip_prefix(prefix);
    if !id.is_some_and(|s| {
        s.len() == 16
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }) {
        return Err(err("LENDING_REQUEST_ID_INVALID"));
    }
    if !hex_id(text(v, "borrowerEntityId")?, 64) {
        return Err(err("LENDING_REQUEST_BORROWER_INVALID"));
    }
    let refused = match text(v, "status")? {
        "open" | "approved" => false,
        "refused" => true,
        _ => return Err(err("LENDING_REQUEST_STATUS_INVALID")),
    };
    if refused == text(v, "reason")?.is_empty() {
        return Err(err("LENDING_REQUEST_REASON_INVALID"));
    }
    let amount = big(v, "amount")?;
    if amount < 1.into() || amount > uint256_max() {
        return Err(err("LENDING_REQUEST_AMOUNT_INVALID"));
    }
    if number(v, "tokenId")? == 0 {
        return Err(err("LENDING_POLICY_TOKEN_INVALID:0"));
    }
    number(v, "createdAt")?;
    Ok(())
}
