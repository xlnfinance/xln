//! Exact inbound HTLC context materialization for the live Runtime path.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use num_bigint::BigInt;
use xln_rscore_batch::{AccountId, AccountInputKind};
use xln_rscore_engine::{
    AccountTx, DeliveryMode, HTLC_OPAQUE_CIPHERTEXT_VERSION, IncomingFrame, OpaqueHtlcCiphertext,
    TokenId,
};
use xln_rscore_entity_kernel::{
    DecodedOnionLayer, DecryptedHtlcLayer, DirectPaymentEntityTx, HtlcMaterializeEnvironment,
    HtlcMaterializeInput, HtlcPreparedBinding, HtlcPreparedOutcome, KnownAccounts,
    LocalEntityFinancialTx, PreparedAccountView, PreparedContextError, PreparedHtlcEntry,
    PreparedOriginatedHtlcPayment, decrypt_htlc_materialize_inputs,
    materialize_decrypted_htlc_entries, paybook_outbound_obligation, required_htlc_account_tokens,
    validate_htlc_materialize_input,
};
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use super::{EntityInfraMaterializeRequest, FreshEntityContextError, InboundHtlcInfrastructure};

fn account_id(value: &str) -> Result<AccountId, FreshEntityContextError> {
    xln_rscore_protocol::hex_util::decode_hex_array_ascii::<32>(value)
        .map(AccountId::from_bytes)
        .ok_or_else(|| FreshEntityContextError::HtlcInfrastructureInvalid("ACCOUNT_ID".into()))
}

fn object(entries: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
    let mut entries = entries
        .into_iter()
        .map(|(key, value)| (key.to_string(), value))
        .collect::<Vec<_>>();
    entries.sort_by(|left, right| left.0.encode_utf16().cmp(right.0.encode_utf16()));
    CanonicalValue::Object(entries)
}

fn text(value: impl Into<String>) -> CanonicalValue {
    CanonicalValue::String(value.into())
}

fn number(value: u64) -> Result<CanonicalValue, FreshEntityContextError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|_| FreshEntityContextError::HtlcInfrastructureInvalid("NUMBER".into()))
}

fn bigint(value: &BigInt) -> CanonicalValue {
    CanonicalValue::BigInt(value.clone())
}

fn collect_frame(
    row: &xln_rscore_batch::AccountInputRow,
    frame: &IncomingFrame,
    output: &mut Vec<HtlcMaterializeInput>,
) {
    for tx in &frame.frame.txs {
        let AccountTx::HtlcLock(lock) = tx else {
            continue;
        };
        let Some(envelope) = lock.envelope.clone() else {
            continue;
        };
        output.push(HtlcMaterializeInput {
            binding: HtlcPreparedBinding {
                from_entity_id: hex(&row.input.envelope.from_entity_id),
                to_entity_id: hex(&row.input.envelope.to_entity_id),
                domain: row.input.envelope.domain.clone(),
                account_frame_hash: hex(&frame.state_hash),
                account_height: frame.frame.height,
                envelope_hash: hex(&envelope.integrity_hash()),
                hashlock: lock.hashlock.to_string(),
                token_id: lock.token_id.get(),
                amount: lock.amount.clone(),
                timelock: lock.timelock.clone(),
                reveal_before_height: lock.reveal_before_height,
            },
            envelope,
        });
    }
}

/// Impossible terms go first, then contradictions: an identical repeat is the same fact. Every
/// fault names its input row, as TS `refuseInvalidInboundBindings` and `canonicalizeInboundEntries` do.
pub(super) fn collect_inputs(
    request: &EntityInfraMaterializeRequest<'_>,
) -> Result<Vec<(usize, HtlcMaterializeInput)>, FreshEntityContextError> {
    let mut output = Vec::new();
    let mut rows = Vec::new();
    for (row, input) in request.account_inputs.iter().enumerate() {
        match &input.input.kind {
            AccountInputKind::AckFrame { frame, .. } => collect_frame(input, frame, &mut output),
            AccountInputKind::Ack(_)
            | AccountInputKind::Dispute(_)
            | AccountInputKind::BoardHankoRefresh(_) => {}
        }
        rows.resize(output.len(), row);
    }
    let invalid = output
        .iter()
        .zip(&rows)
        .filter(|(input, _)| validate_htlc_materialize_input(input).is_err())
        .map(|(_, row)| *row)
        .collect::<BTreeSet<_>>();
    if !invalid.is_empty() {
        return Err(FreshEntityContextError::InboundHtlcInvalid {
            rows: invalid.into_iter().collect(),
        });
    }
    Ok(rows.into_iter().zip(output).collect())
}

pub(super) fn refuse_conflicts(
    inputs: &[(usize, HtlcMaterializeInput)],
) -> Result<(), FreshEntityContextError> {
    let mut first = BTreeMap::new();
    let mut conflicts = BTreeSet::new();
    for (row, input) in inputs {
        let binding = &input.binding;
        let key = (&binding.account_frame_hash, &binding.hashlock);
        if first.entry(key).or_insert(binding) != &binding {
            conflicts.insert(*row);
        }
    }
    if !conflicts.is_empty() {
        return Err(FreshEntityContextError::InboundHtlcConflict {
            rows: conflicts.into_iter().collect(),
        });
    }
    Ok(())
}

fn envelope(value: &OpaqueHtlcCiphertext) -> Result<CanonicalValue, FreshEntityContextError> {
    Ok(object(vec![
        ("version", text(HTLC_OPAQUE_CIPHERTEXT_VERSION)),
        ("ciphertext", text(value.ciphertext())),
    ]))
}

fn binding(value: &HtlcPreparedBinding) -> Result<CanonicalValue, FreshEntityContextError> {
    Ok(object(vec![
        ("fromEntityId", text(value.from_entity_id.clone())),
        ("toEntityId", text(value.to_entity_id.clone())),
        (
            "domain",
            object(vec![
                ("chainId", number(value.domain.chain_id())?),
                (
                    "depositoryAddress",
                    text(value.domain.depository_address().as_hex()),
                ),
            ]),
        ),
        ("accountFrameHash", text(value.account_frame_hash.clone())),
        ("accountHeight", number(value.account_height)?),
        ("envelopeHash", text(value.envelope_hash.clone())),
        ("hashlock", text(value.hashlock.clone())),
        ("tokenId", number(u64::from(value.token_id))?),
        ("amount", bigint(&value.amount)),
        ("timelock", bigint(&value.timelock)),
        ("revealBeforeHeight", number(value.reveal_before_height)?),
    ]))
}

fn outcome(value: &HtlcPreparedOutcome) -> Result<CanonicalValue, FreshEntityContextError> {
    match value {
        HtlcPreparedOutcome::Reject { reason } => Ok(object(vec![
            ("kind", text("reject")),
            ("reason", text(reason.clone())),
        ])),
        HtlcPreparedOutcome::Forward {
            next_hop_entity_id,
            forward_amount,
            inner_envelope,
        } => Ok(object(vec![
            ("kind", text("forward")),
            ("nextHopEntityId", text(next_hop_entity_id.clone())),
            ("forwardAmount", bigint(forward_amount)),
            ("innerEnvelope", envelope(inner_envelope)?),
        ])),
        HtlcPreparedOutcome::Final {
            secret,
            description,
            started_at_ms,
        } => {
            let mut row = vec![("kind", text("final")), ("secret", text(secret.clone()))];
            if let Some(description) = description {
                row.push(("description", text(description.clone())));
            }
            if let Some(started_at_ms) = started_at_ms {
                row.push(("startedAtMs", number(*started_at_ms)?));
            }
            Ok(object(row))
        }
    }
}

fn entry(value: &PreparedHtlcEntry) -> Result<CanonicalValue, FreshEntityContextError> {
    Ok(object(vec![
        ("binding", binding(&value.binding)?),
        ("outcome", outcome(&value.outcome)?),
    ]))
}

type PreparedInboundHtlcContext = (
    Vec<PreparedHtlcEntry>,
    Vec<CanonicalValue>,
    BTreeMap<(String, String), String>,
);

fn non_negative(value: BigInt) -> BigInt {
    if value > BigInt::from(0) {
        value
    } else {
        BigInt::from(0)
    }
}

fn valid_direct_payment_reservation(
    state_entity_id: &str,
    known_accounts: &KnownAccounts,
    tx: &DirectPaymentEntityTx,
) -> Option<(String, u16, BigInt)> {
    if tx.amount < BigInt::from(1) || tx.amount.bits() > 256 {
        return None;
    }
    if tx.route.is_empty() || tx.route.len() > 100 {
        return None;
    }
    if !tx
        .route
        .first()
        .is_some_and(|hop| hop.eq_ignore_ascii_case(state_entity_id))
        || !tx
            .route
            .last()
            .is_some_and(|hop| hop.eq_ignore_ascii_case(&tx.target_entity_id))
    {
        return None;
    }
    match tx.delivery_mode {
        DeliveryMode::Direct if tx.trusted_gateway_entity_id.is_some() || tx.route.len() != 2 => {
            return None;
        }
        DeliveryMode::Trusted => {
            let gateway = tx.route.get(1)?;
            if tx.route.len() != 3
                || !tx
                    .trusted_gateway_entity_id
                    .as_ref()
                    .is_some_and(|expected| expected.eq_ignore_ascii_case(gateway))
                || gateway.eq_ignore_ascii_case(state_entity_id)
                || gateway.eq_ignore_ascii_case(&tx.target_entity_id)
            {
                return None;
            }
        }
        DeliveryMode::Direct => {}
    }
    let next_hop = tx.route.get(1)?.to_ascii_lowercase();
    if !known_accounts.contains(&next_hop) {
        return None;
    }
    Some((next_hop, tx.token_id.get(), tx.debit()?.clone()))
}

pub(super) fn materialize_inbound_htlc_context(
    infrastructure: &InboundHtlcInfrastructure,
    reachability: &(
        crate::processor::EntityRouteTable,
        crate::transport::InboundSessionTable,
    ),
    request: &mut EntityInfraMaterializeRequest<'_>,
    inputs: Vec<(usize, HtlcMaterializeInput)>,
    origins: Option<&BTreeMap<String, PreparedOriginatedHtlcPayment>>,
) -> Result<PreparedInboundHtlcContext, FreshEntityContextError> {
    let total_started = Instant::now();
    let input_count = inputs.len();
    debug_assert!(!inputs.is_empty());
    let (row_indices, raw_inputs): (Vec<_>, Vec<_>) = inputs.into_iter().unzip();
    let worker_count = request.replica.accounts.worker_count();
    let chunk_size = raw_inputs.len().div_ceil(worker_count);
    let mut inputs = raw_inputs.into_iter();
    let chunks = (0..worker_count)
        .map(|_| inputs.by_ref().take(chunk_size).collect::<Vec<_>>())
        .filter(|chunk| !chunk.is_empty())
        .collect::<Vec<_>>();
    let public_key = request.state.entity.entity_encryption_public_key;
    let private_key = infrastructure.owner_private_key(
        &request.state.entity.entity_id,
        public_key,
        request.entity_encryption_seed,
    )?;
    let decrypted = request
        .replica
        .accounts
        .map_stateless_ordered(chunks, move |chunk| {
            decrypt_htlc_materialize_inputs(chunk, &public_key, &private_key)
        })
        .map_err(|error| FreshEntityContextError::HtlcAccountRead(error.to_string()))?
        .into_iter()
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    let decrypt_done = total_started.elapsed();
    let mut observed_peer_by_prepared = BTreeMap::new();
    for input in &decrypted {
        let DecryptedHtlcLayer::Decoded(DecodedOnionLayer::Forward { next_hop, .. }) = &input.layer
        else {
            continue;
        };
        let key = (
            input.binding.account_frame_hash.clone(),
            input.binding.hashlock.clone(),
        );
        if let Some(previous) = observed_peer_by_prepared.insert(key.clone(), next_hop.clone())
            && previous != *next_hop
        {
            return Err(FreshEntityContextError::Htlc(
                PreparedContextError::BindingConflict {
                    key: format!("{}:{}", key.0, key.1),
                },
            ));
        }
    }
    // The payer names the next hop. Nobody has to have an Account here: that forward is refused, not the pass.
    let mut requested = required_htlc_account_tokens(&decrypted);
    requested.retain(|peer, _| request.state.entity.known_accounts.contains(peer));
    let requested_account_count = requested.len();
    let mut paybook_by_hop_token = BTreeMap::<(String, u16), Vec<(String, BigInt)>>::new();
    let mut lock_ids_by_account = BTreeMap::<String, BTreeSet<String>>::new();
    for (_, paybook_entry) in request.state.entity.paybook.entries.iter() {
        if paybook_entry.outbound_settled || paybook_entry.secret.is_some() {
            continue;
        }
        let (Some(peer), Some(token)) = (
            paybook_entry.outbound_entity.as_deref(),
            paybook_entry.token_id,
        ) else {
            continue;
        };
        let peer_lower = peer.to_ascii_lowercase();
        if !requested
            .get(&peer_lower)
            .is_some_and(|tokens| tokens.contains(&token))
        {
            continue;
        }
        lock_ids_by_account
            .entry(peer_lower.clone())
            .or_default()
            .insert(paybook_entry.hashlock.clone());
        paybook_by_hop_token
            .entry((peer_lower, token))
            .or_default()
            .push((
                paybook_entry.hashlock.clone(),
                paybook_outbound_obligation(paybook_entry),
            ));
    }
    let account_requests = requested
        .iter()
        .map(|(entity_id, tokens)| {
            let tokens = tokens
                .iter()
                .map(|token| {
                    TokenId::new(u32::from(*token)).map_err(|error| {
                        FreshEntityContextError::HtlcInfrastructureInvalid(error.to_string())
                    })
                })
                .collect::<Result<Vec<_>, _>>()?;
            let lock_ids = lock_ids_by_account
                .get(entity_id)
                .map(|ids| ids.iter().cloned().collect())
                .unwrap_or_default();
            Ok((account_id(entity_id)?, (tokens, lock_ids)))
        })
        .collect::<Result<Vec<_>, FreshEntityContextError>>()?;
    let plan_done = total_started.elapsed();
    let views = request
        .replica
        .accounts
        .read_head_htlc_capacity_views(account_requests)
        .map_err(|error| FreshEntityContextError::HtlcAccountRead(error.to_string()))?;
    let view_count = views.len();
    let views = views.into_iter().collect::<BTreeMap<_, _>>();
    let views_done = total_started.elapsed();
    let mut active_by_entity = BTreeMap::<String, bool>::new();
    let mut raw_by_hop_token = BTreeMap::<(String, u16), (BigInt, BigInt)>::new();
    let mut available_by_hop_token = BTreeMap::<(String, u16), BigInt>::new();
    let mut unclamped_by_hop_token = BTreeMap::<(String, u16), BigInt>::new();
    let mut assertions = BTreeMap::<String, bool>::new();
    let mut existing_paybook_obligations = BTreeMap::<(String, u16, String), BigInt>::new();
    for (entity_id, tokens) in &requested {
        // An Account in a dispute takes no new lock, so for a forward it is missing.
        let Some((active @ true, capacities, committed_locks)) = views.get(&account_id(entity_id)?)
        else {
            continue;
        };
        active_by_entity.insert(entity_id.clone(), *active);
        if let Some(online) = reachability
            .0
            .is_paybook_peer_online(entity_id, &reachability.1)
            .map_err(|error| {
                FreshEntityContextError::HtlcInfrastructureInvalid(error.to_string())
            })?
        {
            assertions.insert(entity_id.clone(), online);
        }
        for token_id in tokens {
            let token = TokenId::new(u32::from(*token_id)).map_err(|error| {
                FreshEntityContextError::HtlcInfrastructureInvalid(error.to_string())
            })?;
            let (in_capacity, out_capacity) = capacities
                .get(&token)
                .cloned()
                .unwrap_or_else(|| (BigInt::from(0), BigInt::from(0)));
            let mut uncommitted = BigInt::from(0);
            if let Some(obligations) = paybook_by_hop_token.get(&(entity_id.clone(), *token_id)) {
                for (hashlock, obligation) in obligations {
                    if !committed_locks.contains(hashlock) {
                        uncommitted += obligation;
                        *existing_paybook_obligations
                            .entry((entity_id.clone(), *token_id, hashlock.to_ascii_lowercase()))
                            .or_default() += obligation;
                    }
                }
            }
            let key = (entity_id.clone(), *token_id);
            let unclamped = &out_capacity - &uncommitted;
            available_by_hop_token.insert(key.clone(), non_negative(unclamped.clone()));
            unclamped_by_hop_token.insert(key.clone(), unclamped);
            raw_by_hop_token.insert(key, (in_capacity, out_capacity));
        }
    }
    // Mirror TS `collectInboundEntries`: collect same-frame originated HTLCs
    // and valid direct payments at the exact inbound input position they precede.
    let mut pre_input_reservations = BTreeMap::<usize, Vec<(String, u16, BigInt)>>::new();
    let mut local_cursor = 0_usize;
    let local_len = request.local_financial_txs.len();
    for (input_idx, &row_index) in row_indices.iter().enumerate() {
        let row_prefix = request
            .local_tx_prefix_by_row
            .get(row_index)
            .copied()
            .unwrap_or(local_len)
            .min(local_len);
        if row_prefix < local_cursor {
            continue;
        }
        for tx in &request.local_financial_txs[local_cursor..row_prefix] {
            let reservation = match tx {
                LocalEntityFinancialTx::HtlcPayment(tx) => {
                    let Some(origin) = origins.and_then(|map| map.get(&tx.tx_hash)) else {
                        continue;
                    };
                    let next_hop = origin.next_hop_entity_id.to_ascii_lowercase();
                    if active_by_entity.get(&next_hop) != Some(&true) {
                        continue;
                    }
                    (next_hop, origin.token_id, origin.sender_lock_amount.clone())
                }
                LocalEntityFinancialTx::DirectPayment(tx) => {
                    let Some(reservation) = valid_direct_payment_reservation(
                        &request.state.entity.entity_id,
                        &request.state.entity.known_accounts,
                        tx,
                    ) else {
                        continue;
                    };
                    reservation
                }
                _ => continue,
            };
            if requested
                .get(&reservation.0)
                .is_some_and(|tokens| tokens.contains(&reservation.1))
            {
                pre_input_reservations
                    .entry(input_idx)
                    .or_default()
                    .push(reservation);
            }
        }
        local_cursor = row_prefix;
    }
    let mut accounts = BTreeMap::new();
    for (key, (in_capacity, out_capacity)) in raw_by_hop_token {
        let online = assertions.get(&key.0).copied();
        let available = available_by_hop_token
            .remove(&key)
            .unwrap_or_else(|| out_capacity.clone());
        let unclamped = unclamped_by_hop_token
            .remove(&key)
            .unwrap_or_else(|| out_capacity.clone());
        accounts.insert(
            key,
            PreparedAccountView {
                online,
                out_capacity,
                in_capacity,
                available_out_capacity: Some(available),
                unclamped_available_out_capacity: Some(unclamped),
            },
        );
    }
    let materialized = materialize_decrypted_htlc_entries(
        decrypted,
        &HtlcMaterializeEnvironment {
            payment: xln_rscore_entity_kernel::PaymentTiming::of(
                request
                    .replica
                    .entity_consensus
                    .state
                    .authority
                    .config
                    .jurisdiction
                    .as_ref(),
            ),
            entity_encryption_public_key: public_key,
            entity_encryption_private_key: private_key,
            entity_timestamp: request.timestamp,
            last_finalized_j_height: request.state.entity.last_finalized_j_height,
            routing_fee_ppm: infrastructure.routing_fee_ppm,
            routing_base_fee: infrastructure.routing_base_fee.clone(),
            accounts,
            pre_input_reservations,
            existing_paybook_obligations,
        },
    )?;
    let materialize_done = total_started.elapsed();
    if super::profile_entity_context() {
        eprintln!(
            "RSCORE_HTLC_CONTEXT_PHASE decrypt={} plan={} views={} materialize={} total={} inputs={} requestedAccounts={} viewsRead={}",
            decrypt_done.as_micros(),
            plan_done.saturating_sub(decrypt_done).as_micros(),
            views_done.saturating_sub(plan_done).as_micros(),
            materialize_done.saturating_sub(views_done).as_micros(),
            materialize_done.as_micros(),
            input_count,
            requested_account_count,
            view_count,
        );
    }
    Ok((
        materialized,
        assertions
            .into_iter()
            .map(|(entity_id, online)| {
                object(vec![
                    ("entityId", text(entity_id)),
                    ("online", CanonicalValue::Bool(online)),
                ])
            })
            .collect(),
        observed_peer_by_prepared,
    ))
}

pub(super) fn canonical_entry(
    value: &PreparedHtlcEntry,
) -> Result<CanonicalValue, FreshEntityContextError> {
    entry(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canonical_value_from_tagged_json;
    use serde_json::json;
    use xln_rscore_batch::{AccountInput, AccountInputBoardAuthority};
    use xln_rscore_engine::{
        AccountDisputeConfig, AccountDomain, AccountFrame, AccountInputEnvelope, DepositoryAddress,
        HtlcHashlock, HtlcLockTx, WatchSeed,
    };

    fn golden_row() -> xln_rscore_batch::AccountInputRow {
        let from_entity_id = [0x11; 32];
        let to_entity_id = [0x22; 32];
        let envelope = OpaqueHtlcCiphertext::parse(
            HTLC_OPAQUE_CIPHERTEXT_VERSION,
            "EyxEK+AQ+9V+cmAzKKp25x/MwVA6riGTJ9FNnJmT9HICUR2hh3m4QkbXs2jc1x2BebzxGNFx/fyl2TH6CABq/GdmvSQCiNm7Yv2wZ2m6s434RXwI687JlOPA7YbyXPh0v/B8QlM1OKEdSpTNKviT",
        )
        .expect("TypeScript golden envelope");
        let frame = IncomingFrame {
            frame: AccountFrame {
                height: 1,
                timestamp: 1,
                j_height: 1,
                txs: vec![AccountTx::HtlcLock(HtlcLockTx {
                    lock_id: format!("0x{}", "55".repeat(32)),
                    hashlock: HtlcHashlock::parse(&format!("0x{}", "55".repeat(32)))
                        .expect("hashlock"),
                    timelock: BigInt::from(987_654_321_u64),
                    reveal_before_height: 1_234,
                    amount: BigInt::from(123_456_789_u64),
                    token_id: TokenId::new(7).expect("token"),
                    delivery_mode: None,
                    envelope: Some(envelope),
                })],
                prev_frame_hash: "genesis".into(),
                account_state_root: [0x66; 32],
            },
            state_hash: [0x77; 32],
            frame_hanko: None,
            dispute: None,
            opening_refusal: None,
        };
        xln_rscore_batch::AccountInputRow {
            operation_index: 0,
            account_id: AccountId::from_bytes(from_entity_id),
            genesis_policy: None,
            certified_board_authority: AccountInputBoardAuthority::Lazy,
            local_certified_board_authority: AccountInputBoardAuthority::Lazy,
            input: AccountInput {
                envelope: AccountInputEnvelope {
                    from_entity_id,
                    to_entity_id,
                    domain: AccountDomain::new(
                        31_337,
                        DepositoryAddress::parse(&format!("0x{}", "33".repeat(20)))
                            .expect("depository"),
                    )
                    .expect("domain"),
                    dispute_config: AccountDisputeConfig::new(10, 10).expect("dispute"),
                    watch_seed: Some(
                        WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
                    ),
                },
                kind: AccountInputKind::AckFrame {
                    ack: None,
                    frame: Box::new(frame),
                },
            },
        }
    }

    #[test]
    fn production_extraction_rejects_authenticated_nonpaying_typescript_golden() {
        let row = golden_row();
        let mut inputs = Vec::new();
        let AccountInputKind::AckFrame { ack: None, frame } = &row.input.kind else {
            panic!("fixture frame")
        };
        collect_frame(&row, frame, &mut inputs);
        assert_eq!(inputs.len(), 1);

        let private_key =
            hex::decode("0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20")
                .expect("private key")
                .try_into()
                .expect("private key width");
        let public_key =
            hex::decode("07a37cbc142093c8b755dc1b10e86cb426374ad16aa853ed0bdfc0b2b86d1c7c")
                .expect("public key")
                .try_into()
                .expect("public key width");
        let decrypted = decrypt_htlc_materialize_inputs(inputs, &public_key, &private_key)
            .expect("decrypt TypeScript golden");
        let entries = materialize_decrypted_htlc_entries(
            decrypted,
            &HtlcMaterializeEnvironment {
                payment: xln_rscore_entity_kernel::PaymentTiming::local(Some(10_000)),
                entity_encryption_public_key: public_key,
                entity_encryption_private_key: private_key,
                entity_timestamp: 1,
                last_finalized_j_height: 1,
                routing_fee_ppm: 1,
                routing_base_fee: BigInt::from(0),
                accounts: BTreeMap::new(),
                pre_input_reservations: BTreeMap::new(),
                existing_paybook_obligations: BTreeMap::new(),
            },
        )
        .expect("materialize TypeScript golden");

        assert_eq!(
            entry(&entries[0]).expect("direct canonical entry"),
            canonical_value_from_tagged_json(&json!({
                "binding": {
                    "fromEntityId": format!("0x{}", "11".repeat(32)),
                    "toEntityId": format!("0x{}", "22".repeat(32)),
                    "domain": {
                        "chainId": 31_337,
                        "depositoryAddress": format!("0x{}", "33".repeat(20)),
                    },
                    "accountFrameHash": format!("0x{}", "77".repeat(32)),
                    "accountHeight": 1,
                    "envelopeHash": "0x1b5fc4d2d3579f354e8fef129658b96b5e275d0dd623428a9357441811e787c1",
                    "hashlock": format!("0x{}", "55".repeat(32)),
                    "tokenId": 7,
                    "amount": { "__xlnType": "BigInt", "value": "123456789" },
                    "timelock": { "__xlnType": "BigInt", "value": "987654321" },
                    "revealBeforeHeight": 1_234,
                },
                // The ciphertext and binding stay byte-identical. Independent
                // `cast keccak` of 0x66*32 is not the signed 0x55*32 hashlock.
                "outcome": { "kind": "reject", "reason": "ciphertext_invalid" },
            }))
            .expect("tagged canonical fixture"),
        );
    }
}
