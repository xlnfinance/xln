//! Runtime-only authority for Depository registrations in one authenticated poll.
use std::sync::LazyLock;

use num_bigint::BigUint;
use serde_json::Value;
use sha3::{Digest, Keccak256};

use super::abi::{address_word, decode_static_words, hex, safe_uint, uint};
use super::receipt::fixed_hex;
use super::token_registry::read_token_catalog;
use super::types::{JWatcherConfig, JWatcherError, JsonRpc, RpcReceipt};
use crate::JurisdictionTokenInfo;

static TOKEN_REGISTERED: LazyLock<String> = LazyLock::new(|| {
    hex(&Keccak256::digest(
        b"TokenRegistered(uint256,uint8,address,uint256)",
    ))
});

struct Registration {
    token_id: u64,
    token_type: u64,
    address: String,
    external_token_id: BigUint,
}

// Runtime emits one transaction per log in authenticated receipt order.
#[derive(Default)]
pub(super) struct TokenRegistrations(Vec<Registration>);

impl TokenRegistrations {
    pub(super) fn collect(
        &mut self,
        depository: &[u8; 20],
        receipts: &[RpcReceipt],
    ) -> Result<(), JWatcherError> {
        for log in receipts.iter().flat_map(|receipt| &receipt.logs) {
            if !log
                .topics
                .first()
                .is_some_and(|topic| topic.eq_ignore_ascii_case(&TOKEN_REGISTERED))
                || fixed_hex::<20>(&log.address, "logAddress")? != *depository
            {
                continue;
            }
            let words = decode_static_words(log, 2, 2)?;
            self.0.push(Registration {
                token_id: safe_uint(&words.topics[0], "tokenId")?,
                token_type: safe_uint(&words.data[0], "tokenType")?,
                address: hex(&address_word(&words.topics[1], "contractAddress")?),
                external_token_id: uint(&words.data[1]),
            });
        }
        Ok(())
    }

    pub(super) fn resolve(
        self,
        rpc: &impl JsonRpc,
        config: &JWatcherConfig,
    ) -> Result<Vec<JurisdictionTokenInfo>, JWatcherError> {
        if self.0.is_empty() {
            return Ok(Vec::new());
        }
        // Match buildRegisteredTokenCursorTx: normalize one complete catalog,
        // publishing only the rows named by the authenticated receipts.
        let rows = read_token_catalog(
            rpc,
            &config.depository_address,
            &config.entity_registry_address,
        )?;
        let catalog = crate::j_import::decode_token_registry(&Value::Array(rows))
            .map_err(|_| JWatcherError::EventAbi("tokenRegistry"))?;
        self.0
            .into_iter()
            .map(|log| {
                catalog
                    .binary_search_by_key(&log.token_id, |token| token.token_id)
                    .ok()
                    .map(|index| &catalog[index])
                    .filter(|token| {
                        u64::from(token.token_type) == log.token_type
                            && token.address == log.address
                            && token.external_token_id == log.external_token_id
                    })
                    .cloned()
                    .ok_or(JWatcherError::TokenRegistrationMismatch {
                        token_id: log.token_id,
                        address: log.address,
                    })
            })
            .collect()
    }
}
