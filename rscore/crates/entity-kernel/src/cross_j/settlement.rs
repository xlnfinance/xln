use super::*;

// Mirrors ClauseEvaluator.applyPull: the signed claimed ratio or the ratio in the Pull's registry
// slot, whichever is higher. The registry takes nothing after the deadline, so there is no late
// record to exclude here.
fn settled_ratio(pull: &SignedProofPull, registry: Option<u64>) -> Result<u16, EntityKernelError> {
    let registry = u16::try_from(registry.unwrap_or(0))
        .map_err(|_| invalid(EntityTxKind::DisputeFinalize, "REGISTRY_RATIO"))?;
    Ok(registry.max(pull.claimed_ratio))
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
            match exact_signed_pull(&pulls, expected, kind)? {
                None => 0,
                Some(pull) => {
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
                    settled_ratio(&pull, unsigned(&route, &format!("{leg}RegistryFillRatio")))?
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
        } else if route_runtime_expired(&route, state.timestamp) {
            "expired"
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registry_ratio_raises_the_signed_claim_as_in_typescript() {
        let kind = EntityTxKind::DisputeFinalize;
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../fixtures/cross-j-absolute-deadline.json"
        ))
        .unwrap();
        for vector in vectors.as_array().unwrap() {
            let body = crate::j_batch::ProofBody {
                watch_seed: [0; 32],
                left_response_seconds: 10,
                right_response_seconds: 20,
                offdeltas: Vec::new(),
                token_ids: Vec::new(),
                transformers: vec![crate::j_batch::TransformerClause {
                    transformer_address: [0x44; 20],
                    encoded_batch: ::hex::decode(
                        vector["encodedBatch"]
                            .as_str()
                            .unwrap()
                            .trim_start_matches("0x"),
                    )
                    .unwrap(),
                    allowances: Vec::new(),
                }],
            };
            let pulls = decode_signed_clauses(&body, [0x44; 20], kind)
                .unwrap()
                .pulls;
            assert_eq!(
                u64::from(settled_ratio(&pulls[0], vector["registry"].as_u64()).unwrap()),
                vector["expected"].as_u64().unwrap()
            );
            assert!(settled_ratio(&pulls[0], Some(65_536)).is_err());
            assert_eq!(pulls[0].deadline, vector["deadline"].as_u64().unwrap());
        }
    }
}
