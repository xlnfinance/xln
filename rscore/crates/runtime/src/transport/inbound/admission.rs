//! Transient admission of new TCP sessions only. A peer has no trusted identity here.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

/// Keep one atomic count and latch. A peak followed by a partial drain between
/// accepts must still pause handshakes, even with several concurrent reactors.
pub(super) struct PendingBatches {
    state: AtomicU64,
    pause_at: u64,
    resume_at: u64,
}

impl PendingBatches {
    // Only the bounded channel and one pending send per reactor own a count.
    const PAUSED: u64 = 1 << 63;

    pub fn new(capacity: usize) -> Self {
        let capacity = capacity as u64;
        Self {
            state: AtomicU64::new(0),
            pause_at: capacity - capacity / 5,
            resume_at: capacity / 2,
        }
    }

    pub fn count(&self) -> u64 {
        self.state.load(Ordering::Relaxed) & !Self::PAUSED
    }

    pub fn paused(&self) -> bool {
        self.state.load(Ordering::Relaxed) & Self::PAUSED != 0
    }

    fn change(&self, delta: i64) -> u64 {
        let old = self
            .state
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |state| {
                let count = (state & !Self::PAUSED).checked_add_signed(delta)?;
                let paused =
                    count >= self.pause_at || (state & Self::PAUSED != 0 && count > self.resume_at);
                Some(if paused { count | Self::PAUSED } else { count })
            })
            .expect("one release per pending batch");
        (old & !Self::PAUSED).wrapping_add_signed(delta)
    }

    pub fn reserve(&self) -> u64 {
        self.change(1)
    }

    pub fn release(&self) {
        self.change(-1);
    }
}

/// One listener-wide budget, including loopback. Allow a cold 5k-user start
/// from one host, then restore one slot per millisecond without a reset burst.
pub(super) struct HandshakeBudget {
    available: Duration,
    last: Instant,
}

impl HandshakeBudget {
    const BURST: Duration = Duration::from_millis(8_192);
    const COST: Duration = Duration::from_millis(1);

    pub fn new(now: Instant) -> Self {
        Self {
            available: Self::BURST,
            last: now,
        }
    }

    pub fn take(&mut self, now: Instant) -> bool {
        self.available = self
            .available
            .saturating_add(now.duration_since(self.last))
            .min(Self::BURST);
        self.last = now;
        let Some(remaining) = self.available.checked_sub(Self::COST) else {
            return false;
        };
        self.available = remaining;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_handshakes_pause_at_four_fifths_and_resume_at_half() {
        for (capacity, high, low) in [(1, 1, 0), (5, 4, 2), (10, 8, 5), (4096, 3277, 2048)] {
            let pending = PendingBatches::new(capacity);
            for count in 1..=capacity as u64 + 1 {
                assert_eq!(pending.reserve(), count);
                assert_eq!(pending.paused(), count >= high);
            }
            for count in (0..=capacity as u64).rev() {
                pending.release();
                assert_eq!(pending.count(), count);
                assert_eq!(pending.paused(), count > low);
            }
        }
    }

    #[test]
    fn one_host_can_start_five_thousand_sessions_and_refill_is_bounded() {
        let now = Instant::now();
        let mut budget = HandshakeBudget::new(now);
        for _ in 0..5_000 {
            assert!(budget.take(now));
        }
        for _ in 5_000..8_192 {
            assert!(budget.take(now));
        }
        assert!(!budget.take(now));
        assert!(!budget.take(now + Duration::from_micros(999)));
        assert!(budget.take(now + Duration::from_millis(1)));
        assert!(!budget.take(now + Duration::from_millis(1)));
    }
}
