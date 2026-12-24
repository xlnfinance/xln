# J watcher

## Reads

The watcher queries Depository and EntityRegistry together for each confirmed
range on a chain. TypeScript shares the result across the active local seats.
Two additional filters cover watched token owners as senders and recipients.
A transfer matching both filters contributes one log. A page with no owner
watches makes no ERC-20 query. Providers serving different chains receive
separate requests. Only event hits need receipt sets. Headers for the page
boundaries and shared signing checkpoints are fetched in batches.

TRON is read the same way, up to the solidified head. Its nodes send one answer
per request and expose no receipt root, so the complete receipts of a block with
events must match its transactions and the list of logs, and no root proves them.

The default trusts one endpoint for log discovery. A self-operated execution
node is the simplest local setup. An explicit import can require more indexes.

```ts
const sources = {
  rpcs: [primary, second, third],
  rpcPolicy: { mode: 'quorum' as const, min: 2 },
};
```

Use one to four distinct URLs. Choose independently operated sources.
A peer votes only on the same chain and terminal hash. Exactly one set of
normalized logs must reach the chosen threshold. Two qualifying sets or no
qualifying set cause a retry. With one vote required, differing successful
responses block progress. The primary supplies live head, state and receipts.
This setting provides no primary failover. A changed primary must match the
configured first endpoint. Quorum checks cost one set of index queries per
provider per range. Shared accounts may share limits. On rate pressure the
TypeScript watcher reduces the window and waits before trying again.

`watcherReads: 'every-block'` in the same import reads the header and the
receipts of every block instead of trusting the list. It needs no quorum and
allows none. A TRON day is 28,800 blocks and about 87,000 requests, so use it
with an own node. The default is `'event-list'`.

The receipt root checks returned events at reported heights. Matching
omissions of entire event blocks are undetectable. The range is not a proof
of completeness. Provider quorum and Entity signer threshold are independent.

## Entity progress and subscriptions

The Runtime scan cursor is per stack. Only a committed Entity frame advances
its shared lastFinalizedJHeight. Local observations record the covered range
start, its end hash and sparse evidence. An isolated receipt cannot cover a
gap. A signer freezes one vote per round. Common candidates are event heights,
tips, the first successor of the base and of the last event, and heartbeat
checkpoints. Selection requires the same hash and event prefix at the selected
height from a weighted quorum. A split page can require a point read before
the next vote. A non-voting replica checks its complete local event prefix
and uses the verified certificate for an otherwise unknown empty boundary.

An empty replay inside a carried page cannot shorten it. When a page holds the
activation of this Entity's next board, the seats of that board vote for the
range that ends exactly at the activation. Disagreement from omitted events can
stall a frozen round until recovery.

The TypeScript RPC adapter exposes a live read-only inbox for any Entity id.

```ts
const inbox = adapter.followEntity?.(entityId);
const page = inbox?.drain();
inbox?.close();
```

Subscribe before polling. The inbox receives future observed pages on that
adapter, including both sides of disputes and public stack events. It grants
no signing authority and causes no history backfill. The latest 1024 undrained
entries are retained per reader. Check dropped after draining. Replayed
ranges may be delivered again. Use the chain, stack, block hash, transaction
hash and log position to identify a log. Observations precede Entity finality.

## Activation

The attestation body has changed. Mixed signer versions cannot form a reliable
round. Old persisted signed rounds and certificates are incompatible and must
fail closed. No migration, state deletion, deployment or contract change is
part of this patch. Coordinate activation separately and preserve recovery
access before any rollout.
