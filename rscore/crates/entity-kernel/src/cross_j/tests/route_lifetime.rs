//! Parity target: core/__tests__/cross-j/swap/lifecycle/cross-jurisdiction-route-lifetime.test.ts.

use super::review_counterexamples::account_view;
use super::*;
use crate::LocalAccountFinancialView;

const SOURCE_HUB: &str = "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1";
const SOURCE_USER: &str = "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2";
const TARGET_HUB: &str = "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3";
const TARGET_USER: &str = "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4";
const EXPIRES_AT: u64 = 61_000;
const END: u64 = 7_262_000;
const DAY: u64 = 24 * 60 * 60 * 1_000;

fn owner(entity: &str, peer: &str) -> EntityStateSlice {
    let mut state = EntityStateSlice::empty(entity, 1_000);
    state.known_accounts.insert(peer.into());
    state
}

fn wake(state: &EntityStateSlice) -> Option<u64> {
    let hooks = &state.crontab.as_ref().expect("crontab").hooks;
    hooks
        .values()
        .find(|hook| hook.id == "cross-j-expiry:order-1")
        .map(|hook| hook.trigger_at)
}

fn holds(state: &EntityStateSlice) -> bool {
    let routes = state.cross_jurisdiction_swaps.as_ref();
    routes.is_some_and(|routes| routes.get("order-1").is_some())
}

fn sweep(
    state: &mut EntityStateSlice,
    now: u64,
    view: &LocalAccountFinancialView,
) -> CrossJurisdictionApplyResult {
    let command = projected(
        EntityTxKind::OrderbookSweepCrossJurisdiction,
        obj(vec![("orderId", string("order-1"))]),
    )
    .expect("sweep");
    state.timestamp = now;
    // As in a round: the sweep reads exactly the Accounts that planning asks for.
    let views = cross_jurisdiction_account_view_requests(state, std::slice::from_ref(&command))
        .expect("plan")
        .into_iter()
        .map(|request| (request.account_id, view.clone()))
        .collect();
    apply_orderbook_sweep(state, &views, &command).expect("sweep")
}

#[test]
fn one_wake_follows_the_order() {
    for (entity, peer, status, at) in [
        (SOURCE_HUB, SOURCE_USER, "resting", EXPIRES_AT),
        (SOURCE_HUB, SOURCE_USER, "settled", END),
        (SOURCE_USER, SOURCE_HUB, "resting", END),
        (TARGET_HUB, TARGET_USER, "resting", END),
    ] {
        let mut state = owner(entity, peer);
        super::super::route_lifetime::store(&mut state, route(status, true)).expect("store");
        assert_eq!(wake(&state), Some(at), "{entity}:{status}");
    }
    // An intent has no Pulls, so it ends with its expiry.
    let mut state = owner(SOURCE_HUB, SOURCE_USER);
    super::super::route_lifetime::store(&mut state, route("intent", false)).expect("store");
    sweep(&mut state, EXPIRES_AT, &account_view());
    assert!(!holds(&state));
}

#[test]
fn anything_that_still_names_the_order_keeps_it() {
    let mut state = owner(SOURCE_HUB, SOURCE_USER);
    super::super::route_lifetime::store(&mut state, route("settled", true)).expect("store");
    let key = format!("{SOURCE_USER}:order-1");
    let cancel = AccountTx::SwapCancelRequest {
        offer_id: "order-1".into(),
    };
    type Name = fn(&mut LocalAccountFinancialView);
    let named: [(&str, Name); 3] = [
        ("pull", |view| {
            view.pulls
                .insert("source-pull".into(), CanonicalValue::Null);
        }),
        ("queued", |view| {
            view.queued_order_ids.insert("order-1".into());
        }),
        ("dispute", |view| view.active = false),
    ];
    let mut now = END;
    for (name, set) in named {
        let mut view = account_view();
        set(&mut view);
        assert!(sweep(&mut state, now, &view).events.is_empty());
        assert_eq!(
            (holds(&state), wake(&state)),
            (true, Some(now + DAY)),
            "{name}"
        );
        now += DAY;
    }
    let mut view = account_view();
    view.stage(&cancel);
    sweep(&mut state, now, &view);
    assert!(holds(&state), "staged in this frame");

    let admission = |status| obj(vec![("status", string(status))]);
    collection(&mut state.cross_jurisdiction_book_admissions)
        .insert(key.clone(), admission("admitted"))
        .expect("admission");
    sweep(&mut state, now, &account_view());
    assert!(holds(&state), "open admission");
    collection(&mut state.cross_jurisdiction_book_admissions)
        .insert(key.clone(), admission("closed"))
        .expect("admission");
    let mut book = crate::swapbook::OrderbookState::empty(10);
    book.pair_by_order.insert(key.clone(), "pair".into());
    state.orderbook = Some(book);
    sweep(&mut state, now, &account_view());
    assert!(holds(&state), "book row");

    state.orderbook = None;
    let swept = sweep(&mut state, now, &account_view());
    let message = "🌉 Cross-j order order-1 forgotten".into();
    assert_eq!(swept.events, [EntityFrameEvent::Status { message }]);
    assert!(!holds(&state));
    let admissions = state.cross_jurisdiction_book_admissions.as_ref();
    assert!(admissions.expect("admissions").is_empty());

    // A repeated wake finds nothing and changes nothing.
    let before = state.clone();
    assert!(sweep(&mut state, now, &account_view()).events.is_empty());
    assert_eq!(state, before);
}

#[test]
fn a_forgotten_order_cannot_open_again() {
    let kind = EntityTxKind::RegisterCrossJurisdictionSwap;
    let mut state = owner(TARGET_USER, TARGET_HUB);
    state.timestamp = END;
    let command = tx(kind, route("resting", true));
    let refused = apply_register(&mut state, &BTreeMap::new(), &command).expect("status");
    let message = "❌ Cross-j swap order-1 register blocked: the order is over".into();
    assert_eq!(refused.events, [EntityFrameEvent::Status { message }]);
    assert!(!holds(&state));
}

#[test]
fn a_hub_keeps_a_bounded_number_of_waiting_intents() {
    let now = 1_000;
    let expiring = |at| {
        let mut intent = route("intent", false);
        let at = number(at, EntityTxKind::PrepareCrossJurisdictionSwap, "TIME").expect("time");
        set(&mut intent, "expiresAt", at).expect("route");
        super::super::route_lifetime::expiry_error(&intent, now)
    };
    assert_eq!(expiring(now + 30 * DAY), None);
    assert_eq!(
        expiring(now + 30 * DAY + 1),
        Some("expiry is more than 30 days ahead")
    );
    assert_eq!(expiring(now), Some("expired"));
    assert_eq!(expiring(999), Some("expiry invalid"));

    let mut state = owner(SOURCE_HUB, SOURCE_USER);
    let mut views = BTreeMap::from([(SOURCE_USER.to_string(), account_view())]);
    let refusal = |state: &EntityStateSlice, views: &BTreeMap<_, _>| {
        super::super::route_lifetime::waiting_place_error(state, views, SOURCE_USER)
    };
    for index in 0..18 {
        assert_eq!(refusal(&state, &views), None, "{index}");
        let mut intent = route("intent", false);
        set(&mut intent, "orderId", string(&format!("waiting-{index}"))).expect("route");
        super::super::route_lifetime::store(&mut state, intent).expect("store");
    }
    assert_eq!(
        refusal(&state, &views).as_deref(),
        Some("too many waiting orders: max 18")
    );
    views.get_mut(SOURCE_USER).expect("view").active = false;
    assert_eq!(
        refusal(&state, &views).as_deref(),
        Some("source Account is not active")
    );
}
