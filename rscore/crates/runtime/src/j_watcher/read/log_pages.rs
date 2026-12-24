//! One eth_getLogs covers as many blocks as the node allows. TS `receipt/log-pages.ts`.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::{panic, thread};

use super::types::{JWatcherError, JsonRpc, MAX_SAFE_INTEGER};

/// Bounds what one step asks of a node with a narrow limit.
pub(crate) const MAX_LOG_PAGES: usize = 64;
const CONCURRENT_READS: usize = 8;

/// One poll becomes one Runtime frame, so what it carries is bounded by blocks with events and not by its length. The
/// rest of the list is dropped with the step, and with it the end that a node with a silent limit may have cut off.
pub(super) const MAX_EVENT_BLOCKS_PER_STEP: usize = 256;

/// The answers in order up to the first failure, or up to what was asked for before `is_enough`. Nothing above a failure
/// counts, so it is not asked for.
pub(super) fn read_in_parallel<I: Sync, T: Send>(
    items: &[I],
    read: impl Fn(&I) -> Result<T, JWatcherError> + Sync,
    is_enough: impl Fn() -> bool + Sync,
) -> Result<Vec<Result<T, JWatcherError>>, JWatcherError> {
    let next = AtomicUsize::new(0);
    let failed_at = AtomicUsize::new(items.len());
    let work = || {
        let mut answers = Vec::new();
        loop {
            // Asked before an item is taken: every item that is taken below a failure is read, and none is left out.
            if is_enough() {
                return answers;
            }
            let index = next.fetch_add(1, Ordering::Relaxed);
            if index >= failed_at.load(Ordering::Acquire) {
                return answers;
            }
            let answer = read(&items[index]);
            if answer.is_err() {
                failed_at.fetch_min(index, Ordering::AcqRel);
            }
            answers.push((index, answer));
        }
    };
    let readers = CONCURRENT_READS.min(items.len());
    let mut answers = thread::scope(|scope| {
        let helpers = (1..readers)
            .map(|_| thread::Builder::new().spawn_scoped(scope, &work))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| JWatcherError::Rpc(error.to_string()))?;
        let mut answers = work();
        for helper in helpers {
            answers.extend(
                helper
                    .join()
                    .unwrap_or_else(|panic| panic::resume_unwind(panic)),
            );
        }
        Ok::<_, JWatcherError>(answers)
    })?;
    answers.sort_by_key(|(index, _)| *index);
    Ok(answers.into_iter().map(|(_, answer)| answer).collect())
}

/// The last of several pages may be twice as wide: only a wider page can show that a limit has gone.
fn split_pages(mut from: u64, to: u64, width: u64, count: usize) -> Vec<(u64, u64)> {
    let mut pages = Vec::new();
    while from <= to && pages.len() < count {
        let rest = to - from + 1;
        let is_last = !pages.is_empty() && (rest <= width * 2 || pages.len() == count - 1);
        let size = rest.min(if is_last { width * 2 } else { width });
        pages.push((from, from + size - 1));
        from += size;
    }
    pages
}

/// Reads blocks from `from` on in parallel pages, up to `to` or to the last block before a page that the node refused.
/// An error as the answer is a refusal of the width. It is halved at once, since the refusal took one round trip and the
/// pages below it are complete. Every other failure is an outage: nothing of the step counts and the caller waits.
/// No page is asked for once the pages hold more blocks with events than a step delivers.
pub(super) fn read_log_pages<T: Send>(
    rpc: &(impl JsonRpc + Sync),
    from: u64,
    to: u64,
    read_page: impl Fn(u64, u64) -> Result<T, JWatcherError> + Sync,
    event_blocks_of: impl Fn(&T) -> usize + Sync,
) -> Result<(u64, Vec<T>), JWatcherError> {
    let known = rpc.log_page_blocks();
    let mut width = known.map_or(MAX_SAFE_INTEGER, |known| known.load(Ordering::Relaxed));
    let learn = |blocks: u64| {
        if let Some(known) = known {
            known.store(blocks, Ordering::Relaxed);
        }
        blocks
    };
    let mut complete = Vec::new();
    let mut through = from - 1;
    // One page at a time finds the width that the node answers. The others then follow in parallel.
    let mut is_refusing = false;
    loop {
        let count = if is_refusing {
            1
        } else {
            MAX_LOG_PAGES - complete.len()
        };
        let pages = split_pages(through + 1, to, width, count);
        let already_read = complete.len();
        let mut refusal = None;
        let held: usize = complete.iter().map(&event_blocks_of).sum();
        let event_blocks = AtomicUsize::new(held);
        let read = |(first, last): &(u64, u64)| {
            let page = read_page(*first, *last)?;
            event_blocks.fetch_add(event_blocks_of(&page), Ordering::Relaxed);
            Ok(page)
        };
        let is_enough = || event_blocks.load(Ordering::Relaxed) > MAX_EVENT_BLOCKS_PER_STEP;
        let answers = read_in_parallel(&pages, read, is_enough)?;
        let is_whole = answers.len() == pages.len();
        for ((first, last), answer) in pages.iter().zip(answers) {
            match answer {
                Ok(page) => {
                    complete.push(page);
                    through = *last;
                }
                Err(JWatcherError::RpcRefused(reason)) => {
                    refusal = Some((last - first + 1, reason));
                    break;
                }
                Err(outage) => return Err(outage),
            }
        }
        let widest = pages.last().map_or(0, |(first, last)| last - first + 1);
        let mut is_stuck = false;
        match refusal {
            Some((1, reason)) if complete.is_empty() => {
                // Refusing a single block was never about the width: a throttle, or logs that this node does not keep.
                learn(MAX_SAFE_INTEGER);
                return Err(JWatcherError::RpcRefused(reason));
            }
            Some((blocks, _)) => {
                is_stuck = blocks == 1;
                if blocks <= width {
                    width = learn((blocks / 2).max(1));
                }
                is_refusing = complete.len() == already_read;
            }
            None => {
                if is_whole && widest > width {
                    width = learn(widest);
                }
                is_refusing = false;
            }
        }
        // A step without its last page is full: that page was the wider one.
        let held: usize = complete.iter().map(&event_blocks_of).sum();
        let is_full = held > MAX_EVENT_BLOCKS_PER_STEP;
        if is_stuck || is_full || through >= to || complete.len() >= MAX_LOG_PAGES - 1 {
            return Ok((through, complete));
        }
    }
}

/// The most blocks that one step reads from this node. Pressure halves this, and not a gap that no step could cover.
pub(super) fn max_log_step_blocks(rpc: &impl JsonRpc) -> u64 {
    rpc.log_page_blocks().map_or(MAX_SAFE_INTEGER, |width| {
        width
            .load(Ordering::Relaxed)
            .saturating_mul(MAX_LOG_PAGES as u64)
            .min(MAX_SAFE_INTEGER)
    })
}
