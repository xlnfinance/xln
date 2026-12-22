//! What another Runtime may say about a cross-chain order.
//! TS `assertInboundCrossJCommandsUseCanonicalTopology`.

use xln_rscore_entity_kernel::{EntityTxKind, is_cross_jurisdiction_entity_tx_kind};
use xln_rscore_protocol::CanonicalValue;

use super::{EntityRouteError, EntityRouteTable};
use crate::RuntimeEntityInput;

type Owner = (String, String);

fn text(value: &CanonicalValue, name: &str) -> String {
    match value.field(name) {
        Some(CanonicalValue::String(value)) => value.trim().to_ascii_lowercase(),
        _ => String::new(),
    }
}

/// Two different Entities, each with the signer the route names for it.
fn owner_pair(first: Owner, second: Owner) -> Option<[Owner; 2]> {
    let named = |owner: &Owner| !owner.0.is_empty() && !owner.1.is_empty();
    (named(&first) && named(&second) && first.0 != second.0).then_some([first, second])
}

/// These two kinds also serve orders of one chain. Their own rules judge them.
fn is_sibling_command(kind: EntityTxKind) -> bool {
    is_cross_jurisdiction_entity_tx_kind(kind)
        && !matches!(
            kind,
            EntityTxKind::DisputeStart | EntityTxKind::ResolveHtlcLock
        )
}

impl EntityRouteTable {
    /// Only a user's request to open an order crosses between Runtimes. Everything else passes
    /// between Entities of one Runtime: from a stranger it could plant a route in which he plays
    /// the sibling Hub, take orders off the book or force a dispute.
    pub(crate) fn validate_inbound_cross_j(
        &self,
        peer_runtime_id: &str,
        inputs: &[RuntimeEntityInput],
        is_local: impl Fn(&str, &str) -> bool,
    ) -> Result<(), EntityRouteError> {
        let commands = inputs
            .iter()
            .filter_map(RuntimeEntityInput::runtime_output)
            .flat_map(|output| &output.entity_txs)
            .filter(|tx| is_sibling_command(tx.kind));
        for tx in commands {
            let reason = if tx.kind == EntityTxKind::PrepareCrossJurisdictionSwap {
                let route = tx.frame_data().and_then(|data| data.field("route"));
                route
                    .and_then(|route| self.opening_refusal(route, peer_runtime_id, &is_local))
                    .or(route.is_none().then_some("route-missing"))
            } else {
                Some("REMOTE_INTRA_RUNTIME_TX_FORBIDDEN")
            };
            if let Some(reason) = reason {
                return Err(EntityRouteError::InboundCrossJTopology {
                    kind: tx.kind.as_str(),
                    reason,
                });
            }
        }
        Ok(())
    }

    /// Both Hubs of the order are ours and both of its users belong to the peer who asks.
    fn opening_refusal(
        &self,
        route: &CanonicalValue,
        peer: &str,
        is_local: &impl Fn(&str, &str) -> bool,
    ) -> Option<&'static str> {
        let owner = |leg: &str, side: &str, signer: &str| {
            let entity = route.field(leg).map(|leg| text(leg, side));
            (entity.unwrap_or_default(), text(route, signer))
        };
        let Some(hubs) = owner_pair(
            owner("source", "counterpartyEntityId", "sourceHubSignerId"),
            owner("target", "entityId", "targetHubSignerId"),
        ) else {
            return Some("HUB_OWNERS_INVALID");
        };
        let Some(users) = owner_pair(
            owner("source", "entityId", "sourceSignerId"),
            owner("target", "counterpartyEntityId", "targetSignerId"),
        ) else {
            return Some("USER_OWNERS_INVALID");
        };
        if !hubs.iter().all(|(entity, signer)| is_local(entity, signer)) {
            return Some("HUB_SIBLING_NOT_LOCAL");
        }
        // An Entity we sign for is ours, whatever Runtime its profile names.
        if !users.iter().all(|(entity, signer)| {
            !is_local(entity, signer)
                && self.by_entity.get(entity).is_some_and(|route| {
                    route.runtime_id.eq_ignore_ascii_case(peer.trim())
                        && route.signer_id.trim().eq_ignore_ascii_case(signer)
                })
        }) {
            return Some("OWNER_RUNTIME_MISMATCH");
        }
        let book_owner = text(route, "bookOwnerEntityId");
        let known = book_owner.is_empty() || hubs.iter().any(|(entity, _)| *entity == book_owner);
        (!known).then_some("BOOK_OWNER_INVALID")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::processor::EntityRoute;
    use serde_json::{Value, json};

    const FIXTURE: &str = include_str!("../../../../../fixtures/cross-j-opening/lifecycle-v1.json");

    fn name(value: &Value) -> String {
        value.as_str().expect("text").to_string()
    }

    fn command(route: &Value, peer: &str, kind: &str, data: Value) -> RuntimeEntityInput {
        let target = &route["source"]["counterpartyEntityId"];
        RuntimeEntityInput::decode(json!({
            "entityId": target, "signerId": route["sourceHubSignerId"],
            "from": peer, "runtimeId": format!("0x{}", "66".repeat(20)),
            "sourceRuntimeFrame": {"height": 1, "timestamp": 100},
            "entityTxs": [{"type": "runtimeOutput", "data": {
                "protocol": "cross-j", "sourceEntityId": route["source"]["entityId"],
                "sourceSignerId": route["sourceSignerId"], "targetEntityId": target,
                "entityTxs": [{"type": kind, "data": data}]
            }}]
        }))
        .expect("command")
    }

    #[test]
    fn a_stranger_may_only_ask_to_open_an_order_between_his_users_and_our_hubs() {
        let fixture: Value = serde_json::from_str(FIXTURE).expect("fixture");
        let route = &fixture["setup"]["route"];
        let peer = format!("0x{}", "22".repeat(20));
        let users = [
            (&route["source"]["entityId"], &route["sourceSignerId"]),
            (
                &route["target"]["counterpartyEntityId"],
                &route["targetSignerId"],
            ),
        ];
        let table = |users: &[(&Value, &Value)]| {
            EntityRouteTable::new(users.iter().map(|(entity, signer)| EntityRoute {
                target_entity_id: name(entity),
                target_runtime_id: peer.clone(),
                target_signer_id: name(signer),
                websocket_url: None,
            }))
            .expect("routes")
        };
        let hubs = [
            (
                name(&route["source"]["counterpartyEntityId"]),
                name(&route["sourceHubSignerId"]),
            ),
            (
                name(&route["target"]["entityId"]),
                name(&route["targetHubSignerId"]),
            ),
        ];
        let refusal = |users: &[(&Value, &Value)], local: &[Owner], input| {
            let known = |entity: &str, signer: &str| {
                local.iter().any(|hub| hub.0 == entity && hub.1 == signer)
            };
            match table(users).validate_inbound_cross_j(&peer, &[input], known) {
                Ok(()) => None,
                Err(EntityRouteError::InboundCrossJTopology { reason, .. }) => Some(reason),
                Err(error) => panic!("{error}"),
            }
        };
        let request = |kind| command(route, &peer, kind, json!({ "route": route }));
        let prepare = "prepareCrossJurisdictionSwap";
        assert_eq!(refusal(&users, &hubs, request(prepare)), None);
        for hub in &hubs {
            assert_eq!(
                refusal(&users, std::slice::from_ref(hub), request(prepare)),
                Some("HUB_SIBLING_NOT_LOCAL"),
            );
        }
        assert_eq!(
            refusal(&users[..1], &hubs, request(prepare)),
            Some("OWNER_RUNTIME_MISMATCH"),
        );
        let ours = [&hubs[..], &[(name(users[1].0), name(users[1].1))]].concat();
        assert_eq!(
            refusal(&users, &ours, request(prepare)),
            Some("OWNER_RUNTIME_MISMATCH"),
        );
        let clear = json!({"orderId": route["orderId"], "cancelRemainder": true});
        for sibling_only in [
            request("registerCrossJurisdictionSwap"),
            request("admitCrossJurisdictionBookOrder"),
            command(route, &peer, "requestCrossJurisdictionClear", clear),
        ] {
            assert_eq!(
                refusal(&users, &hubs, sibling_only),
                Some("REMOTE_INTRA_RUNTIME_TX_FORBIDDEN"),
            );
        }
    }
}
