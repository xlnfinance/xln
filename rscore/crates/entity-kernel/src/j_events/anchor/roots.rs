//! The carried and written projections share the ABI used by
//! jurisdiction/machine/state-anchor/{proven-values-root,reserve-root,nonce-root}.
use std::collections::BTreeMap;

use ethabi::{Token, ethereum_types::U256};
use num_bigint::{BigInt, Sign};
use sha3::{Digest, Keccak256};

use super::{Anchor, Result, invalid};

fn bytes(value: [u8; 32]) -> Token {
    Token::FixedBytes(value.into())
}

fn domain(name: &[u8]) -> Token {
    bytes(Keccak256::digest(name).into())
}

fn hash(fields: &[Token]) -> [u8; 32] {
    Keccak256::digest(ethabi::encode(fields)).into()
}

pub(super) fn uint(value: &BigInt) -> Result<U256> {
    if value.sign() == Sign::Minus || value.bits() > 256 {
        return Err(invalid("J_ANCHOR_UINT256_INVALID"));
    }
    Ok(U256::from_big_endian(&value.to_bytes_be().1))
}

impl Anchor {
    fn reserves_root(&self, reserves: &BTreeMap<u16, BigInt>) -> Result<[u8; 32]> {
        let ids = reserves
            .keys()
            .map(|id| Token::Uint((*id).into()))
            .collect();
        let balances = reserves
            .values()
            .map(|v| uint(v).map(Token::Uint))
            .collect::<Result<_>>()?;
        let leaf = hash(&[
            bytes(self.entity),
            Token::Array(ids),
            Token::Array(balances),
        ]);
        Ok(hash(&[
            domain(b"xln:j-reserve-anchor:v1"),
            Token::Uint(self.token_count),
            Token::Array(vec![bytes(leaf)]),
        ]))
    }

    // Anchors cannot prove debt provenance. Both debt ledgers must be empty.
    fn debt_root(&self) -> [u8; 32] {
        let empty = bytes(hash(&[Token::Array(vec![])]));
        hash(&[
            domain(b"xln:j-debt-anchor:v1"),
            bytes(self.entity),
            Token::Uint(U256::zero()),
            Token::Uint(U256::zero()),
            empty.clone(),
            empty,
        ])
    }

    fn nonce_root(&self, batch: u64, action: Option<U256>) -> [u8; 32] {
        hash(&[
            domain(b"xln:j-nonce-anchor:v1"),
            Token::Array(vec![Token::Tuple(vec![
                bytes(self.entity),
                Token::Uint(batch.into()),
                Token::Bool(action.is_some()),
                Token::Uint(action.unwrap_or_default()),
            ])]),
        ])
    }

    pub(super) fn values_root(
        &self,
        board: [u8; 32],
        reserves: &BTreeMap<u16, BigInt>,
        batch: u64,
        action: Option<U256>,
    ) -> Result<[u8; 32]> {
        Ok(hash(&[
            domain(b"xln:j-proven-values:v1"),
            Token::Uint(self.chain.into()),
            Token::Address(self.depository.into()),
            Token::Address(self.registry.into()),
            bytes(self.entity),
            Token::Uint(self.claim.anchor_height.into()),
            bytes(self.claim.anchor_block_hash),
            bytes(board),
            bytes(self.reserves_root(reserves)?),
            bytes(self.debt_root()),
            bytes(self.nonce_root(batch, action)),
        ]))
    }
}
