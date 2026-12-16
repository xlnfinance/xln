use super::*;
use crate::swapbook::BookState;

const REFUSALS: &str =
    include_str!("../../../../../fixtures/cross-j-entity-kinds/refusals-v1.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    name: String,
    signer_id: String,
    authority_jurisdiction: Value,
    usd_ask: Value,
    before: Before,
    tx: Value,
    admitted: bool,
    rejected: bool,
    events: Vec<EventProjection>,
    roots_after: [Option<String>; 3],
    outputs: usize,
    booked: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Before {
    entity_id: String,
    timestamp: u64,
    known_accounts: Vec<String>,
    frozen_accounts: Vec<String>,
    cross_jurisdiction_swaps: CollectionProjection,
    cross_jurisdiction_authorizations: CollectionProjection,
    cross_jurisdiction_book_admissions: CollectionProjection,
}

fn hub_with_usd_ask(state: &mut EntityStateSlice, ask: BigInt) {
    let mut orderbook = crate::OrderbookState::empty(100);
    let mut book = BookState::empty(100, 10_000);
    book.last_accepted_usd_ask_price_ticks = ask;
    orderbook.books.insert("1/2".into(), book);
    state.orderbook = Some(orderbook);
    state.orderbook_metadata = Some(crate::OrderbookConsensusMetadata {
        hub_profile: crate::HubProfile {
            entity_id: state.entity_id.clone(),
            name: "Cap Hub".into(),
            spread_distribution: crate::SpreadDistribution {
                maker_bps: 0,
                taker_bps: 10_000,
                hub_bps: 0,
                maker_referrer_bps: 0,
                taker_referrer_bps: 0,
            },
            reference_token_id: 1,
            usd_quote_authority_entity_id: state.entity_id.clone(),
            min_trade_size: 0.into(),
            supported_pairs: vec!["1/2".into()],
        },
        referrals: BTreeMap::new(),
    });
}

fn before(case: &Refusal) -> EntityStateSlice {
    let row = &case.before;
    let mut state = EntityStateSlice::empty(&row.entity_id, row.timestamp);
    state
        .known_accounts
        .extend(row.known_accounts.iter().cloned());
    state.cross_jurisdiction_swaps = collection(&row.cross_jurisdiction_swaps);
    state.cross_jurisdiction_authorizations = collection(&row.cross_jurisdiction_authorizations);
    state.cross_jurisdiction_book_admissions = collection(&row.cross_jurisdiction_book_admissions);
    state.orderbook = Some(crate::OrderbookState::empty(100));
    if let CanonicalValue::BigInt(ask) = canonical(&case.usd_ask) {
        hub_with_usd_ask(&mut state, ask);
    }
    state
}

/// A peer writes these routes, so a Hub may answer, ignore or reject them, but
/// never stop. Each expected answer comes from the TypeScript handler.
#[test]
fn opening_commands_get_the_typescript_answer() {
    let cases: Vec<Refusal> = serde_json::from_str(REFUSALS).expect("shared refusals");
    let mut wrong = Vec::new();
    for case in &cases {
        let mut state = before(case);
        let transaction = tx(&case.tx);
        if crate::require_entity_tx_schema(&transaction).is_ok() != case.admitted {
            wrong.push(format!("{}: input admission", case.name));
        }
        if !case.admitted {
            continue;
        }
        let mut views = account_views(&case.name, &state, &transaction);
        for account_id in &case.before.frozen_accounts {
            if let Some(view) = views.get_mut(account_id) {
                view.active = false;
            }
        }
        let result = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &views,
            &[transaction],
            Some(&case.signer_id),
            &authority(&case.signer_id, &case.authority_jurisdiction),
        );
        let applied = match result {
            Err(EntityKernelError::RejectedEntityTx { .. }) if case.rejected => continue,
            Err(error) => {
                wrong.push(format!("{}: {error:?}", case.name));
                continue;
            }
            Ok(_) if case.rejected => {
                wrong.push(format!("{}: accepted", case.name));
                continue;
            }
            Ok(applied) => applied,
        };
        let events = applied.events.iter().map(|event| match event {
            EntityFrameEvent::Status { message } => message.as_str(),
            other => panic!("{}: {other:?}", case.name),
        });
        let expected = case.events.iter().map(|event| event.message.as_str());
        if !events.clone().eq(expected) || applied.outputs.len() != case.outputs {
            let events = events.collect::<Vec<_>>();
            wrong.push(format!(
                "{}: {events:?} outputs={}",
                case.name,
                applied.outputs.len()
            ));
        }
        let booked = applied
            .orderbook_deltas
            .iter()
            .filter(|delta| matches!(delta, SameJOutputDelta::Upsert { .. }))
            .count();
        if booked != case.booked {
            wrong.push(format!("{}: booked={booked}", case.name));
        }
        let roots = [
            &state.cross_jurisdiction_swaps,
            &state.cross_jurisdiction_authorizations,
            &state.cross_jurisdiction_book_admissions,
        ];
        // TypeScript creates an empty collection where Rust keeps none.
        let empty = root(&Some(EntityCanonicalCollection::empty()));
        let or_empty = |root: Option<String>| root.or_else(|| empty.clone());
        for (actual, expected) in roots.into_iter().zip(&case.roots_after) {
            if or_empty(root(actual)) != or_empty(expected.clone()) {
                wrong.push(format!("{}: state root", case.name));
            }
        }
    }
    assert!(
        wrong.is_empty(),
        "{}/{} wrong\n{}",
        wrong.len(),
        cases.len(),
        wrong.join("\n")
    );
}
