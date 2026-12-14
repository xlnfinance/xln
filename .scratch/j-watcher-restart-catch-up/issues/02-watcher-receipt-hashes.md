# 02: Carry the expected block hash from watcher to Gateway

Type: implementation
Category: enhancement
Completed: yes
Status: ready-for-agent
Blocked by: 01

## What to build

Implement the [watcher hash decision](../spec.md#watcher-supplied-block-hashes)
on Ethereum Sepolia and Arbitrum Sepolia. Give the Gateway the exact block
identity the watcher observed before requesting receipts. This ticket
exercises the full request path with the existing providers. [Ticket 03](03-shared-receipt-cache.md)
adds storage and confirmation.

Carry ordered `{height, blockHash}` pairs from the
[reader](../../../core/jurisdiction/adapter/receipt/reader.ts#L407-L422) through
the [internal watcher request](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range.ts#L81-L102)
for both single-block reads and batches.

Select the internal watcher interface independently of provider batching.
Update the [session profile](../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/session/config.ts#L7-L19),
[watcher read scope](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-read-scope.ts#L54-L76)
and [Gateway dispatch](../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway.ts#L209-L255)
together. The Gateway derives the network from the bound route and translates
the request to the configured provider format.

| Watcher route | Upstream receipt reads |
|---|---|
| Ethereum Sepolia `/rpc` | HyperRPC batches when configured, otherwise individual archive calls |
| Arbitrum Sepolia `/rpc2` | Individual archive calls, including when HyperSync supplies headers |

## Acceptance criteria

- [x] Trace the first verified header hashes through the real Gateway for
      Hosted, Hub and MM on both networks. Cover [ordinary polling](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-ingress.ts#L145-L157)
      and [dispute reference recovery](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-poll.ts#L223-L240).
      Include one block, a sparse batch and a range with no matching bloom.
      Require zero additional upstream header lookups.
- [x] Reject malformed or missing hashes and invalid height ordering on the
      internal interface. Never associate receipts for a different block with
      the expected hash. Preserve ordered results and fail on missing items.
- [x] Exercise both Ethereum configurations and the Arbitrum archive.
      Preserve [provider pacing, queues and deadlines](../../../docs/runtime/usdc-poc-session.md#L144-L164)
      and the [limit of four concurrent scalar reads](../../../core/jurisdiction/adapter/receipt/reader.ts#L417-L423).
      Setting `maxBlocks=1` in the [sequential batch path](../../../core/jurisdiction/adapter/receipt/reader.ts#L420-L423)
      would serialize them. Keep public RPC, [contract attachment](../../../core/jurisdiction/adapter/rpc/rpc-contract-attachment.ts#L40),
      [debt provenance](../../../core/jurisdiction/adapter/rpc/state-anchor/rpc-debt-provenance.ts#L110)
      and native TRON unchanged.
- [x] Trace a 429, a transport timeout, cancellation and a malformed reply
      through the [Gateway error mapping](../../../jurisdictions/scripts/usdc-cross-j-preflight/provider.ts#L13-L29)
      and [watcher client](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range.ts#L16-L49).
      Preserve the [typed transport failure](../../../core/jurisdiction/adapter/kernel/failure.ts#L11-L21)
      for a local timeout before it becomes a generic `-32000`. That code
      alone cannot authorize a retry. Verify [bounded backoff and window reduction](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-controller.ts#L170-L197)
      for transient failures. Cancel queued work before dispatch. Keep
      invalid proofs and finalized anchor mismatches fatal.
- [x] Extend the [receipt proof test](../../../core/__tests__/jurisdiction/watchers/j-watcher-receipt-root.test.ts#L367-L396).
      Verify identical authenticated logs and proofs, two fresh header passes,
      and no cursor advance on a failed check or a reorg. Record focused
      checks and upstream method counts.

## Evidence

All five criteria passed. Ticket 03 can use the verified block identities.
This change adds no cache, sharing, confirmation, IPC or durable state.

| Final check | Passed | Assertions | Time |
|---|---:|---:|---:|
| Gateway integration and failures | 3/3 | 124 | 31.32 s |
| Watcher, proof, RPC, TRON, debt and preflight suites | 156/156 | 4,262 | 4.95 s |
| Backlog drain, pressure, stop and late history | 4/4 | 105 | 75.44 s |
| Local external Gateway session restore and interrupted funding | 3/3 | 130 | 334.70 s |
| Total | 166/166 | 4,621 | |

`bun run check` passed 3/3 short and 38/38 source gates, including
`frozen-core:check`, runtime types, contract invariants and all ten soundcheck
checks. `git diff --check` passed. The stand slot was free after verification.
An extra TypeScript comparison including normally excluded tests and scripts
found the same eight diagnostics before and after the patch. They cover
existing test types in the proposal fixture and two watcher suites plus
two imports of `evidence.cjs` without declarations. The comparison used
the same working tree dependencies and replaced only ticket files with
their HEAD contents in memory.

### Local Gateway and proof checks

The initial sparse Anvil regression received `[1, 3]` instead of the two
expected pairs. The [reader](../../../core/jurisdiction/adapter/receipt/reader.ts#L407-L422)
now sends the authenticated header identities in range order. Both polling
and active dispute recovery use the same watcher read scope. The session
selects the internal transport for both routes. Only the Ethereum provider
configuration selects HyperRPC batching. See the [launcher settings](../../../docs/runtime/usdc-poc-session.md#L67-L76).

The [two-chain test](../../../core/__tests__/network/jurisdiction/usdc/usdc-watcher-gateway.test.ts)
starts the Gateway as a separate process with two Anvil upstreams. On each
chain, contract attachment used one ordinary receipt call. With a certified
storage anchor and a test account referencing an active dispute, the first
poll requested one recovery block and five separate token transfer blocks
through the internal method. Six receipt RPCs reached the archive. Peak
concurrency was four on each route.

| Independent range check per chain | Header RPCs | Receipt RPCs | Extra hash lookups |
|---|---:|---:|---:|
| Nine blocks, five matching blooms | 10 + 10 | 5 | 0 |
| Same blocks, no matching bloom | 10 + 10 | 0 | 0 |

Both observations include the parent. The full range, including five logs
and their receipt proofs, matched the direct RPC read. A changed cumulative
gas value with the right block hash failed `J_RECEIPT_ROOT_MISMATCH`.
An Ethereum tip replacement between passes and an Arbitrum 429 both left the
scan, cursor and pending Runtime inputs unchanged. The next poll waited for
the cooldown and scanned half the attempted range. When one of the first
four reads failed, the other three drained and the fifth was never sent.

The [transport test](../../../core/__tests__/network/jurisdiction/usdc/usdc-watcher-transport.test.ts)
uses a loopback TLS proxy forwarding real Anvil data. Ten invalid requests
produced zero upstream reads. A sparse pair used one HyperRPC HTTP request
with two `eth_getBlockReceipts` calls. Reversed replies retained request
order. Three cancelled requests queued behind pacing produced zero dispatches.
The next live request respected the 12.5 s pacer and failed on an omitted
result. The paced archive rejected a conflicting block, duplicate or missing
items, malformed results, a result plus an error, and generic `-32000` with
timeout text. HTTP 429 and a real 10 s timeout reached the watcher as
`RpcTransportUnavailableError`. Active cancellation disconnected upstream.
The provider's own `TIMEOUT` maps to 504 before serialization. Existing
vectors still reject invalid proofs and finalized parent or tip changes.

The original backlog fixture stalled before receipt dispatch. It tried to
drain with zero local Entities, which [polling skips](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-poll.ts#L182-L186).
The [fixture](../../../core/__tests__/jurisdiction/watchers/j-watcher-backlog-drain.test.ts#L50-L73)
now commits the actual Anvil registration proof through the production
reader and decoder before numbered import. It preserves the starting cursor,
all backlog assertions and individual deadlines.

### Public read-only trace, 2026-12-13

Branch `testnets_deploy`, base `66ab63da35948488a2f7ebcc3783c8c8dc542d5d`,
dirty PoC candidate digest `50270c9b7248f34465b195127e3691567bae1018eba3c8ea206fd1bd2b30ef2d`.
The [archived trace](../../../docs/evidence/j-watcher-restart-catch-up/receipt-reuse.md#local-report-archive) `watcher-receipt-hashes.json`
contains the first authenticated page for each role and chain, both header
digests and every requested pair grouped by transport ID. Each pair matched
the preceding header observation at its height. The complete second header
observation matched the first, including the parent. Each outgoing receipt
request contained only `eth_getBlockReceipts` calls in the requested order.

| Runtime | Chain | First authenticated range | Headers per pass | Receipt calls | Receipt HTTP |
|---|---:|---|---:|---:|---:|
| Hosted | 11155111 | 12296055–12296086 | 33 | 32 | 2 |
| Hub | 11155111 | 12296951–12296982 | 33 | 30 | 2 |
| MM | 11155111 | 12296040–12296071 | 33 | 32 | 2 |
| Hosted | 421614 | 336048696–336049207 | 513 | 7 | 7 |
| Hub | 421614 | 336086264–336086775 | 513 | 5 | 5 |
| MM | 421614 | 336048102–336048613 | 513 | 10 | 10 |

These pages used 116 calls in 28 successful requests. All six ranges, both
header digests per range and all 116 pairs matched the earlier probe before
moving the [handler](../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/watcher-receipts.ts)
into the Gateway directory. The move restored the ten-file folder limit.

Including work on later pages, the final probe dispatched 176 watcher calls
in 65 requests, with zero additional header or other RPC calls. Of those,
64 requests returned HTTP 200. One later MM archive read at Arbitrum
height 336049883 ended with a transport error at shutdown, 37 ms after the
sixth first page completed. It is excluded from the first-page counts.
The other seven block receipt calls were six ordinary attachment reads
and one preflight read.
Ethereum used header batches of 16 and HyperRPC batches of up to 24.
The minimum observed HyperRPC dispatch interval was 12,501 ms. Arbitrum
used HyperSync headers and individual archive receipts. The launch used
`sessionWatcherEnv()` for the Hosted server and both operator processes.
Both execution authority checks were negative. Zero public submissions.
All five children exited with code 0.

The original source directory no longer matched the [ticket 01 input digests](../../../docs/evidence/j-watcher-restart-catch-up/readme.md).
The probe used independent copies of its retained inspection stores. Replay
matched all six original profiles, including signer positions, certified
cursors and saved scans, at Runtime heights 166 (Hosted), 186 (Hub) and
208 (MM). A timing comparison still requires a verified immutable input
cut. This probe stopped after six first pages and measured no cache speedup.

### Verification commands

Run each stand command only after a free `bun run stand:status`. Local
funding and transfer tests use fixture accounts on isolated Anvil chains.

```sh
t=core/__tests__/jurisdiction
u=core/__tests__/network/jurisdiction/usdc
m=core/__tests__/market/startup

bun run stand:status
bun run stand:run --reason watcher-02-faults --timeout-ms 180000 -- bun test \
  "$u/usdc-watcher-gateway.test.ts" "$u/usdc-watcher-transport.test.ts"

bun run stand:status
bun run stand:run --reason watcher-02-core --timeout-ms 180000 -- bun test \
  "$t/watchers/j-watcher-receipt-root.test.ts" "$t/watchers/j-watcher-receipt-batching.test.ts" \
  "$t/rpc/dispute-recovery-controller.test.ts" "$t/rpc/dispute-recovery.test.ts" \
  "$t/watchers/j-watcher-poll-policy.test.ts" "$t/rpc/rpc-batch-timeout.test.ts" \
  "$t/rpc/rpc-throttle-classification.test.ts" "$t/adapter/jadapter-watcher-ingress.test.ts" \
  "$t/adapter/tron/tron-finality.test.ts" "$t/adapter/state-anchor/out-debt-storage-anchor.test.ts" \
  "$u/usdc-cross-j-preflight.test.ts" "$u/usdc-gateway-shutdown.test.ts"

bun run stand:status
bun run stand:run --reason watcher-02-drain --timeout-ms 360000 -- bun test \
  "$t/watchers/j-watcher-backlog-drain.test.ts"

bun run stand:status
bun run stand:run --reason watcher-02-restore-final --timeout-ms 690000 -- bun test \
  "$m/usdc-funded-restore.test.ts" "$m/usdc-operator-funding.test.ts"
```

The public probe used host-local ticket 01 inputs and private configuration.
The following records the exact run. Use a fresh trial directory and verify
its input profiles before a repeat. The completed directory contains the
post-run databases.

```sh
d=/private/tmp/xln-jwatch-02.jmqWgxXo
bun --no-env-file "$d/prepare.mts" trial-4
bun run stand:status
bun run stand:run --reason watcher-02-replay --timeout-ms 180000 -- \
  bun --no-env-file "$d/replay.mts" trial-4
bun run stand:status
bun run stand:run --reason watcher-02-readonly --timeout-ms 180000 -- \
  bun --no-env-file "$d/trial-4/probe.mts"
bun --no-env-file "$d/first.mts" trial-4
bun --no-env-file "$d/analyze.mts" trial-4
bun --no-env-file "$d/methods.mts" trial-4
```

An earlier local funding run correctly stopped on
`USDC_EXECUTION_AUTHORITY_CANDIDATE_CHANGED` after a test file changed.
Both subsequent runs passed against stable inputs. The first aggregate
run hit sandbox restrictions on `ps` and GPG in the advisor test's temporary
repository. The complete rerun allowed process inspection and disabled
commit signing in the command environment for that fixture. It left the
XLN index, Git settings and HEAD unchanged.

```sh
bun run check:folder-width
bun --no-env-file "$d/compare-types.mts"
bun run stand:status
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false bun run check
git diff --check
bun --no-env-file "$d/verify-ticket.mts"
bun run stand:status
```
