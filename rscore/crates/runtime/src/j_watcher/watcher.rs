use super::dispute_reference::DisputeReferences;
use std::collections::{BTreeMap, BTreeSet};

use super::abi::{
    ContractEventKind, address_word, bigint, decode_account_settled, decode_dispute_started,
    decode_dynamic_log, decode_static_words, entity_word_value, event_kind, hex, into_event,
    require_current_depository_money_abi, safe_uint, token_bool, token_bytes, token_word, uint512,
};
use super::log_pages::{
    MAX_EVENT_BLOCKS_PER_STEP, max_log_step_blocks, read_in_parallel, read_log_pages,
};
use super::receipt::{block_height, fixed_hex, safe_u64, validate_block, validate_receipts};
use super::token_registrations::TokenRegistrations;
use super::types::{
    FinalizedWatcherCursor, JWatcherConfig, JWatcherError, JWatcherPoll, JsonRpc, RpcBlock, RpcLog,
    RpcReceipt,
};
use serde_json::json;
use xln_rscore_engine::{
    BoardActivatedEvent, CounterDisputeRegisteredEvent, DebtCreatedEvent, DebtEnforcedEvent,
    DebtForgivenEvent, DisputeFinalizationEvidence, DisputeFinalizedEvent, DisputeStartedEvent,
    EntityId, EntityRegisteredEvent, EntityRegistryActionCancelledEvent,
    EntityRegistryActionExecutedEvent, ExternalWalletDeltaEvent, FoundationBootstrappedEvent,
    HankoBatchProcessedEvent, HashLadderRevealRegisteredEvent, JEventMetadata, JurisdictionEvent,
    ProofAllowance, ProofBody, ProofTransformerClause, ReserveUpdatedEvent, SecretRevealedEvent,
};
use xln_rscore_entity_kernel::{
    FinalizedJEventBatch, j_batch::ProofBody as JBatchProofBody, project_finalized_j_event_batch,
};

pub fn poll_finalized_j_events(
    rpc: &(impl JsonRpc + Sync),
    config: &JWatcherConfig,
    cursor: &FinalizedWatcherCursor,
) -> Result<JWatcherPoll, JWatcherError> {
    poll_j_range(rpc, &mut config.clone(), cursor)
}

/// Leaves in `config` how many blocks were really asked for, also when the read fails: a failure has to halve that,
/// and not a window of which the gap is a small part.
pub(crate) fn poll_j_range(
    rpc: &(impl JsonRpc + Sync),
    config: &mut JWatcherConfig,
    cursor: &FinalizedWatcherCursor,
) -> Result<JWatcherPoll, JWatcherError> {
    config.validate()?;
    validate_cursor(cursor)?;
    assert_chain_id(rpc, config.chain_id)?;
    let head = read_head(rpc)?;
    let Some(safe_head) = head.checked_sub(config.confirmation_depth) else {
        return Ok(unchanged(cursor));
    };
    let from = cursor
        .scanned_through
        .checked_add(1)
        .ok_or(JWatcherError::Cursor)?;
    if from > safe_head {
        verify_cursor_anchor(rpc, cursor, is_certified(config, cursor))?;
        return Ok(unchanged(cursor));
    }
    let window = config.max_blocks_per_poll.min(max_log_step_blocks(rpc));
    let to = safe_head.min(from.checked_add(window - 1).ok_or(JWatcherError::Cursor)?);
    config.max_blocks_per_poll = to - from + 1;
    // Resolve the current registry after fixing the range, as the TS watcher
    // does. A token registered within this range must already be in its filter;
    // a failed read returns before any receipt or cursor can be committed.
    config.erc20_tokens = super::read_erc20_token_registry(rpc, &config.depository_address)?;
    config.validate()?;
    read_and_authenticate_range(rpc, config, cursor, from, to, RangePurpose::Poll)
}

/// Audit the certified anchor first, then the restored private suffix. The
/// caller commits a returned rewind through the Runtime before recovering bytes.
pub(crate) fn reconcile_recovery_frontier(
    rpc: &impl JsonRpc,
    certified: &FinalizedWatcherCursor,
    frontier: Option<(u64, [u8; 32])>,
) -> Result<Option<(u64, [u8; 32])>, JWatcherError> {
    verify_cursor_anchor(rpc, certified, true)?;
    let Some((height, expected)) = frontier else {
        return Ok(None);
    };
    if height <= certified.scanned_through {
        return Ok(None);
    }
    let canonical = read_initial_watcher_anchor(rpc, height)?.ok_or(JWatcherError::Cursor)?;
    Ok((canonical != expected).then_some((height, canonical)))
}

/// Rebuild the cache lost between Entity certification and shared-cursor fsync.
/// Authenticate every receipt and link bounded pages to the certified Entity
/// anchor before returning any cache or publishing a cursor. Old events are
/// remembered but never resolved/delivered, including hash-only finalizations.
pub(crate) fn recover_dispute_references(
    rpc: &(impl JsonRpc + Sync),
    config: &JWatcherConfig,
    anchor: &FinalizedWatcherCursor,
    durable_height: u64,
    earliest_start: Option<u64>,
) -> Result<FinalizedWatcherCursor, JWatcherError> {
    // Reconcile the certified target BEFORE any receipt recovery, even when
    // no cache is needed. A scan frontier is never promoted to finality here.
    config.validate()?;
    assert_chain_id(rpc, config.chain_id)?;
    let finalized = anchor.scanned_through <= config.last_finalized_j_height;
    if anchor.scanned_through > 0 {
        let block = read_block(rpc, anchor.scanned_through)?;
        assert_cursor_anchor(anchor, Some(&block), finalized)?;
    }
    let mut result = anchor.clone();
    result.dispute_references = result.dispute_references.through(anchor.scanned_through);
    // A fresh storage anchor with no referenced active starts reads zero receipt
    // blocks. Otherwise only the blocks with events between the durable cursor or
    // the earliest start and the anchor are read, in the steps of a normal poll.
    // The deployment floor is used only by lazy hash-bound reference refill.
    let Some(start) = earliest_start else {
        return Ok(result);
    };
    if durable_height >= anchor.scanned_through {
        return Ok(result);
    }
    let from = (durable_height + 1).max(start);
    if from > anchor.scanned_through {
        return Ok(result);
    }
    let mut recovery_config = config.clone();
    recovery_config.last_finalized_j_height = anchor.scanned_through;
    let mut cursor = FinalizedWatcherCursor {
        scanned_through: from - 1,
        block_hash: read_initial_watcher_anchor(rpc, from - 1)?,
        dispute_references: result.dispute_references,
    };
    let mut window = config.max_blocks_per_poll;
    while cursor.scanned_through < anchor.scanned_through {
        let before = cursor.scanned_through;
        let to = anchor.scanned_through.min(before + window);
        cursor = read_and_authenticate_range(
            rpc,
            &recovery_config,
            &cursor,
            before + 1,
            to,
            RangePurpose::RecoverDisputes,
        )?
        .cursor;
        // The logs behind the end of a cut step are listed again by the next one. Its size bounds how many.
        if cursor.scanned_through < to {
            window = (cursor.scanned_through - before) * 2;
        }
    }
    if cursor.block_hash != anchor.block_hash {
        return Err(if finalized {
            JWatcherError::FinalizedReorg(anchor.scanned_through)
        } else {
            JWatcherError::RangeChanged(anchor.scanned_through)
        });
    }
    Ok(cursor)
}

fn assert_chain_id(rpc: &impl JsonRpc, expected: u64) -> Result<(), JWatcherError> {
    let actual = safe_u64(&rpc.call("eth_chainId", json!([]))?, "chainId")?;
    if actual != expected {
        return Err(JWatcherError::ChainIdMismatch { expected, actual });
    }
    Ok(())
}

fn unchanged(cursor: &FinalizedWatcherCursor) -> JWatcherPoll {
    JWatcherPoll {
        cursor: cursor.clone(),
        batches: Vec::new(),
        registered_tokens: Vec::new(),
    }
}

fn read_head(rpc: &impl JsonRpc) -> Result<u64, JWatcherError> {
    safe_u64(&rpc.call("eth_blockNumber", json!([]))?, "head")
}

/// Capture the startup boundary once. Later polls authenticate its headers;
/// a moving chain head must not extend the startup obligation indefinitely.
pub(crate) fn capture_startup_target(
    rpc: &impl JsonRpc,
    config: &JWatcherConfig,
) -> Result<u64, JWatcherError> {
    config.validate()?;
    assert_chain_id(rpc, config.chain_id)?;
    Ok(read_head(rpc)?.saturating_sub(config.confirmation_depth))
}

fn block_parameter(height: u64) -> String {
    format!("0x{height:x}")
}

pub(crate) fn read_initial_watcher_anchor(
    rpc: &impl JsonRpc,
    height: u64,
) -> Result<Option<[u8; 32]>, JWatcherError> {
    if height == 0 {
        return Ok(None);
    }
    let block = read_block(rpc, height)?;
    Ok(Some(fixed_hex::<32>(&block.hash, "initialParentHash")?))
}

fn read_block(rpc: &impl JsonRpc, height: u64) -> Result<RpcBlock, JWatcherError> {
    let value = rpc.call(
        "eth_getBlockByNumber",
        json!([block_parameter(height), false]),
    )?;
    if value.is_null() {
        return Err(JWatcherError::BlockMissing(height));
    }
    let block: RpcBlock = serde_json::from_value(value)
        .map_err(|error| JWatcherError::RpcResponse(error.to_string()))?;
    validate_block(&block, height)?;
    Ok(block)
}

fn read_receipt(rpc: &impl JsonRpc, tx_hash: &str) -> Result<RpcReceipt, JWatcherError> {
    let value = rpc.call("eth_getTransactionReceipt", json!([tx_hash]))?;
    if value.is_null() {
        return Err(JWatcherError::ReceiptMissing(tx_hash.to_string()));
    }
    serde_json::from_value(value).map_err(|error| JWatcherError::RpcResponse(error.to_string()))
}

type Index = BTreeMap<u64, Vec<RpcLog>>;

/// What the index reports, and the last block that it covered.
fn voted_index(
    rpc: &(impl JsonRpc + Sync),
    config: &JWatcherConfig,
    from: u64,
    to: u64,
    tip: &RpcBlock,
) -> Result<(u64, Index), JWatcherError> {
    let Some((peers, min)) = rpc.log_quorum() else {
        return event_index(rpc, config, from, to);
    };
    let peer_vote = |peer: &super::HttpJsonRpc| {
        assert_chain_id(peer, config.chain_id)?;
        super::receipt::assert_same_block(tip, &read_block(peer, to)?)?;
        event_index(peer, config, from, to)
    };
    let primary = std::iter::once(event_index(rpc, config, from, to));
    select_index(
        primary
            .chain(peers.iter().map(peer_vote))
            .flatten()
            .collect(),
        min,
    )
}

/// The nodes' limits differ, so their votes end at different blocks. Votes are compared at each of these ends: two
/// answers with enough votes at any of them are a split, and the widest agreed answer wins. A node with a narrow limit
/// neither hides its objection nor holds back the nodes that reach further. TS `selectLogQuorum`.
pub(super) fn select_index(
    votes: Vec<(u64, Index)>,
    min: usize,
) -> Result<(u64, Index), JWatcherError> {
    let unavailable = || JWatcherError::Rpc("LOG_QUORUM_UNAVAILABLE".into());
    let ends = votes.iter().map(|(through, _)| *through);
    let mut agreed = None;
    for through in ends.collect::<BTreeSet<_>>() {
        let mut groups = BTreeMap::<_, (usize, usize)>::new();
        for (position, (_, index)) in votes.iter().enumerate().filter(|(_, v)| v.0 >= through) {
            let logs = index.range(..=through).flat_map(|(_, logs)| logs);
            let keys = logs
                .map(super::tron::log_key)
                .collect::<Result<BTreeSet<_>, _>>()?;
            groups.entry(keys).or_insert((position, 0)).1 += 1;
        }
        let mut winners = groups.into_values().filter(|(_, count)| *count >= min);
        match (winners.next(), winners.next()) {
            (Some(_), Some(_)) => return Err(unavailable()),
            (Some((position, _)), None) => agreed = Some((through, position)),
            _ => {}
        }
    }
    let (through, position) = agreed.ok_or_else(unavailable)?;
    let mut votes = votes;
    let (_, mut index) = votes.swap_remove(position);
    index.retain(|height, _| *height <= through);
    Ok((through, index))
}

fn event_index(
    rpc: &(impl JsonRpc + Sync),
    config: &JWatcherConfig,
    from: u64,
    to: u64,
) -> Result<(u64, Index), JWatcherError> {
    let (through, pages) = read_log_pages(
        rpc,
        from,
        to,
        |from, to| event_page(rpc, config, from, to),
        Index::len,
    )?;
    Ok((through, pages.into_iter().flatten().collect()))
}

fn event_page(
    rpc: &impl JsonRpc,
    config: &JWatcherConfig,
    from: u64,
    to: u64,
) -> Result<Index, JWatcherError> {
    let mut queries = vec![json!({
        "fromBlock":block_parameter(from), "toBlock":block_parameter(to),
        "address":[hex(&config.depository_address),hex(&config.entity_registry_address)]
    })];
    if !config.external_wallets.is_empty() && !config.erc20_tokens.is_empty() {
        let owners = wallet_topics(config);
        let tokens = config
            .erc20_tokens
            .keys()
            .map(|v| hex(v))
            .collect::<Vec<_>>();
        for topics in [json!([null, owners]), json!([null, null, owners])] {
            queries.push(
                json!({"fromBlock":block_parameter(from),"toBlock":block_parameter(to),
                "address":tokens, "topics":topics}),
            );
        }
    }
    let mut index = Index::new();
    let mut seen = BTreeSet::new();
    for query in queries {
        let response = rpc.call("eth_getLogs", json!([query]))?;
        let logs: Vec<RpcLog> = serde_json::from_value(response)
            .map_err(|error| JWatcherError::RpcResponse(error.to_string()))?;
        let mut page = BTreeSet::new();
        for log in logs {
            let height = safe_u64(&log.block_number, "blockNumber")?;
            let key = super::tron::log_key(&log)?;
            if !(from..=to).contains(&height) || !page.insert(key.clone()) {
                return Err(JWatcherError::RangeChanged(height));
            }
            if seen.insert(key) {
                index.entry(height).or_default().push(log);
            }
        }
    }
    Ok(index)
}

fn wallet_topics(config: &JWatcherConfig) -> BTreeSet<String> {
    config
        .external_wallets
        .keys()
        .map(|owner| {
            let mut word = [0; 32];
            word[12..].copy_from_slice(owner);
            hex(&word)
        })
        .collect()
}

fn check_indexed_block(
    config: &JWatcherConfig,
    receipts: &[RpcReceipt],
    indexed: &[RpcLog],
) -> Result<(), JWatcherError> {
    let owners = wallet_topics(config);
    let mut expected = Vec::new();
    for log in receipts.iter().flat_map(|receipt| &receipt.logs) {
        let address = fixed_hex::<20>(&log.address, "address")?;
        if address == config.depository_address
            || address == config.entity_registry_address
            || (config.erc20_tokens.contains_key(&address)
                && log
                    .topics
                    .iter()
                    .skip(1)
                    .take(2)
                    .any(|t| owners.contains(&t.to_lowercase())))
        {
            expected.push(super::tron::log_key(log)?);
        }
    }
    let mut actual = indexed
        .iter()
        .map(super::tron::log_key)
        .collect::<Result<Vec<_>, _>>()?;
    actual.sort();
    expected.sort();
    if expected != actual {
        return Err(JWatcherError::Rpc("LOG_INDEX_MISMATCH".into()));
    }
    Ok(())
}

fn range_anchor(from: u64) -> u64 {
    if from > 1 { from - 1 } else { 1 }
}

enum RangePurpose {
    Poll,
    RecoverDisputes,
}

/// The range may end below `to`: the cursor of the result is what it covered.
fn read_and_authenticate_range(
    rpc: &(impl JsonRpc + Sync),
    config: &JWatcherConfig,
    cursor: &FinalizedWatcherCursor,
    from: u64,
    to: u64,
    purpose: RangePurpose,
) -> Result<JWatcherPoll, JWatcherError> {
    let anchor = range_anchor(from);
    let fence = read_block(rpc, to)?;
    let (through, index) = if rpc.reads_every_block() {
        (to, None)
    } else {
        let (reached, mut index) = voted_index(rpc, config, from, to, &fence)?;
        // The quiet blocks before the next event are known to be quiet and belong to this step.
        let next_event = index.keys().nth(MAX_EVENT_BLOCKS_PER_STEP);
        let through = next_event.map_or(reached, |height| height - 1);
        index.retain(|height, _| *height <= through);
        (through, Some(index))
    };
    // The queried tip stays in the fence even when the step ends below it: it binds the lists of logs to one chain.
    let heights = match &index {
        None => (anchor..=to).collect::<BTreeSet<_>>(),
        Some(events) => events
            .keys()
            .copied()
            .chain([anchor, through, to])
            .collect(),
    };
    let heights = heights.into_iter().collect::<Vec<_>>();
    let read_blocks = |heights: &[u64]| {
        read_in_parallel(heights, |height| read_block(rpc, *height), || false)?
            .into_iter()
            .collect::<Result<Vec<_>, _>>()
    };
    let mut before = read_blocks(&heights[..heights.partition_point(|height| *height < to)])?;
    before.push(fence);
    let poll = matches!(purpose, RangePurpose::Poll);
    assert_cursor_anchor(cursor, before.first(), poll && is_certified(config, cursor))?;
    for pair in before.windows(2) {
        if block_height(&pair[0])? + 1 == block_height(&pair[1])? {
            assert_contiguous(pair)?;
        }
    }
    let mut references = cursor.dispute_references.clone();
    let mut registrations = TokenRegistrations::default();
    let batches = authenticate_blocks(
        rpc,
        config,
        &before,
        index.as_ref(),
        from,
        &mut references,
        poll.then_some(&mut registrations),
    )?;
    assert_exact_range(&before, &read_blocks(&heights)?)?;
    let tip = before
        .get(heights.partition_point(|height| *height < through))
        .ok_or(JWatcherError::BlockMissing(through))?;
    Ok(JWatcherPoll {
        cursor: FinalizedWatcherCursor {
            dispute_references: references,
            scanned_through: through,
            block_hash: Some(fixed_hex::<32>(&tip.hash, "tipHash")?),
        },
        batches,
        registered_tokens: registrations.resolve(rpc, config)?,
    })
}

fn authenticate_blocks(
    rpc: &(impl JsonRpc + Sync),
    config: &JWatcherConfig,
    blocks: &[RpcBlock],
    index: Option<&Index>,
    from: u64,
    references: &mut DisputeReferences,
    mut registrations: Option<&mut TokenRegistrations>,
) -> Result<Vec<FinalizedJEventBatch>, JWatcherError> {
    let mut batches = Vec::new();
    for block in blocks {
        let height = block_height(block)?;
        let indexed = index.and_then(|events| events.get(&height));
        if height < from || (index.is_some() && indexed.is_none()) {
            continue;
        }
        let receipts = if rpc.tron_rpc_attested() {
            super::tron::read_receipts(rpc, block)?
        } else {
            let mut receipts = block
                .transactions
                .iter()
                .map(|hash| read_receipt(rpc, hash))
                .collect::<Result<Vec<_>, _>>()?;
            validate_receipts(block, &mut receipts)?;
            receipts
        };
        if let Some(events) = indexed {
            check_indexed_block(config, &receipts, events)?;
        } else if rpc.tron_rpc_attested() {
            super::tron::check_block_logs(rpc, config, height, &receipts)?;
        }
        // Runtime authority is independent of Entity delivery and its
        // last_finalized_j_height fence. Only inspect authenticated receipts.
        if let Some(registrations) = registrations.as_deref_mut() {
            registrations.collect(&config.depository_address, &receipts)?;
        }
        super::dispute_reference::read_history(config, &receipts, references)?;
        let result = build_block_batch_with_references(config, block, &receipts, references);
        let result = if matches!(result, Err(JWatcherError::DisputeReferenceUnavailable(_))) {
            super::dispute_reference::refill(rpc, config, &receipts, references)?;
            build_block_batch_with_references(config, block, &receipts, references)
        } else {
            result
        };
        if let Some(batch) = result? {
            batches.push(batch);
        }
    }
    Ok(batches)
}

#[cfg(test)]
pub(super) fn build_block_batch(
    config: &JWatcherConfig,
    block: &RpcBlock,
    receipts: &[RpcReceipt],
) -> Result<Option<FinalizedJEventBatch>, JWatcherError> {
    let history = receipts
        .iter()
        .flat_map(|receipt| receipt.logs.iter().cloned())
        .collect::<Vec<_>>();
    build_block_batch_with_history(config, block, receipts, &history)
}

#[cfg(test)]
pub(super) fn build_block_batch_with_history(
    config: &JWatcherConfig,
    block: &RpcBlock,
    receipts: &[RpcReceipt],
    history: &[super::types::RpcLog],
) -> Result<Option<FinalizedJEventBatch>, JWatcherError> {
    let mut references = DisputeReferences::default();
    for log in history {
        super::dispute_reference::remember(&mut references, log)?;
    }
    build_block_batch_with_references(config, block, receipts, &references)
}

pub(super) fn build_block_batch_with_references(
    config: &JWatcherConfig,
    block: &RpcBlock,
    receipts: &[RpcReceipt],
    history: &DisputeReferences,
) -> Result<Option<FinalizedJEventBatch>, JWatcherError> {
    let height = block_height(block)?;
    // read_history already retained authenticated bytes. Finality suppresses
    // resolution too: otherwise a rescan can stall forever on an old cache miss.
    if height <= config.last_finalized_j_height {
        return Ok(None);
    }
    let block_hash = fixed_hex::<32>(&block.hash, "blockHash")?;
    let mut events = Vec::new();
    let mut dispute_finalization_evidence = Vec::new();
    let mut seen = BTreeSet::new();
    let mut global_log_index = 0_u64;
    for receipt in receipts {
        let batch_nonces = receipt_batch_nonces(config, receipt)?;
        for log in &receipt.logs {
            collect_log(
                config,
                height,
                block_hash,
                log,
                global_log_index,
                &mut events,
                &mut dispute_finalization_evidence,
                &mut seen,
                &batch_nonces,
                history,
            )?;
            global_log_index = global_log_index
                .checked_add(1)
                .ok_or(JWatcherError::Cursor)?;
        }
    }
    keep_last_reveals(&mut events);
    if events.is_empty() {
        return Ok(None);
    }
    project_finalized_j_event_batch(
        &config.entity_id,
        height,
        block_hash,
        events,
        dispute_finalization_evidence,
    )
    .map(Some)
    .map_err(|error| JWatcherError::Account(error.to_string()))
}

/// A registry slot only rises, so its last reveal in a block says all of them. One slot can rise
/// 65,535 times for little gas, and half of that would fill a frame: a block that fits into no
/// frame stops every Entity of the chain. TS: `keepLastReveals`.
fn keep_last_reveals(events: &mut Vec<JurisdictionEvent>) {
    let mut seen = BTreeSet::new();
    let mut last = |event: &JurisdictionEvent| match event {
        JurisdictionEvent::HashLadderRevealRegistered(reveal) => seen.insert(reveal.ladder_hash),
        _ => true,
    };
    events.reverse();
    events.retain(&mut last);
    events.reverse();
}

/// The audience of every dispute event: its sender and its counterentity, as
/// in TS `isEventRelevantToEntity`. This watcher serves `config.entity_id`, so
/// any other dispute is never emitted.
fn dispute_log_is_local(
    config: &JWatcherConfig,
    log: &super::types::RpcLog,
) -> Result<bool, JWatcherError> {
    if log.topics.len() != 4 {
        return Err(JWatcherError::EventAbi("disputeTopics"));
    }
    let sender = entity_word_value(
        &fixed_hex::<32>(&log.topics[1], "disputeSender")?,
        "disputeSender",
    )?;
    let counterentity = entity_word_value(
        &fixed_hex::<32>(&log.topics[2], "disputeCounterentity")?,
        "disputeCounterentity",
    )?;
    Ok(local_entity(config, &sender) || local_entity(config, &counterentity))
}

fn receipt_batch_nonces(
    config: &JWatcherConfig,
    receipt: &RpcReceipt,
) -> Result<BTreeMap<EntityId, i64>, JWatcherError> {
    let mut nonces = BTreeMap::new();
    for log in &receipt.logs {
        if fixed_hex::<20>(&log.address, "logAddress")? != config.depository_address
            || event_kind(log)? != Some(ContractEventKind::HankoBatchProcessed)
        {
            continue;
        }
        let words = decode_static_words(log, 2, 1)?;
        let nonce = i64::try_from(safe_uint(&words.data[0], "batchNonce")?)
            .map_err(|_| JWatcherError::SafeInteger("batchNonce"))?;
        nonces.insert(entity_word_value(&words.topics[0], "batchEntity")?, nonce);
    }
    Ok(nonces)
}

#[allow(clippy::too_many_arguments)]
fn collect_log(
    config: &JWatcherConfig,
    height: u64,
    block_hash: [u8; 32],
    log: &super::types::RpcLog,
    log_index: u64,
    events: &mut Vec<JurisdictionEvent>,
    dispute_finalization_evidence: &mut Vec<DisputeFinalizationEvidence>,
    seen: &mut BTreeSet<([u8; 32], u64, u64, EntityId)>,
    batch_nonces: &BTreeMap<EntityId, i64>,
    history: &DisputeReferences,
) -> Result<(), JWatcherError> {
    let address = fixed_hex::<20>(&log.address, "logAddress")?;
    require_current_depository_money_abi(log, &address, &config.depository_address)?;
    let Some(kind) = event_kind(log)? else {
        return Ok(());
    };
    let allowed = match kind {
        ContractEventKind::FoundationBootstrapped
        | ContractEventKind::EntityRegistered
        | ContractEventKind::BoardActivated
        | ContractEventKind::EntityRegistryActionExecuted
        | ContractEventKind::EntityRegistryActionCancelled => {
            address == config.entity_registry_address
        }
        ContractEventKind::Erc20Transfer | ContractEventKind::Erc20Approval => {
            config.erc20_tokens.contains_key(&address)
        }
        _ => address == config.depository_address,
    };
    if !allowed {
        return Ok(());
    }
    let tx_hash = fixed_hex::<32>(&log.transaction_hash, "transactionHash")?;
    let metadata = event_metadata(height, block_hash, tx_hash, log_index, None);
    if kind != ContractEventKind::AccountSettled {
        collect_single_event(
            config,
            address,
            kind,
            log,
            metadata,
            events,
            dispute_finalization_evidence,
            batch_nonces,
            history,
        )?;
        return Ok(());
    }
    let relevant = relevant_settlements(config, decode_account_settled(log)?);
    let include_index = relevant.len() > 1;
    for (index, (settled, account_id)) in relevant.into_iter().enumerate() {
        let event_index = include_index
            .then(|| u64::try_from(index).map_err(|_| JWatcherError::Cursor))
            .transpose()?;
        if !seen.insert((
            tx_hash,
            log_index,
            event_index.unwrap_or(0),
            account_id.clone(),
        )) {
            return Err(JWatcherError::DuplicateEvent);
        }
        let event = JurisdictionEvent::AccountSettled(into_event(
            settled,
            height,
            block_hash,
            tx_hash,
            log_index,
            event_index,
        ));
        events.push(event);
    }
    Ok(())
}

fn event_metadata(
    block_number: u64,
    block_hash: [u8; 32],
    transaction_hash: [u8; 32],
    log_index: u64,
    event_index: Option<u64>,
) -> JEventMetadata {
    JEventMetadata {
        block_number: Some(block_number),
        block_hash: Some(block_hash),
        transaction_hash: Some(transaction_hash),
        log_index: Some(log_index),
        event_index,
    }
}

fn i64_word(word: &[u8; 32], field: &'static str) -> Result<i64, JWatcherError> {
    i64::try_from(safe_uint(word, field)?).map_err(|_| JWatcherError::SafeInteger(field))
}

fn local_entity(config: &JWatcherConfig, value: &EntityId) -> bool {
    value == &config.entity_id
}

#[allow(clippy::too_many_arguments)]
fn collect_single_event(
    config: &JWatcherConfig,
    address: [u8; 20],
    kind: ContractEventKind,
    log: &super::types::RpcLog,
    metadata: JEventMetadata,
    events: &mut Vec<JurisdictionEvent>,
    dispute_finalization_evidence: &mut Vec<DisputeFinalizationEvidence>,
    batch_nonces: &BTreeMap<EntityId, i64>,
    history: &DisputeReferences,
) -> Result<(), JWatcherError> {
    let event = match kind {
        ContractEventKind::ReserveUpdated => {
            let words = decode_static_words(log, 2, 1)?;
            let entity = entity_word_value(&words.topics[0], "reserveEntity")?;
            if !local_entity(config, &entity) {
                return Ok(());
            }
            let token_id = i64_word(&words.topics[1], "reserveTokenId")?;
            let own_reserve = bigint(&words.data[0]);
            JurisdictionEvent::ReserveUpdated(ReserveUpdatedEvent {
                metadata,
                entity: entity.as_hex(),
                token_id,
                new_balance: own_reserve,
            })
        }
        ContractEventKind::SecretRevealed => {
            let words = decode_static_words(log, 2, 1)?;
            JurisdictionEvent::SecretRevealed(SecretRevealedEvent {
                metadata,
                hashlock: hex(&words.topics[0]),
                revealer: hex(&words.topics[1]),
                secret: hex(&words.data[0]),
            })
        }
        ContractEventKind::HashLadderRevealRegistered => {
            // Anyone may write a reveal, and the event names nobody: every Entity reads it.
            let words = decode_static_words(log, 1, 7)?;
            let (raised_at, witness) = words.hash_ladder_reveal()?;
            JurisdictionEvent::HashLadderRevealRegistered(HashLadderRevealRegisteredEvent {
                metadata,
                ladder_hash: words.topics[0],
                raised_at,
                fill_ratio: witness.fill_ratio,
                full_secret: witness.full_secret,
                reveals: witness.reveals,
            })
        }
        ContractEventKind::DebtCreated => {
            let words = decode_static_words(log, 3, 4)?;
            let debtor = entity_word_value(&words.topics[0], "debtor")?;
            let creditor = entity_word_value(&words.topics[1], "creditor")?;
            if !local_entity(config, &debtor) && !local_entity(config, &creditor) {
                return Ok(());
            }
            JurisdictionEvent::DebtCreated(DebtCreatedEvent {
                metadata,
                debtor: debtor.as_hex(),
                creditor: creditor.as_hex(),
                token_id: i64_word(&words.topics[2], "debtTokenId")?,
                amount: uint512(&words.data[0], &words.data[1]),
                debt_index: i64_word(&words.data[2], "debtIndex")?,
                debt_seq: super::abi::bigint(&words.data[3]),
            })
        }
        ContractEventKind::DebtEnforced => {
            let words = decode_static_words(log, 3, 4)?;
            let debtor = entity_word_value(&words.topics[0], "debtor")?;
            let creditor = entity_word_value(&words.topics[1], "creditor")?;
            if !local_entity(config, &debtor) && !local_entity(config, &creditor) {
                return Ok(());
            }
            JurisdictionEvent::DebtEnforced(DebtEnforcedEvent {
                metadata,
                debtor: debtor.as_hex(),
                creditor: creditor.as_hex(),
                token_id: i64_word(&words.topics[2], "debtTokenId")?,
                amount_paid: bigint(&words.data[0]),
                remaining_amount: uint512(&words.data[1], &words.data[2]),
                new_debt_index: i64_word(&words.data[3], "newDebtIndex")?,
            })
        }
        ContractEventKind::DebtForgiven => {
            let words = decode_static_words(log, 3, 3)?;
            let debtor = entity_word_value(&words.topics[0], "debtor")?;
            let creditor = entity_word_value(&words.topics[1], "creditor")?;
            if !local_entity(config, &debtor) && !local_entity(config, &creditor) {
                return Ok(());
            }
            JurisdictionEvent::DebtForgiven(DebtForgivenEvent {
                metadata,
                debtor: debtor.as_hex(),
                creditor: creditor.as_hex(),
                token_id: i64_word(&words.topics[2], "debtTokenId")?,
                amount_forgiven: uint512(&words.data[0], &words.data[1]),
                debt_index: i64_word(&words.data[2], "debtIndex")?,
            })
        }
        ContractEventKind::HankoBatchProcessed => {
            let words = decode_static_words(log, 2, 1)?;
            let entity_id = entity_word_value(&words.topics[0], "batchEntity")?;
            if !local_entity(config, &entity_id) {
                return Ok(());
            }
            let nonce = safe_uint(&words.data[0], "batchNonce")?;
            if nonce == 0 {
                return Err(JWatcherError::EventAbi("batchNonce"));
            }
            JurisdictionEvent::HankoBatchProcessed(HankoBatchProcessedEvent {
                metadata,
                entity_id,
                batch_hash: words.topics[1],
                nonce,
            })
        }
        ContractEventKind::FoundationBootstrapped => {
            let words = decode_static_words(log, 2, 2)?;
            JurisdictionEvent::FoundationBootstrapped(FoundationBootstrappedEvent {
                metadata,
                recipient: address_word(&words.topics[0], "foundationRecipient")?,
                board_hash: words.topics[1],
                control_token_id: bigint(&words.data[0]),
                dividend_token_id: bigint(&words.data[1]),
            })
        }
        ContractEventKind::EntityRegistered => {
            let words = decode_static_words(log, 2, 1)?;
            JurisdictionEvent::EntityRegistered(EntityRegisteredEvent {
                metadata,
                entity_id: entity_word_value(&words.topics[0], "registeredEntity")?,
                entity_number: bigint(&words.topics[1]),
                board_hash: words.data[0],
            })
        }
        ContractEventKind::BoardActivated => {
            use ethabi::{ParamType as P, Token};
            let hash = || P::FixedBytes(32);
            let values = decode_dynamic_log(
                log,
                1,
                &[hash(), hash(), P::Uint(256), P::Uint(256), P::Bytes],
            )?;
            let positive = |value: &Token, field| match value {
                Token::Uint(value) if !value.is_zero() => {
                    let mut word = [0; 32];
                    value.to_big_endian(&mut word);
                    Ok(bigint(&word))
                }
                _ => Err(JWatcherError::EventAbi(field)),
            };
            JurisdictionEvent::BoardActivated(BoardActivatedEvent {
                metadata,
                entity_id: entity_word_value(
                    &fixed_hex::<32>(&log.topics[1], "boardEntity")?,
                    "boardEntity",
                )?,
                previous_board_hash: token_word(&values[0])?,
                new_board_hash: token_word(&values[1])?,
                previous_board_valid_until: positive(&values[2], "previousBoardValidUntil")?,
                board_epoch: positive(&values[3], "boardEpoch")?,
                encoded_board: token_bytes(&values[4])?,
            })
        }
        ContractEventKind::EntityRegistryActionExecuted => {
            let words = decode_static_words(log, 3, 1)?;
            let entity_id = entity_word_value(&words.topics[0], "actionEntity")?;
            if !local_entity(config, &entity_id) {
                return Ok(());
            }
            let action_nonce = bigint(&words.topics[1]);
            if action_nonce <= 0.into() {
                return Err(JWatcherError::EventAbi("actionNonce"));
            }
            let kind = u8::try_from(safe_uint(&words.data[0], "actionKind")?)
                .map_err(|_| JWatcherError::EventAbi("actionKind"))?;
            if kind > 1 {
                return Err(JWatcherError::EventAbi("actionKind"));
            }
            JurisdictionEvent::EntityRegistryActionExecuted(EntityRegistryActionExecutedEvent {
                metadata,
                entity_id,
                action_nonce,
                action_hash: words.topics[2],
                action_kind: kind,
            })
        }
        ContractEventKind::EntityRegistryActionCancelled => {
            let words = decode_static_words(log, 3, 2)?;
            let entity_id = entity_word_value(&words.topics[0], "cancelEntity")?;
            if !local_entity(config, &entity_id) {
                return Ok(());
            }
            let action_nonce = bigint(&words.topics[1]);
            if action_nonce <= 0.into() {
                return Err(JWatcherError::EventAbi("actionNonce"));
            }
            let kind = u8::try_from(safe_uint(&words.data[0], "cancelledActionKind")?)
                .map_err(|_| JWatcherError::EventAbi("cancelledActionKind"))?;
            if kind > 1 {
                return Err(JWatcherError::EventAbi("cancelledActionKind"));
            }
            JurisdictionEvent::EntityRegistryActionCancelled(EntityRegistryActionCancelledEvent {
                metadata,
                entity_id,
                action_nonce,
                cancelled_action_hash: words.topics[2],
                cancelled_action_kind: kind,
                cancel_hash: words.data[1],
            })
        }
        ContractEventKind::Erc20Transfer | ContractEventKind::Erc20Approval => {
            collect_wallet_events(config, address, kind, log, metadata, events)?;
            return Ok(());
        }
        ContractEventKind::DisputeStarted
        | ContractEventKind::DisputeFinalized
        | ContractEventKind::CounterDisputeRegistered => {
            if !dispute_log_is_local(config, log)? {
                return Ok(());
            }
            let decoded = decode_dispute_event(kind, log, metadata, batch_nonces, history)?;
            if let Some(evidence) = decoded.evidence {
                dispute_finalization_evidence.push(evidence);
            }
            decoded.event
        }
        ContractEventKind::AccountSettled => return Err(JWatcherError::EventAbi("dispatch")),
    };
    events.push(event);
    Ok(())
}

fn collect_wallet_events(
    config: &JWatcherConfig,
    token_address: [u8; 20],
    kind: ContractEventKind,
    log: &super::types::RpcLog,
    metadata: JEventMetadata,
    events: &mut Vec<JurisdictionEvent>,
) -> Result<(), JWatcherError> {
    let token_id = config
        .erc20_tokens
        .get(&token_address)
        .copied()
        .ok_or(JWatcherError::WalletCursor)?;
    // The topic alone does not make an ERC-20 log: ERC-721 indexes the third
    // field and some listed tokens index none. A token contract must never be
    // able to stop the watcher of every Entity.
    let Ok(words) = decode_static_words(log, 2, 1) else {
        return Ok(());
    };
    let (Ok(first), Ok(second)) = (
        address_word(&words.topics[0], "erc20Owner"),
        address_word(&words.topics[1], "erc20Peer"),
    ) else {
        return Ok(());
    };
    let amount = bigint(&words.data[0]);
    let height = metadata.block_number.unwrap_or_default();
    let is_later = |snapshot: Option<&u64>| snapshot.is_some_and(|snapshot| height > *snapshot);
    let token_id =
        i64::try_from(token_id).map_err(|_| JWatcherError::SafeInteger("walletTokenId"))?;
    let delta = |owner| ExternalWalletDeltaEvent {
        metadata: metadata.clone(),
        entity_id: config.entity_id.as_hex(),
        owner,
        token_address,
        token_id: Some(token_id),
        balance_delta: None,
        spender: None,
        allowance: None,
    };
    let wallet = |owner: &[u8; 20]| config.external_wallets.get(owner);
    match kind {
        ContractEventKind::Erc20Transfer if first != second => {
            for (owner, change) in [(first, -amount.clone()), (second, amount)] {
                if is_later(wallet(&owner).and_then(|wallet| wallet.balances.get(&token_address))) {
                    events.push(JurisdictionEvent::ExternalWalletDelta(
                        ExternalWalletDeltaEvent {
                            balance_delta: Some(change),
                            ..delta(owner)
                        },
                    ));
                }
            }
        }
        ContractEventKind::Erc20Approval => {
            let approval = (token_address, second);
            if is_later(wallet(&first).and_then(|wallet| wallet.allowances.get(&approval))) {
                events.push(JurisdictionEvent::ExternalWalletDelta(
                    ExternalWalletDeltaEvent {
                        spender: Some(second),
                        allowance: Some(amount),
                        ..delta(first)
                    },
                ));
            }
        }
        _ => {}
    }
    Ok(())
}

fn u256_bigint(value: &ethabi::ethereum_types::U256) -> num_bigint::BigInt {
    let mut bytes = [0_u8; 32];
    value.to_big_endian(&mut bytes);
    num_bigint::BigInt::from_bytes_be(num_bigint::Sign::Plus, &bytes)
}

fn proof_body(value: &JBatchProofBody) -> ProofBody {
    ProofBody {
        watch_seed: hex(&value.watch_seed),
        left_response_seconds: u64::from(value.left_response_seconds),
        right_response_seconds: u64::from(value.right_response_seconds),
        offdeltas: value.offdeltas.clone(),
        token_ids: value.token_ids.iter().map(u256_bigint).collect(),
        transformers: value
            .transformers
            .iter()
            .map(|clause| ProofTransformerClause {
                transformer_address: hex(&clause.transformer_address),
                encoded_batch: hex(&clause.encoded_batch),
                allowances: clause
                    .allowances
                    .iter()
                    .map(|allowance| ProofAllowance {
                        delta_index: u256_bigint(&allowance.delta_index),
                        right_allowance: u256_bigint(&allowance.right_allowance),
                        left_allowance: u256_bigint(&allowance.left_allowance),
                    })
                    .collect(),
            })
            .collect(),
    }
}

fn finalization_evidence_hash(
    value: &xln_rscore_entity_kernel::j_batch::FinalDisputeProof,
) -> [u8; 32] {
    use sha3::{Digest, Keccak256};
    let mut final_nonce = [0_u8; 32];
    value.final_nonce.to_big_endian(&mut final_nonce);
    let mut proposer = [0_u8; 32];
    proposer[31] = u8::from(value.proposer_is_left);
    let mut started = [0_u8; 32];
    started[31] = u8::from(value.started_by_left);
    let mut bytes = Vec::with_capacity(7 * 32);
    bytes.extend_from_slice(&value.initial_proofbody_hash);
    bytes.extend_from_slice(&final_nonce);
    bytes.extend_from_slice(&proposer);
    bytes.extend_from_slice(&started);
    bytes.extend_from_slice(&Keccak256::digest(&value.starter_arguments));
    bytes.extend_from_slice(&Keccak256::digest(&value.other_arguments));
    bytes.extend_from_slice(&Keccak256::digest(&value.sig));
    Keccak256::digest(bytes).into()
}

struct DecodedDisputeEvent {
    event: JurisdictionEvent,
    evidence: Option<DisputeFinalizationEvidence>,
}

// Current logs bind bodies and starter arguments from earlier logs by hash; no transaction lookup.
fn decode_dispute_event(
    kind: ContractEventKind,
    log: &super::types::RpcLog,
    metadata: JEventMetadata,
    batch_nonces: &BTreeMap<EntityId, i64>,
    history: &DisputeReferences,
) -> Result<DecodedDisputeEvent, JWatcherError> {
    match kind {
        ContractEventKind::DisputeStarted => {
            decode_dispute_started_event(log, metadata, batch_nonces)
        }
        ContractEventKind::CounterDisputeRegistered => {
            decode_counter_dispute_event(log, metadata, batch_nonces, history)
        }
        ContractEventKind::DisputeFinalized => {
            decode_dispute_finalized_event(log, metadata, batch_nonces, history)
        }
        _ => Err(JWatcherError::EventAbi("disputeDispatch")),
    }
}

fn decode_dispute_started_event(
    log: &super::types::RpcLog,
    metadata: JEventMetadata,
    batch_nonces: &BTreeMap<EntityId, i64>,
) -> Result<DecodedDisputeEvent, JWatcherError> {
    let decoded = decode_dispute_started(log)?;
    if decoded.dispute_start_timestamp == 0
        || decoded.dispute_timeout
            != decoded
                .dispute_start_timestamp
                .checked_add(decoded.left_response_seconds)
                .and_then(|value| value.checked_add(decoded.right_response_seconds))
                .ok_or(JWatcherError::EventAbi("disputeClock"))?
    {
        return Err(JWatcherError::DisputeEvidence("start-binding"));
    }
    let body = decode_log_proof_body(&decoded.proofbody, &decoded.proofbody_hash)?;
    if body.watch_seed != decoded.watch_seed
        || u64::from(body.left_response_seconds) != decoded.left_response_seconds
        || u64::from(body.right_response_seconds) != decoded.right_response_seconds
    {
        return Err(JWatcherError::DisputeEvidence("start-binding"));
    }
    Ok(DecodedDisputeEvent {
        event: JurisdictionEvent::DisputeStarted(DisputeStartedEvent {
            metadata,
            sender: decoded.sender.as_hex(),
            counterentity: decoded.counterentity.as_hex(),
            nonce: num_bigint::BigInt::from_biguint(num_bigint::Sign::Plus, decoded.nonce),
            proposer_is_left: decoded.proposer_is_left,
            proofbody_hash: hex(&decoded.proofbody_hash),
            watch_seed: decoded.watch_seed,
            starter_initial_arguments: decoded.starter_initial_arguments,
            starter_counter_arguments: decoded.starter_counter_arguments,
            starter_counter_proof_commitment: decoded.starter_counter_proof_commitment,
            initial_proofbody: proof_body(&body),
            dispute_timeout: decoded.dispute_timeout,
            dispute_start_timestamp: decoded.dispute_start_timestamp,
            left_response_seconds: decoded.left_response_seconds,
            right_response_seconds: decoded.right_response_seconds,
            batch_nonce: batch_nonces.get(&decoded.sender).copied(),
        }),
        evidence: None,
    })
}

fn decode_counter_dispute_event(
    log: &super::types::RpcLog,
    metadata: JEventMetadata,
    _batch_nonces: &BTreeMap<EntityId, i64>,
    history: &DisputeReferences,
) -> Result<DecodedDisputeEvent, JWatcherError> {
    let values = decode_dynamic_log(
        log,
        3,
        &[
            ethabi::ParamType::Bool,
            ethabi::ParamType::FixedBytes(32),
            ethabi::ParamType::Bytes,
        ],
    )?;
    let sender = entity_word_value(
        &fixed_hex::<32>(&log.topics[1], "counterSender")?,
        "counterSender",
    )?;
    let counterentity = entity_word_value(
        &fixed_hex::<32>(&log.topics[2], "counterEntity")?,
        "counterEntity",
    )?;
    let nonce = safe_uint(
        &fixed_hex::<32>(&log.topics[3], "counterNonce")?,
        "counterNonce",
    )?;
    let proposer_is_left = token_bool(&values[0])?;
    let proofbody_hash = token_word(&values[1])?;
    let encoded = super::dispute_reference::body_bytes(
        log,
        &token_bytes(&values[2])?,
        &proofbody_hash,
        history,
    )?;
    let body = decode_log_proof_body(&encoded, &proofbody_hash)?;
    Ok(DecodedDisputeEvent {
        event: JurisdictionEvent::CounterDisputeRegistered(CounterDisputeRegisteredEvent {
            metadata,
            sender: sender.as_hex(),
            counterentity: counterentity.as_hex(),
            nonce: i64::try_from(nonce).map_err(|_| JWatcherError::SafeInteger("counterNonce"))?,
            proposer_is_left,
            proofbody_hash,
            counter_proofbody: proof_body(&body),
        }),
        evidence: None,
    })
}

fn decode_dispute_finalized_event(
    log: &super::types::RpcLog,
    metadata: JEventMetadata,
    batch_nonces: &BTreeMap<EntityId, i64>,
    history: &DisputeReferences,
) -> Result<DecodedDisputeEvent, JWatcherError> {
    use ethabi::{ParamType as P, Token};
    let values = decode_dynamic_log(
        log,
        3,
        &[
            P::FixedBytes(32),
            P::FixedBytes(32),
            P::Bytes,
            P::Tuple(vec![
                P::FixedBytes(32),
                P::Uint(256),
                P::Bool,
                P::Bool,
                P::FixedBytes(32),
                P::Bytes,
                P::Bytes,
            ]),
        ],
    )?;
    let sender = entity_word_value(
        &fixed_hex::<32>(&log.topics[1], "finalSender")?,
        "finalSender",
    )?;
    let counterentity = entity_word_value(
        &fixed_hex::<32>(&log.topics[2], "finalCounterentity")?,
        "finalCounterentity",
    )?;
    let initial_nonce = bigint(&fixed_hex::<32>(&log.topics[3], "initialNonce")?);
    let final_proofbody_hash = token_word(&values[0])?;
    let evidence_hash = token_word(&values[1])?;
    let encoded = super::dispute_reference::body_bytes(
        log,
        &token_bytes(&values[2])?,
        &final_proofbody_hash,
        history,
    )?;
    let body = decode_log_proof_body(&encoded, &final_proofbody_hash)?;
    let Token::Tuple(fields) = &values[3] else {
        return Err(JWatcherError::EventAbi("finalizationData"));
    };
    let Token::Uint(final_nonce) = fields[1] else {
        return Err(JWatcherError::EventAbi("finalNonce"));
    };
    let candidate = xln_rscore_entity_kernel::j_batch::FinalDisputeProof {
        counterentity: *counterentity.as_bytes(),
        initial_nonce: ethabi::ethereum_types::U256::from_big_endian(&fixed_hex::<32>(
            &log.topics[3],
            "initialNonce",
        )?),
        final_nonce,
        proposer_is_left: token_bool(&fields[2])?,
        initial_proofbody_hash: token_word(&fields[0])?,
        final_proofbody: body,
        starter_arguments: super::dispute_reference::starter_arguments(
            log,
            &token_word(&fields[0])?,
            &token_word(&fields[4])?,
            history,
        )?,
        other_arguments: token_bytes(&fields[5])?,
        sig: token_bytes(&fields[6])?,
        started_by_left: token_bool(&fields[3])?,
        cooperative: false,
        submit_not_before_timestamp: None,
    };
    if finalization_evidence_hash(&candidate) != evidence_hash {
        return Err(JWatcherError::DisputeEvidence("finalized"));
    }
    let starter_arguments = hex(&candidate.starter_arguments);
    let other_arguments = hex(&candidate.other_arguments);
    let (left_arguments, right_arguments) = if candidate.started_by_left {
        (starter_arguments, other_arguments)
    } else {
        (other_arguments, starter_arguments)
    };
    Ok(DecodedDisputeEvent {
        event: JurisdictionEvent::DisputeFinalized(DisputeFinalizedEvent {
            metadata,
            sender: sender.as_hex(),
            counterentity: counterentity.as_hex(),
            initial_nonce: initial_nonce.clone(),
            initial_proofbody_hash: hex(&candidate.initial_proofbody_hash),
            final_proofbody_hash: hex(&final_proofbody_hash),
            finalization_evidence_hash: hex(&evidence_hash),
            final_proofbody: proof_body(&candidate.final_proofbody),
            batch_nonce: batch_nonces.get(&sender).copied(),
        }),
        evidence: Some(DisputeFinalizationEvidence {
            sender: sender.as_hex(),
            counterentity: counterentity.as_hex(),
            initial_nonce: initial_nonce.to_string(),
            final_nonce: u256_bigint(&candidate.final_nonce).to_string(),
            initial_proofbody_hash: hex(&candidate.initial_proofbody_hash),
            final_proofbody_hash: hex(&final_proofbody_hash),
            proposer_is_left: candidate.proposer_is_left,
            left_arguments,
            right_arguments,
            started_by_left: candidate.started_by_left,
            sig: hex(&candidate.sig),
        }),
    })
}

fn relevant_settlements(
    config: &JWatcherConfig,
    values: Vec<super::abi::DecodedSettlement>,
) -> Vec<(super::abi::DecodedSettlement, EntityId)> {
    values
        .into_iter()
        .filter_map(|value| {
            if value.left == config.entity_id {
                Some((value.clone(), value.right.clone()))
            } else if value.right == config.entity_id {
                Some((value.clone(), value.left.clone()))
            } else {
                None
            }
        })
        .collect()
}

fn assert_contiguous(blocks: &[RpcBlock]) -> Result<(), JWatcherError> {
    for pair in blocks.windows(2) {
        let parent = &pair[0];
        let child = &pair[1];
        let child_height = block_height(child)?;
        if child_height != block_height(parent)? + 1
            || fixed_hex::<32>(&child.parent_hash, "parentHash")?
                != fixed_hex::<32>(&parent.hash, "blockHash")?
        {
            return Err(JWatcherError::ParentMismatch(child_height));
        }
    }
    Ok(())
}

fn assert_exact_range(before: &[RpcBlock], after: &[RpcBlock]) -> Result<(), JWatcherError> {
    if before.len() != after.len() {
        return Err(JWatcherError::RangeChanged(0));
    }
    for (left, right) in before.iter().zip(after) {
        super::receipt::assert_same_block(left, right)?;
    }
    Ok(())
}

fn validate_cursor(cursor: &FinalizedWatcherCursor) -> Result<(), JWatcherError> {
    cursor.dispute_references.validate(cursor.scanned_through)?;
    match (cursor.scanned_through, cursor.block_hash) {
        (0, None) | (1.., Some(_)) => Ok(()),
        _ => Err(JWatcherError::Cursor),
    }
}

fn verify_cursor_anchor(
    rpc: &impl JsonRpc,
    cursor: &FinalizedWatcherCursor,
    finalized: bool,
) -> Result<(), JWatcherError> {
    if cursor.scanned_through == 0 {
        return Ok(());
    }
    let block = read_block(rpc, cursor.scanned_through)?;
    assert_cursor_anchor(cursor, Some(&block), finalized)
}

/// A scan runs ahead of what its Entity certified. Only a certified block may never change.
fn is_certified(config: &JWatcherConfig, cursor: &FinalizedWatcherCursor) -> bool {
    cursor.scanned_through <= config.last_finalized_j_height
}

fn assert_cursor_anchor(
    cursor: &FinalizedWatcherCursor,
    block: Option<&RpcBlock>,
    finalized: bool,
) -> Result<(), JWatcherError> {
    if cursor.scanned_through == 0 {
        return Ok(());
    }
    let block = block.ok_or(JWatcherError::BlockMissing(cursor.scanned_through))?;
    if block_height(block)? != cursor.scanned_through
        || Some(fixed_hex::<32>(&block.hash, "blockHash")?) != cursor.block_hash
    {
        return Err(if finalized {
            JWatcherError::FinalizedReorg(cursor.scanned_through)
        } else {
            JWatcherError::RangeChanged(cursor.scanned_through)
        });
    }
    Ok(())
}

pub(super) fn decode_log_proof_body(
    bytes: &[u8],
    hash: &[u8; 32],
) -> Result<JBatchProofBody, JWatcherError> {
    use sha3::{Digest, Keccak256};
    if <[u8; 32]>::from(Keccak256::digest(bytes)) != *hash {
        return Err(JWatcherError::DisputeEvidence("proofbody-hash"));
    }
    xln_rscore_entity_kernel::decode_proof_body(bytes)
        .map_err(|_| JWatcherError::DisputeEvidence("proofbody-abi"))
}
