# Runtime storage map

This is the TypeScript implementation map for `core/node/storage/`.
[WAL and recovery](../wal.md) defines the protocol.

## Current, WAL and snapshots

- **Current** is the working state of R, every local E replica and its A records
  at the last published height H. Reads of live state use these objects.
- **WAL** commits each Runtime frame, replay context, ordered outgoing messages
  and HEAD together before dispatch. The same database holds the latest
  materialized graph at M ≤ H. The separate `-storage-current` directory is
  updated afterwards and can be rebuilt. Its graph alone may lag H.
- **Snapshots** preserve verified bases at earlier heights. The first is due
  at height 1 and the next after 10,000 more frames by default. Materialization
  is due every 100 frames by default, or every frame for a new browser wallet.
  If replica evidence cannot share one graph, keep committing frames and defer
  the cut. A configured byte threshold can trigger an earlier snapshot and
  directory rotation.

## Reading a committed height h

Choose the newest verified base ≤ h among the retained snapshots and M.
Replay the ordered WAL through h without dispatching effects or moving H.
Restore the outbox as it stood at h, including messages acknowledged later.
Only a live restart resumes delivery.

By default history is unlimited. Publishing a snapshot does not discard
history. If the operator explicitly limits retention, keep the oldest retained
base and every frame and payload needed from that height through H.

## Code and regression tests

- `index.ts` writes the WAL and materialized graph, then publishes verified snapshots.
- `database/lifecycle.ts` copies snapshot rows and applies retention limits.
- `recovery/journal/replay.ts` selects a base and replays to the requested height.
- `wal/outbox-payload.ts` stores each outbox body once and an ordered index of references per frame.
- `history/` contains rebuildable read models.

In `core/__tests__/storage/durability/`, `browser-wallet-restore-cadence.test.ts`
compares every height with live commits across several snapshots.
`storage-real-crash-recovery.test.ts` kills the writer between commits and
publication, reopens without the current directory and checks historical reads.
