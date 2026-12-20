//! Bound every handshake before authentication. Reserve capacity only after verified hello.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use super::{InboundSessionTable, RuntimeTransportError};
use crate::RuntimeEntityKey;
use xln_rscore_entity_kernel::KnownAccounts;

/// The route table owns forward bindings. This reverse index only selects
/// candidates for membership checks against immutable, committed Account roots.
#[derive(Default)]
pub(super) struct ReturningPeers {
    by_runtime: BTreeMap<String, BTreeSet<String>>,
    accounts: BTreeMap<RuntimeEntityKey, KnownAccounts>,
}

impl InboundSessionTable {
    pub(crate) fn seed_returning_peers<'a>(
        &self,
        routes: impl Iterator<Item = (&'a str, &'a str)>,
        accounts: Vec<(RuntimeEntityKey, KnownAccounts)>,
    ) -> Result<(), RuntimeTransportError> {
        let mut peers = ReturningPeers::default();
        peers.accounts.extend(accounts);
        for (entity, runtime) in routes {
            peers
                .by_runtime
                .entry(runtime.to_owned())
                .or_default()
                .insert(entity.to_owned());
        }
        *self
            .returning
            .write()
            .map_err(|_| RuntimeTransportError::Config("peer-admission-lock"))? = peers;
        Ok(())
    }

    pub(crate) fn update_account_roots(
        &self,
        accounts: Vec<(RuntimeEntityKey, KnownAccounts)>,
    ) -> Result<(), RuntimeTransportError> {
        if !accounts.is_empty() {
            self.returning
                .write()
                .map_err(|_| RuntimeTransportError::Config("peer-admission-lock"))?
                .accounts
                .extend(accounts);
        }
        Ok(())
    }

    pub(crate) fn move_peer_route(
        &self,
        entity: String,
        previous: Option<&str>,
        runtime: &str,
    ) -> Result<(), RuntimeTransportError> {
        let mut peers = self
            .returning
            .write()
            .map_err(|_| RuntimeTransportError::Config("peer-admission-lock"))?;
        if let Some(old) = previous
            && let Some(ids) = peers.by_runtime.get_mut(old)
        {
            ids.remove(&entity);
            if ids.is_empty() {
                peers.by_runtime.remove(old);
            }
        }
        peers
            .by_runtime
            .entry(runtime.to_owned())
            .or_default()
            .insert(entity);
        Ok(())
    }

    pub(super) fn has_local_account(&self, runtime: &str) -> Result<bool, RuntimeTransportError> {
        let peers = self
            .returning
            .read()
            .map_err(|_| RuntimeTransportError::Config("peer-admission-lock"))?;
        Ok(peers.by_runtime.get(runtime).is_some_and(|ids| {
            ids.iter().any(|id| {
                peers
                    .accounts
                    .values()
                    .any(|accounts| accounts.contains(id))
            })
        }))
    }
}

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
