use super::*;

// Mirrors ClauseEvaluator.applyPull: a Pull pays the ratio of its registry slot. A late Source raise is already zero
// there (`apply_hash_ladder_reveal_registered`).
fn settled_ratio(registry: Option<u64>) -> Result<u16, EntityKernelError> {
    u16::try_from(registry.unwrap_or(0))
        .map_err(|_| invalid(EntityTxKind::DisputeFinalize, "REGISTRY_RATIO"))
}

fn finalized_leg(
    route: &CanonicalValue,
    local: &str,
    peer: &str,
    stack: &str,
) -> Result<Option<&'static str>, EntityKernelError> {
    let mut matches = Vec::new();
    for leg_name in ["source", "target"] {
        let leg = field(route, leg_name)
            .ok_or_else(|| invalid(EntityTxKind::DisputeFinalize, "FINALITY_LEG"))?;
        let entity = normalized(text(leg, "entityId").unwrap_or(""));
        let counterparty = normalized(text(leg, "counterpartyEntityId").unwrap_or(""));
        if (entity == local && counterparty == peer) || (entity == peer && counterparty == local) {
            matches.push((leg_name, text(leg, "jurisdiction").unwrap_or("")));
        }
    }
    if matches.is_empty() {
        return Ok(None);
    }
    if stack.is_empty() {
        return Err(invalid(
            EntityTxKind::DisputeFinalize,
            "FINALITY_JURISDICTION_MISSING",
        ));
    }
    matches.retain(|(_, jurisdiction)| normalized(jurisdiction) == stack);
    let [(leg_name, _)] = matches[..] else {
        return Err(invalid(
            EntityTxKind::DisputeFinalize,
            "FINALITY_LEG_MISSING_OR_AMBIGUOUS",
        ));
    };
    Ok(Some(leg_name))
}

pub(crate) fn terminalize_finalized_routes(
    state: &mut EntityStateSlice,
    peer: &str,
    authority: Option<&EntityFrameAuthority>,
    body: &crate::j_batch::ProofBody,
    view: &xln_rscore_batch::ResidentAccountDisputeView,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    let Some(routes) = state.cross_jurisdiction_swaps.as_ref() else {
        return Ok(());
    };
    let rows = routes.text_entries()?;
    if rows.is_empty() {
        return Ok(());
    }
    let kind = EntityTxKind::DisputeFinalize;
    let stack = own_stack(authority);
    let local = normalized(&state.entity_id);
    let peer = normalized(peer);
    for (id, mut route) in rows {
        if terminal_route(&route) {
            continue;
        }
        let Some(leg) = finalized_leg(&route, &local, &peer, &stack)? else {
            continue;
        };
        let expected = field(&route, &format!("{leg}Pull"));
        let raw_intent = text(&route, "status") == Some("intent")
            && expected.is_none()
            && field(&route, "sourcePull").is_none()
            && field(&route, "targetPull").is_none();
        let ratio = if raw_intent {
            0
        } else {
            let expected = expected.ok_or_else(|| invalid(kind, "FINALITY_PULL_MISSING"))?;
            let transformer = view
                .clause_evaluator
                .ok_or_else(|| invalid(kind, "FINAL_CLAUSE_EVALUATOR_MISSING"))?;
            // A valid older proof may have no clause at all: it predates this route.
            if !body.transformers.is_empty()
                && !body
                    .transformers
                    .iter()
                    .any(|clause| clause.transformer_address == transformer)
            {
                return Err(invalid(kind, "FINAL_CLAUSE_EVALUATOR_MISSING"));
            }
            let pulls = decode_signed_clauses(body, transformer, kind)?.pulls;
            match exact_signed_pull(&pulls, expected, leg == "source", kind)? {
                None => 0,
                Some(_) => {
                    let active = view
                        .active_dispute
                        .as_ref()
                        .ok_or_else(|| invalid(kind, "FINAL_START"))?;
                    let start = unsigned(active, "disputeStartTimestamp")
                        .ok_or_else(|| invalid(kind, "FINAL_START"))?;
                    if unsigned(active, "disputeTimeout")
                        != Some(
                            start
                                + u64::from(body.left_response_seconds)
                                + u64::from(body.right_response_seconds),
                        )
                    {
                        return Err(invalid(kind, "FINAL_CLOCK_MISMATCH"));
                    }
                    settled_ratio(unsigned(&route, &format!("{leg}RegistryFillRatio")))?
                }
            }
        };
        remove(&mut route, "sourceReveal")?;
        if !raw_intent {
            // The chain has decided what this leg paid.
            set(
                &mut route,
                "cumulativeFillRatio",
                number(ratio.into(), kind, "FILL_RATIO")?,
            )?;
        }
        let terminal = if raw_intent {
            "cancelled"
        } else if ratio > 0 {
            "settled"
        } else {
            "cancelled"
        };
        set(&mut route, "status", string(terminal))?;
        set(
            &mut route,
            "updatedAt",
            number(state.timestamp, kind, "TIMESTAMP")?,
        )?;
        collection(&mut state.cross_jurisdiction_swaps).insert(id.clone(), route)?;
        events.push(EntityFrameEvent::Status {
            message: if raw_intent {
                format!("🌉 Cross-j route {id} cancelled before Pull lock on Account finality")
            } else {
                format!("🌉 Cross-j route {id} terminal after dispute finality: {terminal}")
            },
        });
    }
    Ok(())
}
