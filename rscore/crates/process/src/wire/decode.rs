//! Command and Account transition decoder for the process ABI.

use xln_rscore_abi::{AbiValue, Envelope, OpTag};
use xln_rscore_batch::{AccountId, AccountSeed};
use xln_rscore_engine::{
    AccountDisputeConfig, AccountDomain, AccountFrame, AccountIdentity, AccountReplica,
    AccountState, AccountStateSeed, BilateralRebalanceFeePolicy, CarriedSections,
    DepositoryAddress, PendingJClaim, RebalanceFeePolicySnapshot, SwapMarketPolicy, SwapOffer,
    SwapToken, TokenId, WatchSeed,
};
use xln_rscore_runtime::restore::account_abi;

use crate::wire_value::{
    boolean, bounded_u32, entity, exact, fixed_bytes, hex_fixed, integer, js_number,
    optional_bytes, strict_boolean, text, token, tuple, unsigned,
};
use crate::{PROCESS_ABI_VERSION, PROCESS_PROFILE, ProcessError};

/// The key the authoritative session signs with and the id the runtime knows
/// that key by. The runtime
/// derives its keys from labels of its own choosing, which this process cannot
/// reconstruct from an address, so it is handed one key rather than the seed
/// that makes all of them.
pub struct AuthorityConfig {
    pub private_key: [u8; 32],
    pub signer_id: String,
}

pub enum Command {
    Hello {
        worker_count: usize,
        swap_market: SwapMarketPolicy,
        /// Present when this session owns the accounts rather than mirroring
        /// them.
        authority: Option<AuthorityConfig>,
    },
    BootstrapAccounts {
        revision: u64,
        accounts: Vec<AccountSeed>,
        /// Explicit, caller-declared import of existing TypeScript Account
        /// state. Production never sets it: durable history enters through
        /// RestoreExact, whose token binds every leaf, signer and revision.
        /// A read-only benchmark replay of a recording that predates the
        /// authority has no such checkpoint, and says so here rather than
        /// having the engine guess.
        import_existing: bool,
    },
    RestoreExact {
        expected: xln_rscore_batch::CheckpointToken,
        accounts: Vec<xln_rscore_batch::AccountRestore>,
    },
    Checkpoint {
        expected_accounts_root: [u8; 32],
    },
    Shutdown,
    /// Every retired authority candidate/checkpoint command collapses to one
    /// loud rejection. Keeping decoded payloads here would retain a second,
    /// unused authority protocol beside the resident EntityRound path.
    AuthorityTwoCallOnly,
    BootstrapEntity {
        snapshot: Box<xln_rscore_entity_kernel::EntityStateSnapshot>,
    },
    EntityRound {
        request: Box<xln_rscore_entity_kernel::ResidentEntityRequest>,
        context: Box<xln_rscore_entity_kernel::DeterministicContext>,
    },
}

pub fn decode_command(envelope: &Envelope) -> Result<Command, ProcessError> {
    let body = exact(envelope.body.fields(), 1, "body")?;
    let payload = tuple(&body[0])?;
    match envelope.op_tag {
        OpTag::Hello => decode_hello(payload),
        OpTag::BootstrapAccounts => decode_bootstrap(payload),
        OpTag::Shutdown => decode_shutdown(payload),
        OpTag::ExecuteWave
        | OpTag::CommitRuntime
        | OpTag::AbortRuntime
        | OpTag::UpdateAccountShells
        | OpTag::RemoveAccounts
        | OpTag::ReadCapacityBatch
        | OpTag::ReadAccountSummaryPage
        | OpTag::ReadAccountEnvelope
        | OpTag::UpsertAccounts
        | OpTag::PrepareAccountWave
        | OpTag::BeginEntity
        | OpTag::ApplyAccountWave
        | OpTag::ProposeAccountWave
        | OpTag::FinalizeEntity
        | OpTag::DiscardEntity
        | OpTag::SealAccountWave
        | OpTag::GetCheckpointChanges
        | OpTag::CommitCheckpoint => Ok(Command::AuthorityTwoCallOnly),
        OpTag::Checkpoint => decode_checkpoint(payload),
        OpTag::BootstrapEntity => decode_bootstrap_entity(payload),
        OpTag::EntityRound => decode_entity_round(payload),
        OpTag::RestoreExact => decode_restore_exact(payload),
        other => Err(ProcessError::UnsupportedOp(other as u8)),
    }
}

fn decode_checkpoint(fields: &[AbiValue]) -> Result<Command, ProcessError> {
    let fields = exact(fields, 1, "checkpoint")?;
    Ok(Command::Checkpoint {
        expected_accounts_root: fixed_bytes(&fields[0], "checkpointAccountsRoot")?,
    })
}

fn decode_bootstrap_entity(fields: &[AbiValue]) -> Result<Command, ProcessError> {
    let fields = exact(fields, 1, "bootstrapEntity")?;
    Ok(Command::BootstrapEntity {
        snapshot: Box::new(crate::entity_wire::decode_entity_snapshot(&fields[0])?),
    })
}

fn decode_entity_round(fields: &[AbiValue]) -> Result<Command, ProcessError> {
    let fields = exact(fields, 7, "entityRound")?;
    let inbound = decode_account_ingress_request(tuple(&fields[0])?)?;
    let operations = (!inbound.rows.is_empty())
        .then_some(
            xln_rscore_entity_kernel::ResidentEntityOperation::AccountRange {
                start: 0,
                len: inbound.rows.len(),
            },
        )
        .into_iter()
        .collect();
    Ok(Command::EntityRound {
        request: Box::new(xln_rscore_entity_kernel::ResidentEntityRequest {
            inbound,
            local_certified_board_authority: xln_rscore_batch::AccountInputBoardAuthority::Lazy,
            entity_height: js_number(&fields[1], "entityHeight")?,
            outbound_timestamp: js_number(&fields[2], "outboundTimestamp")?,
            outbound_j_height: js_number(&fields[3], "outboundJHeight")?,
            checkpoint_due: strict_boolean(&fields[4], "checkpointDue")?,
            post_accounts: strict_boolean(&fields[5], "postAccounts")?,
            runtime_seed: None,
            scheduled_wake: None,
            propose_accounts_now: Vec::new(),
            expected_proposer_signer_id: String::new(),
            finalized_j_events: None,
            entity_authority: None,
            local_account_genesis_policy: None,
            cross_j_opening_sibling_views: Vec::new(),
            operations,
        }),
        context: Box::new(crate::entity_wire::decode_context(&fields[6])?),
    })
}

fn decode_hello(fields: &[AbiValue]) -> Result<Command, ProcessError> {
    let fields = exact(fields, 4, "hello")?;
    let version = unsigned(&fields[0], "processVersion")?;
    if version != PROCESS_ABI_VERSION {
        return Err(ProcessError::Version {
            actual: version,
            expected: PROCESS_ABI_VERSION,
        });
    }
    Ok(Command::Hello {
        worker_count: usize::try_from(unsigned(&fields[1], "workerCount")?)
            .map_err(|_| ProcessError::Expected("workerCount"))?,
        swap_market: decode_swap_market(&fields[2])?,
        authority: decode_authority_config(&fields[3])?,
    })
}

/// `(privateKey, signerId)` for the Account authority. `null` still decodes so
/// Hello can reject the retired non-authority role with one precise error.
fn decode_authority_config(value: &AbiValue) -> Result<Option<AuthorityConfig>, ProcessError> {
    if matches!(value, AbiValue::Nil) {
        return Ok(None);
    }
    let fields = exact(tuple(value)?, 2, "authorityConfig")?;
    let private_key = fixed_bytes(&fields[0], "authorityPrivateKey")?;
    let signer_id = text(&fields[1])?.to_string();
    if private_key == [0_u8; 32] || signer_id.is_empty() {
        return Err(ProcessError::Expected("authorityConfig"));
    }
    Ok(Some(AuthorityConfig {
        private_key,
        signer_id,
    }))
}

/// Registry-derived market tables, installed once per session. The engine
/// cannot derive pair orientation or the price step from account state, and
/// duplicating the TypeScript registry here would be a second source of truth.
fn decode_swap_market(value: &AbiValue) -> Result<SwapMarketPolicy, ProcessError> {
    let fields = exact(tuple(value)?, 2, "swapMarketPolicy")?;
    let tokens = tuple(&fields[0])?
        .iter()
        .map(|row| {
            let row = exact(tuple(row)?, 3, "swapMarketToken")?;
            Ok(SwapToken {
                token_id: bounded_u32(&row[0], "tokenId")?,
                decimals: bounded_u32(&row[1], "decimals")?,
                liquid: integer(&row[2])? != 0,
            })
        })
        .collect::<Result<Vec<_>, ProcessError>>()?;
    let steps = tuple(&fields[1])?
        .iter()
        .map(|row| {
            let row = exact(tuple(row)?, 3, "swapMarketStep")?;
            Ok((
                (
                    bounded_u32(&row[0], "baseTokenId")?,
                    bounded_u32(&row[1], "quoteTokenId")?,
                ),
                bounded_u32(&row[2], "priceStepTicks")?,
            ))
        })
        .collect::<Result<Vec<_>, ProcessError>>()?;
    Ok(SwapMarketPolicy::new(tokens, steps))
}

fn decode_bootstrap(fields: &[AbiValue]) -> Result<Command, ProcessError> {
    let fields = exact(fields, 4, "bootstrapAccounts")?;
    let profile = text(&fields[0])?;
    if profile != PROCESS_PROFILE {
        return Err(ProcessError::Profile(profile.into()));
    }
    Ok(Command::BootstrapAccounts {
        revision: unsigned(&fields[1], "revision")?,
        accounts: tuple(&fields[2])?
            .iter()
            .map(decode_seed_account)
            .collect::<Result<_, _>>()?,
        import_existing: boolean(&fields[3], "importExisting")?,
    })
}

fn decode_restore_exact(fields: &[AbiValue]) -> Result<Command, ProcessError> {
    let (expected, accounts) = crate::checkpoint_wire::restore_request(fields)?;
    Ok(Command::RestoreExact { expected, accounts })
}

const MAX_WAVE_OP_ROWS: usize = 1_000_000;

pub(crate) fn decode_input_row(
    value: &AbiValue,
) -> Result<xln_rscore_batch::AccountInputRow, ProcessError> {
    let fields = exact(tuple(value)?, 5, "accountInput")?;
    let input = decode_account_input(&fields[2])?;
    let peer_entity_id = input.envelope.from_entity_id;
    let local_entity_id = input.envelope.to_entity_id;
    let authorities = exact(tuple(&fields[4])?, 2, "accountBoardAuthorities")?;
    Ok(xln_rscore_batch::AccountInputRow {
        operation_index: js_number(&fields[0], "operationIndex")?,
        account_id: AccountId::from_bytes(fixed_bytes(&fields[1], "accountId")?),
        genesis_policy: decode_entity_account_genesis_policy(&fields[3])?,
        certified_board_authority: decode_board_authority(
            &authorities[0],
            peer_entity_id,
            "peerBoardAuthority",
        )?,
        local_certified_board_authority: decode_board_authority(
            &authorities[1],
            local_entity_id,
            "localBoardAuthority",
        )?,
        input,
    })
}

fn decode_board_authority(
    value: &AbiValue,
    entity_id: [u8; 32],
    label: &'static str,
) -> Result<xln_rscore_batch::AccountInputBoardAuthority, ProcessError> {
    if matches!(value, AbiValue::Nil) {
        return Ok(xln_rscore_batch::AccountInputBoardAuthority::Lazy);
    }
    let fields = exact(tuple(value)?, 6, label)?;
    Ok(xln_rscore_batch::AccountInputBoardAuthority::Certified(
        xln_rscore_engine::CertifiedBoardAuthority {
            entity_id,
            registered_board_hash: fixed_bytes(&fields[0], "registeredBoardHash")?,
            previous_board_hash: fixed_bytes(&fields[1], "previousBoardHash")?,
            previous_board_valid_until: js_number(&fields[2], "previousBoardValidUntil")?,
            previous_board_hash_2: fixed_bytes(&fields[3], "previousBoardHash2")?,
            previous_board_valid_until_2: js_number(&fields[4], "previousBoardValidUntil2")?,
            board_epoch: js_number(&fields[5], "boardEpoch")?,
        },
    ))
}

fn decode_entity_account_genesis_policy(
    value: &AbiValue,
) -> Result<Option<xln_rscore_batch::EntityAccountGenesisPolicy>, ProcessError> {
    if matches!(value, AbiValue::Nil) {
        return Ok(None);
    }
    let fields = exact(tuple(value)?, 6, "accountGenesisPolicy")?;
    let domain = exact(tuple(&fields[0])?, 2, "accountGenesisDomain")?;
    let shadow_policy_rows = tuple(&fields[2])?
        .iter()
        .map(|value| {
            let row = exact(tuple(value)?, 2, "accountGenesisPolicyRow")?;
            Ok((
                u32::try_from(js_number(&row[0], "accountGenesisPolicyToken")?)
                    .map_err(|_| ProcessError::Expected("accountGenesisPolicyToken"))?,
                crate::canonical::canonical_value(&row[1])?,
            ))
        })
        .collect::<Result<Vec<_>, ProcessError>>()?;
    Ok(Some(xln_rscore_batch::EntityAccountGenesisPolicy {
        expected_domain: AccountDomain::new(
            js_number(&domain[0], "accountGenesisChainId")?,
            DepositoryAddress::parse(&hex_fixed(&domain[1], "accountGenesisDepository", 20)?)?,
        )?,
        shadow_policy_root: fixed_bytes(&fields[1], "accountGenesisPolicyRoot")?,
        shadow_policy_rows,
        clause_evaluator: fixed_bytes(&fields[3], "accountGenesisClauseEvaluator")?,
        public_pinned: strict_boolean(&fields[4], "accountGenesisPublicPinned")?,
        min_own_response_seconds: u32::try_from(js_number(
            &fields[5],
            "accountGenesisDisputeFloor",
        )?)
        .ok()
        .filter(|seconds| *seconds > 0)
        .ok_or(ProcessError::Expected("accountGenesisDisputeFloor"))?,
    }))
}

fn decode_account_input(value: &AbiValue) -> Result<xln_rscore_batch::AccountInput, ProcessError> {
    let fields = exact(tuple(value)?, 6, "accountInputEnvelope")?;
    let domain = exact(tuple(&fields[2])?, 2, "accountInputDomain")?;
    let dispute = exact(tuple(&fields[3])?, 2, "accountInputDisputeConfig")?;
    let watch_seed = match &fields[4] {
        AbiValue::Nil => None,
        value => Some(WatchSeed::parse(&hex_fixed(value, "watchSeed", 32)?)?),
    };
    Ok(xln_rscore_batch::AccountInput {
        envelope: xln_rscore_engine::AccountInputEnvelope {
            from_entity_id: fixed_bytes(&fields[0], "fromEntityId")?,
            to_entity_id: fixed_bytes(&fields[1], "toEntityId")?,
            domain: AccountDomain::new(
                js_number(&domain[0], "chainId")?,
                DepositoryAddress::parse(&hex_fixed(&domain[1], "depositoryAddress", 20)?)?,
            )?,
            dispute_config: AccountDisputeConfig::new(
                js_number(&dispute[0], "leftResponseSeconds")?,
                js_number(&dispute[1], "rightResponseSeconds")?,
            )?,
            watch_seed,
        },
        kind: decode_input_kind(&fields[5])?,
    })
}

fn decode_account_ingress_request(
    fields: &[AbiValue],
) -> Result<xln_rscore_batch::EntityInboundRequest, ProcessError> {
    let fields = exact(fields, 6, "accountIngress")?;
    let rows = tuple(&fields[3])?;
    if rows.len() > MAX_WAVE_OP_ROWS {
        return Err(ProcessError::Expected("waveOpRows"));
    }
    let clock = exact(tuple(&fields[2])?, 2, "receiverClock")?;
    Ok(xln_rscore_batch::EntityInboundRequest {
        owner_entity_id: fixed_bytes(&fields[0], "ownerEntityId")?,
        expected_accounts_root: fixed_bytes(&fields[1], "expectedAccountsRoot")?,
        clock: xln_rscore_batch::ReceiverClock {
            entity_timestamp: js_number(&clock[0], "entityTimestamp")?,
            finalized_j_height: js_number(&clock[1], "finalizedJHeight")?,
        },
        owning_entity_is_hub: strict_boolean(&fields[4], "owningEntityIsHub")?,
        rows: rows
            .iter()
            .map(decode_input_row)
            .collect::<Result<_, _>>()?,
        post_accounts: strict_boolean(&fields[5], "postAccounts")?,
    })
}

fn decode_input_kind(value: &AbiValue) -> Result<xln_rscore_batch::AccountInputKind, ProcessError> {
    let fields = tuple(value)?;
    let tag = fields.first().ok_or(ProcessError::Expected("inputTag"))?;
    match integer(tag)? {
        0 => {
            let fields = exact(fields, 4, "accountAckFrameInput")?;
            Ok(xln_rscore_batch::AccountInputKind::AckFrame {
                ack: match &fields[1] {
                    AbiValue::Nil => None,
                    value => Some(decode_incoming_ack(value)?),
                },
                frame: Box::new(xln_rscore_engine::IncomingFrame {
                    opening_refusal: decode_opening_refusal(&fields[3])?,
                    ..decode_incoming_frame(&fields[2])?
                }),
            })
        }
        1 => {
            let fields = exact(fields, 2, "accountAckInput")?;
            Ok(xln_rscore_batch::AccountInputKind::Ack(
                decode_incoming_ack(&fields[1])?,
            ))
        }
        value => Err(ProcessError::Tag {
            field: "accountInput",
            value,
        }),
    }
}

fn decode_opening_refusal(
    value: &AbiValue,
) -> Result<Option<xln_rscore_engine::cross_j_route::OpeningRefusal>, ProcessError> {
    if matches!(value, AbiValue::Nil) {
        return Ok(None);
    }
    xln_rscore_engine::cross_j_route::OpeningRefusal::parse(text(value)?)
        .map(Some)
        .ok_or(ProcessError::Expected("openingRefusal"))
}

fn decode_incoming_frame(
    value: &AbiValue,
) -> Result<xln_rscore_engine::IncomingFrame, ProcessError> {
    let proposal = exact(tuple(value)?, 3, "incomingProposal")?;
    let frame = exact(tuple(&proposal[0])?, 7, "incomingFrame")?;
    Ok(xln_rscore_engine::IncomingFrame {
        frame: AccountFrame {
            height: js_number(&frame[0], "height")?,
            timestamp: js_number(&frame[1], "timestamp")?,
            j_height: js_number(&frame[2], "jHeight")?,
            txs: tuple(&frame[3])?
                .iter()
                .map(account_abi::transaction)
                .collect::<Result<_, _>>()?,
            prev_frame_hash: text(&frame[4])?.into(),
            account_state_root: fixed_bytes(&frame[5], "accountStateRoot")?,
        },
        state_hash: fixed_bytes(&frame[6], "stateHash")?,
        frame_hanko: optional_bytes(&proposal[1], "frameHanko")?,
        dispute: account_abi::counterparty_dispute(&proposal[2])?,
        // It stands beside the proposal, not in it.
        opening_refusal: None,
    })
}

fn decode_incoming_ack(value: &AbiValue) -> Result<xln_rscore_engine::IncomingAck, ProcessError> {
    let fields = exact(tuple(value)?, 4, "incomingAck")?;
    Ok(xln_rscore_engine::IncomingAck {
        height: js_number(&fields[0], "height")?,
        frame_hash: fixed_bytes(&fields[1], "frameHash")?,
        frame_hanko: optional_bytes(&fields[2], "frameHanko")?,
        dispute: account_abi::counterparty_dispute(&fields[3])?,
    })
}

fn decode_shutdown(fields: &[AbiValue]) -> Result<Command, ProcessError> {
    exact(fields, 0, "shutdown")?;
    Ok(Command::Shutdown)
}

pub(crate) fn decode_seed_account(value: &AbiValue) -> Result<AccountSeed, ProcessError> {
    let fields = exact(tuple(value)?, 17, "accountSeed")?;
    let account_id = AccountId::from_bytes(fixed_bytes(&fields[0], "accountId")?);
    let owner = entity(&fields[1], "owner")?;
    // The account id IS the counterparty entity id: one engine process serves
    // exactly one owner entity, so its account tree is keyed the same way the
    // TypeScript entity keys its account map (raw 32-byte counterparty id, no
    // hashing). Anything else would produce a different tree shape and a
    // different accounts root than the entity machine computes.
    let left = entity(&fields[2], "left")?;
    let right = entity(&fields[3], "right")?;
    let counterparty = if owner == left { &right } else { &left };
    if account_id.as_bytes() != counterparty.as_bytes() {
        return Err(ProcessError::Expected("accountIdIsCounterparty"));
    }
    let identity = AccountIdentity::new(
        AccountDomain::new(
            js_number(&fields[4], "chainId")?,
            DepositoryAddress::parse(&hex_fixed(&fields[5], "depository", 20)?)?,
        )?,
        left.clone(),
        right.clone(),
        WatchSeed::parse(&hex_fixed(&fields[6], "watchSeed", 32)?)?,
    )?;
    let dispute = exact(tuple(&fields[7])?, 2, "disputeConfig")?;
    let dispute_config = AccountDisputeConfig::new(
        js_number(&dispute[0], "leftResponseSeconds")?,
        js_number(&dispute[1], "rightResponseSeconds")?,
    )?;
    let deltas = tuple(&fields[8])?
        .iter()
        .map(account_abi::delta)
        .collect::<Result<_, _>>()?;
    let locks = tuple(&fields[9])?
        .iter()
        .map(account_abi::lock)
        .collect::<Result<_, _>>()?;
    let journal = exact(tuple(&fields[10])?, 2, "journal")?;
    let mut state = AccountState::restore_full(AccountStateSeed {
        identity,
        dispute_config,
        deltas,
        locks,
        j_nonce: js_number(&journal[0], "jNonce")?,
        last_finalized_j_height: js_number(&journal[1], "lastFinalizedJHeight")?,
        carried: decode_carried_sections(&fields[11])?,
        rebalance_fee_policies: decode_rebalance_policies(&fields[11])?,
        swap_offers: decode_swap_offers(&fields[11])?,
        pulls: decode_pulls(&fields[11])?,
        lending_intents: tuple(&fields[15])?
            .iter()
            .map(|v| {
                let row = exact(tuple(v)?, 2, "lendingIntent")?;
                use xln_rscore_engine::LendingIntentKind as K;
                let kind = match text(&row[1])? {
                    "fund" => K::Fund,
                    "borrow" => K::Borrow,
                    "repay" => K::Repay,
                    "disburse" => K::Disburse,
                    "close-request" => K::CloseRequest,
                    "close-early" => K::CloseEarly,
                    "close-mature" => K::CloseMature,
                    "close-payout" => K::ClosePayout,
                    "dispute-close" => K::DisputeClose,
                    "credit-request" => K::CreditRequest,
                    _ => return Err(ProcessError::Expected("lendingIntentKind")),
                };
                Ok((text(&row[0])?.into(), kind))
            })
            .collect::<Result<_, ProcessError>>()?,
        settlement_workspace: decode_settlement_workspace(&fields[11])?,
    })?;
    let claims = tuple(&fields[16])?
        .iter()
        .map(|v| {
            let row = exact(tuple(v)?, 2, "lendingClaim")?;
            Ok((
                text(&row[0])?.into(),
                xln_rscore_engine::lending::LendingCovenant::decode(
                    &crate::canonical::canonical_value(&row[1])?,
                )?,
            ))
        })
        .collect::<Result<_, ProcessError>>()?;
    state.restore_lending_claims(claims)?;
    state.restore_pending_j_claims(decode_pending_j_claims(&fields[11])?)?;
    let mut replica = AccountReplica::new(owner, state)?;
    if let Some(envelope) = crate::canonical::envelope(&fields[12])? {
        replica.set_envelope(envelope);
    }
    // Present when this session builds its own recovery proofs; a mirror seed
    // may leave it out only for an Account whose jurisdiction defines no
    // transformer.
    if !matches!(&fields[14], AbiValue::Nil) {
        replica.set_clause_evaluator(fixed_bytes(&fields[14], "clauseEvaluator")?);
    }
    Ok(AccountSeed {
        account_id,
        replica,
        consensus: match &fields[13] {
            AbiValue::Nil => None,
            value => Some(account_abi::consensus(value)?),
        },
    })
}

/// Sections the engine still carries without interpreting. Pulls are decoded
/// separately from slot zero because native Account handlers own their body.
pub(crate) fn decode_carried_sections(value: &AbiValue) -> Result<CarriedSections, ProcessError> {
    let fields = exact(tuple(value)?, 8, "carriedSections")?;
    Ok(CarriedSections {
        pulls_root: [0; 32],
        subcontracts_root: fixed_bytes(&fields[2], "subcontractsRoot")?,
        requested_rebalance_root: fixed_bytes(&fields[3], "requestedRebalanceRoot")?,
        requested_rebalance_fee_state_root: fixed_bytes(
            &fields[4],
            "requestedRebalanceFeeStateRoot",
        )?,
    })
}

fn decode_pending_j_claims(value: &AbiValue) -> Result<Vec<(u64, PendingJClaim)>, ProcessError> {
    let fields = exact(tuple(value)?, 8, "carriedSections")?;
    Ok(tuple(&fields[6])?
        .iter()
        .map(account_abi::pending_j_claim_entry)
        .collect::<Result<_, _>>()?)
}

fn decode_settlement_workspace(
    value: &AbiValue,
) -> Result<Option<xln_rscore_engine::CanonicalValue>, ProcessError> {
    let fields = exact(tuple(value)?, 8, "carriedSections")?;
    if matches!(&fields[7], AbiValue::Nil) {
        return Ok(None);
    }
    let workspace = crate::canonical::canonical_value(&fields[7])?;
    if !matches!(workspace, xln_rscore_engine::CanonicalValue::Object(_)) {
        return Err(ProcessError::Expected("settlementWorkspace"));
    }
    Ok(Some(workspace))
}

pub(crate) fn decode_pulls(
    value: &AbiValue,
) -> Result<Vec<(String, xln_rscore_engine::CanonicalValue)>, ProcessError> {
    let fields = exact(tuple(value)?, 8, "carriedSections")?;
    tuple(&fields[0])?
        .iter()
        .map(|entry| {
            let row = exact(tuple(entry)?, 2, "seedPull")?;
            let pull_id = text(&row[0])?.to_owned();
            let pull = crate::canonical::canonical_value(&row[1])?;
            let object = match &pull {
                xln_rscore_engine::CanonicalValue::Object(fields) => fields,
                _ => return Err(ProcessError::Expected("seedPullObject")),
            };
            let embedded = object
                .iter()
                .find(|(key, _)| key == "pullId")
                .and_then(|(_, value)| match value {
                    xln_rscore_engine::CanonicalValue::String(value) => Some(value.as_str()),
                    _ => None,
                })
                .ok_or(ProcessError::Expected("seedPullId"))?;
            if embedded != pull_id {
                return Err(ProcessError::Expected("seedPullIdMatchesKey"));
            }
            Ok((pull_id, pull))
        })
        .collect()
}

/// Slot 1 of the carried tuple is no longer a carried root either: the engine
/// owns the resting same-jurisdiction offers and recomputes their root.
pub(crate) fn decode_swap_offers(value: &AbiValue) -> Result<Vec<SwapOffer>, ProcessError> {
    let fields = exact(tuple(value)?, 8, "carriedSections")?;
    tuple(&fields[1])?
        .iter()
        .map(decode_seed_swap_offer)
        .collect()
}

/// Bootstrap receives the complete resting offer.
fn decode_seed_swap_offer(value: &AbiValue) -> Result<SwapOffer, ProcessError> {
    let row = exact(tuple(value)?, 13, "seedSwapOffer")?;
    Ok(account_abi::offer_fields(row)?)
}

/// A seed writes an absent policy as an empty tuple.
fn seed_policy(value: &AbiValue) -> Result<Option<RebalanceFeePolicySnapshot>, ProcessError> {
    if tuple(value)?.is_empty() {
        return Ok(None);
    }
    Ok(account_abi::policy_snapshot(value)?)
}

/// Slot 5 of the carried tuple is no longer a carried root: the engine owns
/// the rebalance fee registers, so the seed ships their full contents and the
/// root is recomputed here.
pub(crate) fn decode_rebalance_policies(
    value: &AbiValue,
) -> Result<Vec<(TokenId, BilateralRebalanceFeePolicy)>, ProcessError> {
    let fields = exact(tuple(value)?, 8, "carriedSections")?;
    tuple(&fields[5])?
        .iter()
        .map(|row| {
            let row = exact(tuple(row)?, 3, "rebalanceFeePolicy")?;
            Ok((
                token(&row[0])?,
                BilateralRebalanceFeePolicy::new(seed_policy(&row[1])?, seed_policy(&row[2])?),
            ))
        })
        .collect()
}

#[cfg(test)]
#[path = "../../../../fixtures/lending-oracle.rs"]
mod lending_oracle;

#[cfg(test)]
mod lending_snapshot_tests {
    use super::*;
    fn wire(v: &serde_json::Value) -> AbiValue {
        use serde_json::Value as V;
        match v {
            V::Null => AbiValue::Nil,
            V::Bool(b) => AbiValue::Bool(*b),
            V::String(s) => AbiValue::Text(s.clone()),
            V::Number(n) => AbiValue::Integer(n.as_i64().unwrap() as i128),
            V::Array(a) => crate::wire_encode::tuple(a.iter().map(wire).collect()),
            V::Object(o) => {
                if o.get("__xlnType").is_some() {
                    AbiValue::Integer(o["value"].as_str().unwrap().parse().unwrap())
                } else {
                    AbiValue::Bytes(hex::decode(o["$bytes"].as_str().unwrap()).unwrap())
                }
            }
        }
    }
    #[test]
    fn restores_every_typescript_lending_snapshot_exactly() {
        let fixtures = lending_oracle::lending_oracle("account-semantics/lending-edges");
        let mut count = 0;
        for case in fixtures["cases"].as_array().unwrap() {
            for step in case["steps"].as_array().unwrap() {
                let seed = decode_seed_account(&wire(&step["seed"])).unwrap();
                assert_eq!(
                    format!(
                        "0x{}",
                        hex::encode(
                            seed.replica
                                .state()
                                .payment_profile_account_state_root()
                                .unwrap()
                        )
                    ),
                    step["accountStateRoot"]
                );
                seed.replica.state().validate_lending_bindings().unwrap();
                count += 1;
            }
        }
        assert!(count >= 116);
        let fixture = lending_oracle::lending_oracle("entity-kernel/lending");
        for raw in fixture["snapshots"].as_array().unwrap() {
            let snapshot = crate::entity_wire::decode_entity_snapshot(&wire(&raw["wire"])).unwrap();
            let state = xln_rscore_entity_kernel::restore_entity_state(
                snapshot,
                hex::decode(
                    raw["accountsRoot"]
                        .as_str()
                        .unwrap()
                        .trim_start_matches("0x"),
                )
                .unwrap()
                .try_into()
                .unwrap(),
                1,
            )
            .unwrap();
            assert!(state.lending.is_some());
        }
    }
}
