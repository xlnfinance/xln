//! Canonical payment planning shared by runtime onion creation and Entity forwarding.

use num_bigint::BigInt;
use xln_rscore_engine::HtlcTiming;
use xln_rscore_protocol::CanonicalValue;

/// What one jurisdiction allows for a conditional payment: the safety margins
/// of its chain and its certified block cadence.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PaymentTiming {
    pub margins: HtlcTiming,
    pub block_time_ms: Option<u64>,
}

impl PaymentTiming {
    pub const fn local(block_time_ms: Option<u64>) -> Self {
        Self {
            margins: HtlcTiming::for_chain(None),
            block_time_ms,
        }
    }

    /// Read only the owning Entity's committed jurisdiction; absent cadence cannot
    /// be guessed from a chain id or replaced by an EVM planning constant.
    pub fn of(jurisdiction: Option<&CanonicalValue>) -> Self {
        let number = |name: &str| {
            let CanonicalValue::Object(fields) = jurisdiction? else {
                return None;
            };
            let CanonicalValue::Number(value) = &fields.iter().find(|(key, _)| key == name)?.1
            else {
                return None;
            };
            value.as_str().parse::<u64>().ok()
        };
        Self {
            margins: HtlcTiming::for_chain(number("chainId")),
            block_time_ms: number("blockTimeMs")
                .filter(|ms| *ms > 0 && *ms <= 9_007_199_254_740_991),
        }
    }

    pub fn deadline_window(self, asynchronous: bool, hops: u64) -> Option<(u64, u64)> {
        let minimum = hops
            .checked_mul(self.margins.hop_delta_ms)?
            .checked_add(self.margins.reserve_ms + self.margins.hop_delta_ms)?;
        let ms = if asynchronous { 86_400_000 } else { 120_000 }.max(minimum);
        Some((ms, ms.div_ceil(self.block_time_ms?)))
    }

    pub fn reveal_height_delta_blocks(self) -> Option<u64> {
        Some(self.margins.reserve_ms.div_ceil(self.block_time_ms?))
    }

    /// A secret revealed now may reach the payer inside its enforcement reserve.
    /// One hop delta covers that trip.
    pub fn reveal_too_late(self, now: u64, timelock: &BigInt) -> bool {
        *timelock <= BigInt::from(now) + self.margins.reserve_ms + self.margins.hop_delta_ms
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TRON: PaymentTiming = PaymentTiming {
        margins: HtlcTiming::for_chain(Some(728_126_428)),
        block_time_ms: Some(3000),
    };

    #[test]
    fn a_public_chain_keeps_minutes_for_finality_where_a_dev_chain_keeps_seconds() {
        assert_eq!(TRON.reveal_height_delta_blocks(), Some(200));
        let dev = PaymentTiming::local(Some(3000));
        assert_eq!(dev.reveal_height_delta_blocks(), Some(10));
        assert!(TRON.reveal_too_late(0, &900_000.into()));
        assert!(!TRON.reveal_too_late(0, &900_001.into()));
        let (ms, blocks) = TRON.deadline_window(true, 3).unwrap();
        assert!(blocks * 3000 >= ms);
    }

    #[test]
    fn fixpay_7_ten_to_one_hundred_hops_leave_recipient_enforcement_and_transit() {
        for timing in [TRON, PaymentTiming::local(Some(3000))] {
            for hops in [10, 11, 100] {
                let (ms, _) = timing.deadline_window(false, hops).unwrap();
                let spent = (hops - 1) * timing.margins.hop_delta_ms;
                assert!(ms - spent > timing.margins.reserve_ms);
            }
        }
    }
}
