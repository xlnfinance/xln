//! Parity target: `core/entity/tx/j-events-board.ts`.

use ethabi::ethereum_types::U256;
use xln_rscore_engine::{BoardActivatedEvent, JurisdictionEvent};

use super::ingress::{JEventContext, MAX_SAFE_INTEGER, event_block, invalid, push_status, suffix};
use crate::scheduler::{ScheduledHook, ScheduledHookKind};
use crate::{EntityFrameAuthority, EntityKernelError, EntityStateSlice};

/// A counterparty with a new board has a day to sign the Account again. Then this Runtime starts the dispute itself,
/// while the old signature is still valid. No watchtower does it for an offline user: whoever starts a dispute
/// chooses its state.
const REFRESH_DEADLINE_MS: u64 = 24 * 60 * 60 * 1_000;
const BOARD_GRACE_MS: u64 = 7 * REFRESH_DEADLINE_MS;

/// The three events that advance certified board authority.
pub(super) fn apply(
    state: &mut EntityStateSlice,
    authority: Option<&EntityFrameAuthority>,
    context: &mut JEventContext<'_>,
    event: &JurisdictionEvent,
) -> Result<(), EntityKernelError> {
    let jurisdiction = authority
        .and_then(|authority| authority.config.jurisdiction.as_ref())
        .ok_or_else(|| invalid("CERTIFIED_BOARD_ENTITY_JURISDICTION_MISSING"))?;
    let stack_key = crate::certified_board_stack_key(jurisdiction)?;
    let registry = state
        .certified_board_state
        .get_or_insert_with(|| crate::CertifiedBoardState::empty(stack_key));
    if registry.stack_key != stack_key {
        return Err(invalid("CERTIFIED_BOARD_STACK_MISMATCH"));
    }
    registry.apply_j_event(event)?;
    push_status(
        &mut context.events,
        format!(
            "🔐 BOARD AUTHORITY: {} | Block {}",
            event.kind(),
            event_block(event)
        ),
    );
    match event {
        JurisdictionEvent::BoardActivated(event)
            if event
                .entity_id
                .as_hex()
                .eq_ignore_ascii_case(&state.entity_id) =>
        {
            let board_epoch = state
                .certified_board_state
                .as_ref()
                .and_then(|registry| registry.resolve(event.entity_id.as_bytes()))
                .map(|record| record.board_epoch)
                .ok_or_else(|| invalid("ENTITY_REGISTRY_ACTION_CERTIFIED_BOARD_MISSING"))?;
            replace_own_board(state, context, board_epoch)
        }
        JurisdictionEvent::BoardActivated(event) => await_peer_refresh(state, context, event),
        _ => Ok(()),
    }
}

/// The replaced board signed the pending registry action, so it expires. There
/// are no Account proofs to sign again: this engine opens Accounts only for an
/// Entity that is its own board hash, and the registry replaces only the boards
/// of registered ones.
fn replace_own_board(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    board_epoch: u64,
) -> Result<(), EntityKernelError> {
    if let Some(actions) = state.entity_registry_action_state.as_mut()
        && let Some(pending) = &actions.pending
    {
        let certified = U256::from(board_epoch);
        if pending.board_epoch > certified {
            return Err(invalid("ENTITY_REGISTRY_ACTION_PENDING_BOARD_EPOCH_AHEAD"));
        }
        if pending.board_epoch < certified {
            actions.pending = None;
            push_status(
                &mut context.events,
                "🛑 Pending EntityRegistry action expired at board activation",
            );
        }
    }
    if let Some(crontab) = state.crontab.as_mut() {
        crate::cancel_hook(crontab, "board-hanko-refresh")?;
    }
    Ok(())
}

/// The peer's old signatures expire with its old board, so it owes fresh ones.
fn await_peer_refresh(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    event: &BoardActivatedEvent,
) -> Result<(), EntityKernelError> {
    let account_id = event.entity_id.as_hex();
    if context
        .views
        .get(&account_id)
        .is_none_or(|view| view.current_height == 0)
    {
        return Ok(());
    }
    let board_epoch = u64::try_from(&event.board_epoch).map_err(|_| invalid("BOARD_EPOCH"))?;
    let trigger_at = refresh_deadline(state.timestamp, event)?;
    let crontab = state
        .crontab
        .as_mut()
        .ok_or_else(|| invalid("COUNTERPARTY_BOARD_HANKO_REFRESH_CRONTAB_MISSING"))?;
    push_status(
        &mut context.events,
        format!(
            "⏳ Awaiting current-board Account Hanko refresh from {} within 24h",
            suffix(&account_id, 4)
        ),
    );
    crate::schedule_hook(
        crontab,
        ScheduledHook {
            id: format!("counterparty-board-hanko-refresh:{account_id}:{board_epoch}"),
            trigger_at,
            kind: ScheduledHookKind::CounterpartyBoardHankoRefreshDeadline {
                account_id,
                board_epoch,
            },
        },
    )
}

/// 24 hours from now, but also within 24 hours of the activation on chain.
fn refresh_deadline(now: u64, event: &BoardActivatedEvent) -> Result<u64, EntityKernelError> {
    let valid_until = u64::try_from(&event.previous_board_valid_until)
        .ok()
        .and_then(|seconds| seconds.checked_mul(1_000))
        .filter(|milliseconds| *milliseconds <= MAX_SAFE_INTEGER)
        .ok_or_else(|| invalid("COUNTERPARTY_BOARD_VALID_UNTIL_INVALID"))?;
    let on_chain = (valid_until + REFRESH_DEADLINE_MS).saturating_sub(BOARD_GRACE_MS);
    Ok(now.max((now + REFRESH_DEADLINE_MS).min(valid_until).min(on_chain)))
}

#[cfg(test)]
mod tests {
    use num_bigint::BigInt;
    use xln_rscore_engine::JEventMetadata;

    use super::*;
    use crate::j_events::disputes::tests::{Range, entity};

    const DAY_MS: u64 = REFRESH_DEADLINE_MS;
    const NOW: u64 = 100 * DAY_MS;

    /// `byte` activated its second board `age_ms` before `NOW`.
    fn activation(byte: u8, age_ms: u64) -> BoardActivatedEvent {
        BoardActivatedEvent {
            metadata: JEventMetadata::default(),
            entity_id: entity(byte),
            previous_board_hash: [1; 32],
            new_board_hash: [2; 32],
            previous_board_valid_until: BigInt::from((NOW + 7 * DAY_MS - age_ms) / 1_000),
            board_epoch: BigInt::from(2),
            encoded_board: Vec::new(),
        }
    }

    fn scheduled(range: &Range) -> Vec<ScheduledHook> {
        let crontab = range.state.crontab.as_ref().expect("crontab");
        crontab.hooks.due(u64::MAX).cloned().collect()
    }

    #[test]
    fn a_rotated_peer_gets_a_day_from_its_activation_to_sign_again() {
        // (age of the activation, deadline)
        let cases = [
            (0, NOW + DAY_MS),
            (DAY_MS / 2, NOW + DAY_MS / 2),
            (3 * DAY_MS, NOW),
            (30 * DAY_MS, NOW),
        ];
        for (age, trigger_at) in cases {
            let mut range = Range::new(NOW);
            range.state.crontab = Some(crate::CrontabState::default());
            let event = activation(0x22, age);
            range
                .apply(|state, context| await_peer_refresh(state, context, &event))
                .expect("activation");
            let account_id = entity(0x22).as_hex();
            assert_eq!(
                scheduled(&range),
                [ScheduledHook {
                    id: format!("counterparty-board-hanko-refresh:{account_id}:2"),
                    trigger_at,
                    kind: ScheduledHookKind::CounterpartyBoardHankoRefreshDeadline {
                        account_id,
                        board_epoch: 2,
                    },
                }]
            );
            assert_eq!(
                range.messages(),
                ["⏳ Awaiting current-board Account Hanko refresh from 2222 within 24h"]
            );
        }
    }

    #[test]
    fn only_a_peer_with_a_committed_frame_owes_signatures() {
        let mut range = Range::new(NOW);
        range.state.crontab = Some(crate::CrontabState::default());
        range.view().current_height = 0;
        for byte in [0x22, 0x33] {
            let event = activation(byte, 0);
            range
                .apply(|state, context| await_peer_refresh(state, context, &event))
                .expect("no Account to refresh");
            assert!(scheduled(&range).is_empty() && range.messages().is_empty());
        }
    }

    #[test]
    fn our_own_activation_expires_the_action_that_the_old_board_signed() {
        let action = |board_epoch| crate::EntityRegistryActionIntent {
            entity_id: entity(0x11).as_hex(),
            entity_number: U256::one(),
            chain_id: U256::one(),
            entity_registry_address: [3; 20],
            board_epoch,
            action_nonce: U256::one(),
            action_hash: [4; 32],
            generation: 1,
            created_at: NOW,
            payload: crate::EntityRegistryActionPayload::Cancel {
                cancelled_action_hash: [5; 32],
                cancelled_action_kind: 1,
            },
        };
        for (signed_epoch, survives) in [(1, false), (2, true)] {
            let mut range = Range::new(NOW);
            range.state.entity_registry_action_state = Some(crate::EntityRegistryActionState {
                pending: Some(action(U256::from(signed_epoch))),
                ..Default::default()
            });
            range
                .apply(|state, context| replace_own_board(state, context, 2))
                .expect("own activation");
            let actions = range.state.entity_registry_action_state.as_ref();
            assert_eq!(actions.expect("actions").pending.is_some(), survives);
            assert_eq!(range.messages().is_empty(), survives);
        }
    }
}
