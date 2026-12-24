use std::collections::BTreeMap;

use xln_rscore_engine::AccountTx;

use crate::{EntityFrameEvent, EntityKernelError, EntityStateSlice};

use super::types::{ExtendCreditEntityTx, LocalAccountFinancialView};

pub(super) fn apply_extend_credit(
    state: &mut EntityStateSlice,
    tx: ExtendCreditEntityTx,
    account_views: &BTreeMap<String, LocalAccountFinancialView>,
    account_txs: &mut Vec<(String, AccountTx)>,
    events: &mut Vec<EntityFrameEvent>,
    wake_targets: &mut Vec<String>,
) -> Result<(), EntityKernelError> {
    // TypeScript treats a missing Account as an unchanged Entity transition.
    if !state.known_accounts.contains(&tx.counterparty_entity_id) {
        return Ok(());
    }
    let cap = state
        .credit
        .token_hard_limit(&tx.counterparty_entity_id, tx.token_id)
        .map_err(EntityKernelError::output)?;
    if let Some(cap) = cap.filter(|cap| tx.amount > *cap) {
        let signed = account_views
            .get(&tx.counterparty_entity_id)
            .ok_or_else(|| EntityKernelError::local("extendCredit", "ACCOUNT_VIEW_MISSING"))?
            .signed_peer_credit_limit
            .get(&tx.token_id);
        // The owner may always lower a limit, even to one that is still above the cap.
        if signed.is_none_or(|signed| tx.amount > *signed) {
            return Err(EntityKernelError::rejected(
                "extendCredit",
                format!(
                    "ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token={}:limitRequested={}:limit={cap}",
                    tx.token_id.get(),
                    tx.amount
                ),
            ));
        }
    }
    crate::lendbook::requests::approve_covered(
        state.lending.as_mut(),
        &crate::lendbook::requests::request_key(
            &tx.counterparty_entity_id,
            tx.token_id.get().into(),
            "credit",
        ),
        &tx.amount,
    )?;
    events.push(EntityFrameEvent::Status {
        message: format!(
            "💳 Extended credit of {} to {}",
            tx.amount,
            &tx.counterparty_entity_id[tx.counterparty_entity_id.len() - 4..]
        ),
    });
    account_txs.push((
        tx.counterparty_entity_id,
        AccountTx::SetCreditLimit {
            token_id: tx.token_id,
            amount: tx.amount,
        },
    ));
    wake_targets.push(state.entity_id.clone());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_financial::test_fixtures::account_view;
    use num_bigint::BigInt;
    use xln_rscore_engine::TokenId;
    use xln_rscore_protocol::CanonicalValue as V;

    fn entity(byte: &str) -> String {
        format!("0x{}", byte.repeat(32))
    }

    #[test]
    fn exact_ts_credit_projection_and_missing_account_noop() {
        let owner = entity("11");
        let peer = entity("22");
        let mut state = EntityStateSlice::empty(owner.clone(), 100);
        let tx = ExtendCreditEntityTx {
            counterparty_entity_id: peer.clone(),
            token_id: TokenId::new(2).expect("token"),
            amount: BigInt::from(7),
        };
        let (mut account_txs, mut events, mut wakes) = (Vec::new(), Vec::new(), Vec::new());
        apply_extend_credit(
            &mut state,
            tx.clone(),
            &BTreeMap::new(),
            &mut account_txs,
            &mut events,
            &mut wakes,
        )
        .expect("missing Account");
        assert!(account_txs.is_empty() && events.is_empty() && wakes.is_empty());

        state.known_accounts.insert(peer.clone());
        apply_extend_credit(
            &mut state,
            tx,
            &BTreeMap::new(),
            &mut account_txs,
            &mut events,
            &mut wakes,
        )
        .expect("known Account");
        assert!(matches!(
            account_txs.as_slice(),
            [(account_id, AccountTx::SetCreditLimit { token_id, amount })]
                if account_id == &peer && token_id.get() == 2 && amount == &BigInt::from(7)
        ));
        assert_eq!(wakes, vec![owner]);
        assert!(
            matches!(events.as_slice(), [EntityFrameEvent::Status { message }] if message.ends_with("2222"))
        );
    }

    /// Parity target: `handleExtendCreditEntityTx`. The cap of token 1 is 100, token 2 has none.
    #[test]
    fn the_owners_cap_bounds_every_raise_and_no_lowering() {
        let peer = entity("22");
        let mut state = EntityStateSlice::empty(entity("11"), 100);
        state.known_accounts.insert(peer.clone());
        let caps = V::Object(vec![("1".into(), V::BigInt(100.into()))]);
        let policy = V::Object(vec![
            ("usdCreditLimitMinor".into(), V::Null),
            ("tokenHardLimits".into(), caps),
        ]);
        state.credit.configure(&peer, &policy, 100).expect("policy");
        for (token, signed, amount, refused) in [
            (1, None, 100, false),
            (1, None, 101, true),
            (1, Some(50), 101, true),
            (1, Some(150), 151, true),
            (1, Some(150), 150, false),
            (1, Some(150), 120, false),
            (2, Some(150), 151, false),
        ] {
            let token_id = TokenId::new(token).expect("token");
            let mut view = account_view();
            // A change that still waits is not signed, so it raises no limit.
            view.owner_peer_credit_limit.insert(token_id, 1_000.into());
            if let Some(signed) = signed {
                view.signed_peer_credit_limit
                    .insert(token_id, signed.into());
            }
            let tx = ExtendCreditEntityTx {
                counterparty_entity_id: peer.clone(),
                token_id,
                amount: amount.into(),
            };
            let (mut account_txs, mut events, mut wakes) = (Vec::new(), Vec::new(), Vec::new());
            let result = apply_extend_credit(
                &mut state,
                tx,
                &BTreeMap::from([(peer.clone(), view)]),
                &mut account_txs,
                &mut events,
                &mut wakes,
            );
            let expected = if refused {
                Err(EntityKernelError::rejected(
                    "extendCredit",
                    format!(
                        "ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=1:limitRequested={amount}:limit=100"
                    ),
                ))
            } else {
                Ok(())
            };
            assert_eq!(result, expected, "token {token}, {signed:?} to {amount}");
            let written = usize::from(!refused);
            assert_eq!([account_txs.len(), events.len(), wakes.len()], [written; 3]);
        }
    }
}
