use super::event_types::JurisdictionEvent;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JEventClaimTx {
    pub j_height: u64,
    pub j_block_hash: [u8; 32],
    pub events: Vec<JurisdictionEvent>,
}
