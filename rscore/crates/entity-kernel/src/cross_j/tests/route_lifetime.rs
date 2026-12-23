//! Parity target: core/__tests__/cross-j/swap/lifecycle/cross-jurisdiction-route-lifetime.test.ts.

use super::review_counterexamples::account_view;
use super::*;
use crate::LocalAccountFinancialView;

const SOURCE_HUB: &str = "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1";
const SOURCE_USER: &str = "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2";
const TARGET_HUB: &str = "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3";
const TARGET_USER: &str = "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4";
/// The fixture order is created at one second. Its source claim starts two days later, its Target Pull ends after four.
const CLAIM_AT: u64 = 1_000 + 2 * DAY;
const END: u64 = 1_000 + 4 * DAY + 1_000;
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
        .find(|hook| hook.id == "cross-j-route:order-1")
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
        (SOURCE_HUB, SOURCE_USER, "resting", END),
        (SOURCE_HUB, SOURCE_USER, "settled", END),
        (SOURCE_USER, SOURCE_HUB, "resting", END),
        (TARGET_HUB, TARGET_USER, "resting", END),
    ] {
        let mut state = owner(entity, peer);
        super::super::route_lifetime::store(&mut state, route(status, true)).expect("store");
        assert_eq!(wake(&state), Some(at), "{entity}:{status}");
    }
    // The wake forgets the order. It never closes one.
    let mut state = owner(SOURCE_HUB, SOURCE_USER);
    super::super::route_lifetime::store(&mut state, route("resting", true)).expect("store");
    let swept = sweep(&mut state, CLAIM_AT, &account_view());
    assert!(swept.events.is_empty() && swept.outputs.is_empty() && swept.proposal_work.is_empty());
    assert_eq!((holds(&state), wake(&state)), (true, Some(END)));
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
    let opening = |created_at, now| {
        let mut intent = route("intent", false);
        let kind = EntityTxKind::PrepareCrossJurisdictionSwap;
        set(
            &mut intent,
            "createdAt",
            number(created_at, kind, "TIME").expect("time"),
        )
        .expect("route");
        super::super::route_lifetime::opening_time_error(&intent, now).expect("time")
    };
    assert_eq!(opening(now + DAY, now), None);
    assert_eq!(
        opening(now + DAY + 1, now),
        Some("the order was created in the future")
    );
    assert_eq!(opening(now, CLAIM_AT - 1), None);
    assert_eq!(opening(now, CLAIM_AT), Some("too late to open its Pulls"));

    let mut state = owner(SOURCE_HUB, SOURCE_USER);
    let mut views = BTreeMap::from([(SOURCE_USER.to_string(), account_view())]);
    let refusal = |state: &EntityStateSlice, views: &BTreeMap<_, _>| {
        super::super::route_lifetime::waiting_place_error(state, views, SOURCE_USER)
    };
    for index in 0..18 {
        assert_eq!(refusal(&state, &views), None, "{index}");
        // Prepared Pulls that are still on their way keep the place of their intent.
        let status = ["intent", "target_prepared"][index % 2];
        let mut intent = route(status, index % 2 == 1);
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

#[test]
fn a_late_or_wrong_materialization_costs_only_itself() {
    let kind = EntityTxKind::MaterializeCrossJurisdictionSwap;
    let refusal = |state: &mut EntityStateSlice, route: CanonicalValue| {
        let before = state.clone();
        let error = apply_materialize_swap(state, &tx(kind, route)).expect_err("refused");
        assert_eq!(*state, before);
        match error {
            EntityKernelError::RejectedEntityTx { detail, .. } => detail,
            other => panic!("the Entity must go on: {other}"),
        }
    };
    let prepared = prepared_route(&route("intent", false), "runtime-seed", 1_000).expect("pulls");
    let with_pull = |name: &str, key: &str, value: CanonicalValue| {
        let mut wrong = prepared.clone();
        let mut pull = field(&wrong, name).expect("pull").clone();
        set(&mut pull, key, value).expect("pull");
        set(&mut wrong, name, pull).expect("route");
        wrong
    };
    let wrong_deadline = with_pull(
        "targetPull",
        "deadline",
        number(1, kind, "DEADLINE").expect("number"),
    );
    let mut state = owner(SOURCE_HUB, SOURCE_USER);
    for late in [prepared.clone(), wrong_deadline.clone()] {
        assert_eq!(
            refusal(&mut state, late),
            "CROSS_J_MATERIALIZE_ROUTE_UNKNOWN:order-1"
        );
    }

    // The stored intent is a newer order with the same id.
    let intent = |route: &CanonicalValue| canonical_route(route, kind).expect("intent");
    let mut newer = route("intent", false);
    let at = number(1_001, kind, "TIME").expect("time");
    set(&mut newer, "createdAt", at).expect("route");
    remove(&mut newer, "routeHash").expect("route");
    super::super::route_lifetime::store(&mut state, intent(&newer)).expect("store");
    assert_eq!(
        refusal(&mut state, prepared.clone()),
        "CROSS_J_MATERIALIZE_INTENT_MISMATCH:order-1"
    );

    let mut state = owner(SOURCE_HUB, SOURCE_USER);
    let stored = intent(&route("intent", false));
    super::super::route_lifetime::store(&mut state, stored).expect("store");
    let detail = refusal(&mut state, wrong_deadline);
    assert!(detail.contains("ROUTE_INVALID"), "{detail}");
    let wrong_id = with_pull("sourcePull", "pullId", string("0xab"));
    let detail = refusal(&mut state, wrong_id);
    assert!(detail.contains("pull ID does not match route"), "{detail}");
    let mut future = prepared.clone();
    let at = number(31_001, kind, "TIME").expect("time");
    set(&mut future, "updatedAt", at).expect("route");
    let detail = refusal(&mut state, future);
    assert!(detail.contains("TIMESTAMP_FUTURE"), "{detail}");

    let command = tx(kind, prepared.clone());
    apply_materialize_swap(&mut state, &command).expect("the right Pulls open the order");
    assert_eq!(
        refusal(&mut state, prepared),
        "CROSS_J_MATERIALIZE_INTENT_MISSING:order-1"
    );
}

#[test]
fn a_sibling_dispute_for_a_forgotten_order_costs_only_itself() {
    let state = owner(SOURCE_HUB, SOURCE_USER);
    let error = force_sibling_dispute_counterparty(&state, "order-1", TARGET_USER);
    assert!(matches!(
        error,
        Err(EntityKernelError::RejectedEntityTx { .. })
    ));
}

#[test]
fn no_message_makes_an_entity_keep_a_new_order_for_more_than_five_days() {
    let far = {
        let mut intent = route("intent", false);
        let kind = EntityTxKind::RegisterCrossJurisdictionSwap;
        let at = 1_000 + DAY + 1;
        set(
            &mut intent,
            "createdAt",
            number(at, kind, "TIME").expect("time"),
        )
        .expect("route");
        prepared_route(&intent, "runtime-seed", at).expect("pulls")
    };
    let error = |now| super::super::route_lifetime::new_route_error(&far, now).expect("route");
    assert_eq!(error(1_000), Some("the order was created in the future"));
    assert_eq!(error(1_001), None);
    // Both Pulls follow createdAt rounded down to the second, exactly one day later.
    assert_eq!(error(END + DAY - 1), None);
    assert_eq!(error(END + DAY), Some("the order is over"));
}

fn detail_of<T: std::fmt::Debug>(result: Result<T, EntityKernelError>) -> String {
    match result.expect_err("refused") {
        EntityKernelError::RejectedEntityTx { detail, .. } => detail,
        other => panic!("the Entity must go on: {other}"),
    }
}

#[test]
fn the_longest_order_id_still_gets_its_wake() {
    let mut intent = route("intent", false);
    set(&mut intent, "orderId", string(&"a".repeat(256))).expect("route");
    let mut state = owner(SOURCE_HUB, SOURCE_USER);
    super::super::route_lifetime::store(&mut state, intent).expect("store");
    let crontab = state.crontab.as_ref().expect("crontab");
    let jobs = crate::collect_due_scheduled_wake_jobs(crontab, END, None).expect("jobs");
    let due: Vec<_> = jobs.iter().filter(|job| job.id.len() > 256).collect();
    assert_eq!(due.len(), 1);
    let wake = crate::ScheduledWake {
        version: 1,
        proposer_signer_id: "hub".into(),
        due_at: jobs[0].due_at,
        jobs,
    };
    crate::scheduler_runtime::validate_scheduled_wake(&wake, "hub", END).expect("wake");
}

#[test]
fn a_user_who_opened_an_order_cannot_authorize_it_again() {
    let kind = EntityTxKind::PrepareCrossJurisdictionSwap;
    let command = tx(kind, route("intent", false));
    let mut state = owner(TARGET_USER, TARGET_HUB);
    super::super::setup::apply_prepare(&mut state, &BTreeMap::new(), &command)
        .expect("the first permission");
    for status in ["resting", "cancelled"] {
        let mut state = owner(TARGET_USER, TARGET_HUB);
        super::super::route_lifetime::store(&mut state, route(status, true)).expect("store");
        let before = state.clone();
        assert_eq!(
            detail_of(super::super::setup::apply_prepare(
                &mut state,
                &BTreeMap::new(),
                &command
            )),
            "CROSS_J_USER_AUTH_ALREADY_OPENED:order-1"
        );
        assert_eq!(state, before);
    }
}

#[test]
fn a_clear_that_names_a_wrong_or_repeated_step_costs_only_itself() {
    let kind = EntityTxKind::MaterializeCrossJurisdictionClear;
    let command = |binary: &str| {
        projected(
            kind,
            obj(vec![
                ("orderId", string("order-1")),
                ("proposerSignerId", string("source-hub-signer")),
                ("binary", string(binary)),
                ("proof", obj(vec![])),
            ]),
        )
        .expect("clear")
    };
    let views = BTreeMap::from([(SOURCE_USER.to_string(), account_view())]);
    let mut filled = route("clear_requested", true);
    let ratio = number(32_768, kind, "RATIO").expect("number");
    set(&mut filled, "cumulativeFillRatio", ratio).expect("route");
    for (stored, code, binary) in [
        (route("clearing", true), "CLEAR_INTENT_MISSING", "0x"),
        (route("intent", false), "CLEAR_INTENT_MISSING", "0x"),
        (route("clear_requested", true), "FILL_MISSING", "0x"),
        (filled.clone(), "BINARY_RATIO_MISMATCH", "0x"),
        (filled, "BINARY_INVALID", "0xff"),
    ] {
        let mut state = owner(SOURCE_HUB, SOURCE_USER);
        super::super::route_lifetime::store(&mut state, stored).expect("store");
        let before = state.clone();
        let detail = detail_of(apply_materialize_clear(
            &mut state,
            &views,
            &command(binary),
        ));
        assert!(detail.starts_with(&format!("{code}:order-1")), "{detail}");
        assert_eq!(state, before);
    }
}

#[test]
fn a_dispute_names_an_order_only_while_the_account_holds_its_pull() {
    let mut state = owner(SOURCE_HUB, SOURCE_USER);
    super::super::route_lifetime::store(&mut state, route("target_prepared", true)).expect("store");
    let mut view = crate::local_financial::test_fixtures::dispute_view();
    let named = |view: Option<&_>| {
        validate_cross_jurisdiction_dispute_route(&state, SOURCE_USER, view, "order-1")
    };
    let missing = "DISPUTE_START_CROSS_J_PULL_NOT_COMMITTED:order-1";
    assert_eq!(detail_of(named(None)), missing);
    view.pull_ids = vec!["target-pull".into()];
    assert_eq!(detail_of(named(Some(&view))), missing);
    view.pull_ids = vec!["source-pull".into()];
    named(Some(&view)).expect("the Pull is in the signed proof");
}

#[test]
fn a_user_disputes_without_waiting_for_the_book_of_a_hub() {
    let kind = EntityTxKind::RemoveCrossJurisdictionBookOrder;
    let plan = |local, peer, owner| {
        let mut intent = route("intent", false);
        if owner == TARGET_HUB {
            book_at_target(&mut intent);
        }
        let resting = prepared_route(&intent, "runtime-seed", 1_000).expect("pulls");
        plan_dispute_book_removal(local, peer, &resting).expect("plan")
    };
    for owner in [SOURCE_HUB, TARGET_HUB] {
        assert!(plan(SOURCE_USER, SOURCE_HUB, owner).is_none(), "{owner}");
    }
    assert!(matches!(
        plan(SOURCE_HUB, SOURCE_USER, SOURCE_HUB),
        Some(DisputeBookRemovalPlan::Local { source_entity_id }) if source_entity_id == SOURCE_USER
    ));
    let Some(DisputeBookRemovalPlan::Remote { output }) = plan(SOURCE_HUB, SOURCE_USER, TARGET_HUB)
    else {
        panic!("the source hub must request removal on the remote book");
    };
    assert_eq!(output.entity_id, TARGET_HUB);
    let [LocalEntityOutputTx::Projected(tx)] = output.entity_txs.as_slice() else {
        panic!("expected one removal request");
    };
    assert_eq!(tx.kind, kind);
    let data = tx.frame_data().expect("removal");
    assert_eq!(text(data, "sourceAccountId"), Some(SOURCE_USER));
    assert_eq!(text(data, "reason"), Some("account_dispute_prepare"));
}
