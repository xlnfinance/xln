use super::*;
#[path = "secret_ack_fixture.rs"]
mod fixture;
use fixture::{Case, DUE, run_case};

fn base_case() -> Case {
    Case {
        peers: 1,
        locks_per_peer: 1,
        ..Default::default()
    }
}

fn account_statuses(accounts: &mut ResidentConsensusEngine, peers: &[EntityId]) -> Vec<String> {
    peers
        .iter()
        .map(|peer| {
            let views = accounts
                .local_financial_views(vec![(
                    AccountId::from_bytes(*peer.as_bytes()),
                    xln_rscore_batch::ResidentAccountFinancialViewRequest {
                        dispute: true,
                        ..Default::default()
                    },
                )])
                .unwrap();
            views[0].1.dispute.as_ref().unwrap().status.clone()
        })
        .collect()
}

#[test]
fn signed_ack_at_secret_deadline_emits_one_receipt_without_dispute_w1_w4() {
    let signer = identity("ack-peer-0");
    let now = DUE - 10;
    let mut oracle = None;
    for workers in [1, 4] {
        let (result, mut accounts, peers) = fixture::run_with_ack(
            workers,
            Case {
                wake_at: Some(now),
                ..base_case()
            },
            Some(&signer),
        );
        assert!(matches!(
            result.inbound.applied[0].verdict,
            xln_rscore_batch::AccountInputVerdict::AckCommitted { .. }
        ));
        let entry = fixture::pending_entry(1, &peers[0], now);
        let id = AccountId::from_bytes(*peers[0].as_bytes());
        let views = accounts
            .secret_due_accounts(vec![(id, vec![entry.hashlock.clone()])], None)
            .unwrap();
        assert!(
            views[&id].owes_ack,
            "account stays active without a dispute"
        );
        assert!(views[&id].timelocks.is_empty(), "the ACK released the lock");
        assert!(result.state.paybook.entries.is_empty());
        let mut receipts = result
            .outputs
            .iter()
            .filter(|event| matches!(event, EntityKernelOutput::HtlcReceived { .. }));
        let Some(EntityKernelOutput::HtlcReceived {
            hashlock,
            from_entity,
            amount,
            token_id,
            received_at_ms,
            ..
        }) = receipts.next()
        else {
            panic!("the wake consumed the route before its receipt");
        };
        assert_eq!(hashlock, &entry.hashlock);
        assert_eq!(from_entity, &peers[0].to_string());
        assert_eq!(amount, &entry.amount);
        assert_eq!(token_id, &entry.token_id);
        assert_eq!(*received_at_ms, now);
        assert!(receipts.next().is_none());
        let evidence = (
            result.commitments,
            result.entity_frame_events,
            result.outputs,
        );
        if let Some(expected) = &oracle {
            assert_eq!(&evidence, expected);
        } else {
            oracle = Some(evidence);
        }
    }
}

#[test]
fn due_secret_ack_prepares_in_same_frame_and_missing_lock_terminates_w1_w4() {
    for case in [
        base_case(),
        Case {
            missing_lock: true,
            ..base_case()
        },
        Case {
            queued_starts: 8,
            ..base_case()
        },
    ] {
        let mut oracle = None;
        for workers in [1, 4] {
            let (result, mut accounts, peers) = run_case(workers, case);
            let status = account_statuses(&mut accounts, &peers);
            if case.queued_starts == 8 {
                assert_eq!(status, ["active"]);
                let entry = result.state.paybook.entries.iter().next().unwrap().1;
                assert_eq!(entry.secret_ack_deadline_at, Some(DUE + 1));
                assert_eq!(
                    result
                        .state
                        .j_batch_state
                        .as_ref()
                        .unwrap()
                        .batch
                        .dispute_starts
                        .len(),
                    8
                );
            } else if case.missing_lock {
                assert_eq!(status, ["active"]);
                assert!(result.state.paybook.entries.is_empty());
            } else {
                assert_eq!(status, ["dispute_preparing"]);
                assert_eq!(result.state.paybook.entries.len(), 1);
            }
            let evidence = (
                result.commitments,
                result.entity_frame_events,
                result.outputs,
            );
            if let Some(expected) = &oracle {
                assert_eq!(&evidence, expected);
            } else {
                oracle = Some(evidence);
            }
        }
    }
}

#[test]
fn due_secret_ack_deduplicates_peer_and_reserves_last_slot_in_deadline_order() {
    for workers in [1, 4] {
        let (result, mut accounts, peers) = run_case(
            workers,
            Case {
                peers: 2,
                locks_per_peer: 2,
                queued_starts: 7,
                ..Default::default()
            },
        );
        assert!(peers[0] > peers[1]);
        assert_eq!(
            account_statuses(&mut accounts, &peers),
            ["dispute_preparing", "active"]
        );
        let prepared = result
            .entity_frame_events
            .iter()
            .filter(|event| {
                matches!(event,
                    EntityFrameEvent::Status { message } if message.contains("Dispute prepared")
                )
            })
            .count();
        assert_eq!(prepared, 1, "two locks must prepare their peer only once");
        for (_, entry) in result.state.paybook.entries.iter() {
            let expected = if entry.inbound_entity.as_deref() == Some(peers[0].to_string().as_str())
            {
                DUE - 10
            } else {
                DUE + 1
            };
            assert_eq!(entry.secret_ack_deadline_at, Some(expected));
        }
    }
}

#[test]
fn due_secret_ack_of_an_unknown_account_is_idempotent() {
    let (result, mut accounts, peers) = run_case(
        1,
        Case {
            unknown_account: true,
            ..base_case()
        },
    );
    assert_eq!(account_statuses(&mut accounts, &peers), ["active"]);
    assert!(result.entity_frame_events.is_empty());
    assert_eq!(result.state.paybook.entries.len(), 1);
    let entry = result.state.paybook.entries.iter().next().unwrap().1;
    assert_eq!(entry.secret_ack_deadline_at, Some(DUE - 10));
}

/// The Account may still prepare its dispute, or wait for the chain to show the start.
#[test]
fn a_secret_of_a_frozen_payment_goes_on_chain_in_its_wake_frame_once_w1_w4() {
    let run = |workers, case: Case, status| {
        let (result, mut accounts, peers) = run_case(workers, case);
        let sent = |state: &EntityStateSlice| {
            let batch = state.j_batch_state.as_ref().expect("batch state");
            assert_eq!(batch.broadcast_count, 1);
            assert!(batch.batch.reveal_secrets.is_empty());
            let sent = batch.sent_batch.as_ref().expect("broadcast in this frame");
            sent.batch.reveal_secrets.clone()
        };
        let reveal = xln_rscore_entity_kernel::j_batch::SecretReveal {
            transformer: [0x77; 20],
            secret: [1; 32],
        };
        assert_eq!(sent(&result.state), [reveal]);
        assert_eq!(result.j_outputs.len(), 1);
        assert_eq!(account_statuses(&mut accounts, &peers), [status]);
        let root = accounts.accounts_root();
        accounts.complete_entity_round();
        let again = fixture::repeat_wake(result.state, &mut accounts);
        assert_eq!(sent(&again.state).len(), 1);
        assert!(again.j_outputs.is_empty());
        (result.commitments, root)
    };
    let preparing = Case {
        frozen_status: Some("dispute_preparing"),
        ..base_case()
    };
    let started = Case {
        active_dispute: true,
        ..base_case()
    };
    let observed = Case {
        on_chain: true,
        ..started
    };
    for (case, status) in [
        (preparing, "dispute_preparing"),
        (started, "disputed"),
        (observed, "disputed"),
    ] {
        assert_eq!(run(1, case, status), run(4, case, status));
    }
}

#[test]
fn frozen_secret_ack_without_a_lock_does_not_terminate_or_reprepare() {
    for status in ["dispute_preparing", "disputed"] {
        for workers in [1, 4] {
            let (result, mut accounts, peers) = run_case(
                workers,
                Case {
                    missing_lock: true,
                    frozen_status: Some(status),
                    ..base_case()
                },
            );
            assert_eq!(account_statuses(&mut accounts, &peers), [status]);
            assert!(result.entity_frame_events.is_empty());
            assert_eq!(result.state.paybook.entries.len(), 1);
            let entry = result.state.paybook.entries.iter().next().unwrap().1;
            assert!(entry.secret_ack_pending);
            assert_eq!(entry.secret_ack_deadline_at, Some(DUE - 10));
        }
    }
}

#[test]
fn due_secret_ack_with_expired_lock_keeps_prepare_in_same_frame_w1_w4() {
    let mut oracle = None;
    for workers in [1, 4] {
        let (result, mut accounts, peers) = run_case(
            workers,
            Case {
                expired_lock: true,
                ..base_case()
            },
        );
        assert_eq!(
            account_statuses(&mut accounts, &peers),
            ["dispute_preparing"]
        );
        let evidence = (
            result.commitments,
            result.entity_frame_events,
            result.outputs,
        );
        if let Some(expected) = &oracle {
            assert_eq!(&evidence, expected);
        } else {
            oracle = Some(evidence);
        }
    }
}

#[test]
fn due_secret_ack_with_verified_peer_hanko_starts_dispute_in_same_frame() {
    let mut oracle = None;
    for workers in [1, 4] {
        let (result, mut accounts, peers) = run_case(
            workers,
            Case {
                ready_proof: true,
                ..base_case()
            },
        );
        assert_eq!(account_statuses(&mut accounts, &peers), ["disputed"]);
        let views = accounts
            .local_financial_views(vec![(
                AccountId::from_bytes(*peers[0].as_bytes()),
                xln_rscore_batch::ResidentAccountFinancialViewRequest {
                    dispute: true,
                    ..Default::default()
                },
            )])
            .unwrap();
        let dispute = views[0].1.dispute.as_ref().unwrap();
        let counter = dispute.counterparty_dispute.as_ref().unwrap();
        let lane = result.state.j_batch_state.as_ref().unwrap();
        let sent = &lane
            .sent_batch
            .as_ref()
            .expect("the wake broadcasts the secret of the verified lock")
            .batch;
        let reveals = sent.reveal_secrets.iter().map(|reveal| reveal.secret);
        assert_eq!(reveals.collect::<Vec<_>>(), [[1; 32]]);
        assert!(sent.dispute_starts.is_empty());
        assert!(lane.auto_broadcast_draft, "the start leaves right behind");
        let starts = &lane.batch.dispute_starts;
        assert_eq!(starts.len(), 1);
        assert_eq!(starts[0].counterentity, *peers[0].as_bytes());
        assert_eq!(
            starts[0].nonce,
            ethabi::ethereum_types::U256::from(counter.nonce)
        );
        assert_eq!(starts[0].proofbody_hash, counter.proof_body_hash);
        assert_eq!(starts[0].sig, *counter.hanko.as_ref().unwrap());
        assert!(starts[0].starter_initial_arguments.is_empty());
        assert_eq!(result.j_outputs.len(), 1);
        let repeated = fixture::repeat_wake(result.state.clone(), &mut accounts);
        assert_eq!(repeated.state.j_batch_state, result.state.j_batch_state);
        assert!(repeated.routed_entity_outputs.is_empty());
        assert!(repeated.entity_frame_events.is_empty());
        let evidence = (
            result.commitments,
            result.entity_frame_events,
            result.outputs,
        );
        if let Some(expected) = &oracle {
            assert_eq!(&evidence, expected);
        } else {
            oracle = Some(evidence);
        }
    }
}

#[test]
fn scheduled_prepare_is_visible_to_later_manual_prepare_in_same_frame() {
    for workers in [1, 4] {
        let (_, mut accounts, peers) = run_case(
            workers,
            Case {
                manual_prepare: true,
                ..base_case()
            },
        );
        let views = accounts
            .local_financial_views(vec![(
                AccountId::from_bytes(*peers[0].as_bytes()),
                xln_rscore_batch::ResidentAccountFinancialViewRequest {
                    dispute: true,
                    ..Default::default()
                },
            )])
            .unwrap();
        let dispute = views[0].1.dispute.as_ref().unwrap();
        assert_eq!(dispute.status, "dispute_preparing");
        let CanonicalValue::Object(prepare) = dispute.dispute_prepare.as_ref().unwrap() else {
            panic!("prepare object");
        };
        let value = |name: &str| &prepare.iter().find(|(key, _)| key == name).unwrap().1;
        assert_eq!(
            value("readyAfter"),
            &CanonicalValue::Number(CanonicalNumber::try_from_u64(DUE).unwrap()),
            "later manual cooldown cannot overwrite the wake-owned intent"
        );
        assert_eq!(
            value("reason"),
            &CanonicalValue::String("auto-prepare-dispute-after-secret-ack-timeout".into())
        );
    }
}

#[test]
fn fixpay_5_height_expiry_does_not_accelerate_secret_ack_enforcement() {
    let mut oracle = None;
    for workers in [1, 4] {
        let (result, mut accounts, peers) = run_case(
            workers,
            Case {
                height_expired_early: true,
                ..base_case()
            },
        );
        assert_eq!(account_statuses(&mut accounts, &peers), ["active"]);
        let evidence = (
            result.commitments,
            result.entity_frame_events,
            result.outputs,
        );
        if let Some(expected) = &oracle {
            assert_eq!(&evidence, expected);
        } else {
            oracle = Some(evidence);
        }
    }
}

#[test]
fn fixpay_5_entity_queued_secret_resolve_retains_ack_reserve() {
    assert_withheld_resolve_reserve(false);
}

#[test]
fn fixpay_5_entity_signed_pending_secret_resolve_retains_ack_reserve() {
    assert_withheld_resolve_reserve(true);
}

fn assert_withheld_resolve_reserve(proposed: bool) {
    for now in [50_000, 70_000] {
        let mut oracle = None;
        for workers in [1, 4] {
            let (result, mut accounts, peers) = run_case(
                workers,
                Case {
                    withheld_resolve: Some(proposed),
                    wake_at: Some(now),
                    ..base_case()
                },
            );
            assert_eq!(
                account_statuses(&mut accounts, &peers),
                [if now == 50_000 {
                    "active"
                } else {
                    "dispute_preparing"
                }]
            );
            let entry = result.state.paybook.entries.iter().next().unwrap().1;
            assert!(entry.secret_ack_pending);
            assert_eq!(entry.secret_ack_deadline_at, Some(170_000));
            assert_eq!(
                result
                    .entity_frame_events
                    .iter()
                    .filter(|event| matches!(event,
                        EntityFrameEvent::Status { message } if message.contains("Dispute prepared")
                    ))
                    .count(),
                usize::from(now == 70_000)
            );
            let evidence = (
                result.commitments,
                result.entity_frame_events,
                result.outputs,
            );
            if let Some(expected) = &oracle {
                assert_eq!(&evidence, expected);
            } else {
                oracle = Some(evidence);
            }
        }
    }
}
