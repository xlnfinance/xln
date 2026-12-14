# Restore the headless USDC PoC session

The restore launcher owns separate user, Hub and MM processes and their
explicitly selected existing stores. It uses the canonical Runtime
checkpoint/WAL replay and committed outbox. Host locks and session reports
contain no financial recovery authority.

## Inputs

- Keep the three original private vaults under the preparation directory's
  `user/`, `hub/` and `mm/` directories. Missing vaults are rejected; restore
  never generates a replacement seed.
- Select each exact Runtime root from the retained operator invocation's
  `databasePath`, removing its final `/db`. The user invocation also records
  its Runtime root separately from its vault. Never select the newest attempt
  by timestamp or combine different preparation attempts implicitly.
- Each Runtime root must already exist inside its corresponding role directory
  and contain a committed WAL for the vault-derived Runtime identity.
- The selected `jurisdictions.json` must describe the same two USDC-only stacks
  as the stored Runtime: chain, contracts, deployment block, block time and
  token binding must agree. A new live RPC endpoint can be supplied through
  the existing trusted RPC binding mechanism without rewriting committed state.

## Start

Run from the repository root. Set `POC_HUB_STORE`, `POC_MM_STORE` and
`POC_USER_STORE` to the existing Runtime roots described above, then run:

```sh
bun run stand:status
bun run stand:run --reason poc-runtime-restore --timeout-ms 7200000 -- \
  bun jurisdictions/scripts/usdc-cross-j-preflight/operators/session/index.ts \
  --directory .logs/ts-usdc-cross-j-poc/public \
  --hub-store "$POC_HUB_STORE" \
  --mm-store "$POC_MM_STORE" \
  --user-store "$POC_USER_STORE"
```

The default gateway is `http://localhost:8080`; Hub/MM bind loopback ports
18081/18082. The gateway retains the existing read-only RPC allowlist. Load
RPC credentials through the protected environment as for the preflight guide;
the launcher does not forward a deployment private key to its children.

An explicitly managed external gateway can be selected with
`--external-gateway --api-base <loopback-http-origin>`. A leased local test stand
can also set `--api-base`, `--hub-port` and `--mm-port`; endpoint and role ports
must be distinct. This is an explicit connection choice, not an automatic
fallback after a failed gateway.

For a single Hub diagnosis, add `--hub-only` and set a short startup budget.
The launcher restores and locks the original Hub store and uses its managed
read-only gateway. It rejects an external gateway or an execution authority
in this mode. The MM and user store paths still identify the preparation, but
their databases and processes stay closed.

Set `POC_HEADER_BATCH_TIMING=1` when measuring a header stall. The managed
gateway records queue admission, cooldown, observed client cancellation,
upstream dispatch and completion in `gateway.log`. Each event uses a local
batch ID and chain ID. It excludes RPC credentials and request bodies.

Set `POC_RPC_READ_PACING=1` to pace reads. The gateway defaults to 500 ms
between header dispatches per upstream binding and 1000 ms between block-receipt
dispatches per history binding. `POC_RPC_HEADER_INTERVAL_MS` and
`POC_RPC_RECEIPT_INTERVAL_MS` set those intervals. Paced receipts use one
explicit read request to keep upstream retries in the watcher.

The session sets `XLN_J_WATCHER_RPC_RECEIPT_GATEWAY_11155111=1` and
`XLN_J_WATCHER_RPC_RECEIPT_GATEWAY_421614=1` for its Runtime processes.
Use [sessionWatcherEnv](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/session/config.ts)
for a separately launched Hosted server as well. A custom launcher must pass
both settings to Hosted, Hub and MM. An external PoC Gateway must implement
`xln_getReceiptBatch` on both `/rpc` and `/rpc2`. Its single parameter is
an ordered array of `{height, blockHash}` pairs from the first verified header
pass. The route selects the chain. Archive reads send one pair per request
with up to four requests in flight per watcher. Ethereum HyperRPC uses the
configured batch size. Never enable the internal method for a public RPC URL.

For a smaller EVM RPC watcher page, set
`XLN_J_WATCHER_RPC_MAX_BLOCKS_PER_POLL=31`. Append the chain ID to override
the page limit for one chain, for example
`XLN_J_WATCHER_RPC_MAX_BLOCKS_PER_POLL_421614=127`. Set
`XLN_J_WATCHER_RPC_HEADER_BATCH_CALLS=32` to split each header read into
sequential batches of at most 32 calls. A 127-block page and its predecessor
then require four batches per observation. Both complete header observations,
receipt authentication and finality checks still apply. The Runtime logs
completed authenticated ranges. Validator-local scan evidence can reach the
WAL before the Entity certifies a new financial cursor.

## What startup verifies

1. Kernel descriptor locks claim all selected Runtime roots. An active owner
   or an already-open canonical database causes a loud rejection. Lock files
   are never unlinked; process exit releases their kernel locks.
2. The existing WAL heads must be committed. Canonical replay then verifies
   each restored head, its Runtime/Entity identities, configuration and actual
   token registry before operator loops start.
3. Hub/MM use `--require-restore`; the user uses the same mandatory-restore
   option. Missing recovery state cannot become a fresh financial Runtime.
4. Once Hub binds its API, the launcher starts the remaining Runtimes.
   Their authenticated J catch-up overlaps. Hub delivery readiness and the
   Hub health and reserve checks remain required for the session.
5. MM completes its J catch-up and waits for the authenticated delivery
   routes for both configured Hub Entities. Then it starts the quote
   bootstrap and its progress watchdog.
6. User startup captures its restored proof before new events, catches up
   authenticated J observations, starts the canonical loop and reconnects
   authenticated relay transport.

Required reserves and market depth remain real readiness conditions. This
launcher does not fund a reserve or change operator credit/quote policy.
Use the separately authorized [operator-funding executor](usdc-poc-operator-funding.md)
before restoring these same stores to observe the new Hub reserves.

Public cold restore also requires archive state and receipts at the original
WAL frontier. The gateway uses the explicitly selected current RPC for chain
identity/headers and the protected archive for other reads. Header requests use
the canonical batch transport with backpressure; errors retain their
availability classification. `POC_RUNTIME_11155111_RPC` and
`POC_RUNTIME_421614_RPC` select the current/header roles explicitly.

Set `POC_ARBITRUM_SECONDARY_HEADER_RPC=https://sepolia-rollup.arbitrum.io/rpc`
to share Arbitrum Sepolia header reads by explicit block number between that
endpoint and a distinct `POC_RUNTIME_421614_RPC`. The gateway verifies both
chain IDs and the hash at a common height before starting. It alternates
header-only batches whose heights are all below that verified block between
the two endpoints. Any batch containing a height at or above the verified
block goes to the primary, which also reports the live head. The historical
cutoff stays fixed for the gateway session. The endpoints have independent
queues and rate-limit cooldowns. Set `POC_RPC_READ_PACING=1` to pace each
endpoint. The watcher handles unavailable responses through its existing
retry policy. Named block tags, full blocks, archive reads and transaction
submissions use their existing bindings. Set the secondary endpoint in the
gateway environment when using an external gateway.

For the measured Arbitrum HyperSync configuration, set
`POC_HYPERSYNC_ARBITRUM_HEADERS=1` and
`XLN_J_WATCHER_RPC_MAX_BLOCKS_PER_POLL_421614=1023` in the launch environment.
Supply `POC_HYPERSYNC_TOKEN` to the gateway from the protected environment.
The session enables complete range reads on the Arbitrum watcher and starts
the managed gateway with the same selection. When using an external gateway,
set the HyperSync flag on both the session and the gateway, and supply the
token only to the gateway.

The gateway reads each observation from HyperSync as a contiguous paginated
range and spaces page requests by 4.5 s for the shared testnet quota. The
gateway allows 45 s for an admitted range. Runtime allows up to 60 s for
the gateway request including queue time. The watcher validates both fresh
observations through the existing header and receipt verifier. Current chain
identity and finality use the configured current RPC. Archive receipts and historical
`eth_getProof` retain the protected history binding. An unavailable range
uses the watcher's existing availability handling. The selected range source
does not fall back to another provider.

To use HyperRPC for Ethereum receipt catch-up, set
`POC_HYPERRPC_ETHEREUM_RECEIPT_BATCH_CALLS=32` and
`XLN_J_WATCHER_RPC_MAX_BLOCKS_PER_POLL_11155111=31`. Load
`POC_HYPERRPC_11155111_RPC` from the protected environment into the gateway.
For an external gateway, set the batch size on both the launcher and the
gateway. The gateway spaces HyperRPC requests by 12.5 s for the existing
five-request-per-minute quota. Each request covers up to 32 receipt-bearing
blocks. Runtime allows up to 60 s for the gateway request including queue
time. The watcher verifies the complete receipt set per block and
reads fresh headers after the receipt work. Historical proofs and Arbitrum
receipts retain the archive binding.

`--startup-timeout-ms 600000` selects a ten-minute startup budget for a long
catch-up. The default is 60,000 ms. The launcher accepts safe integer
budgets of at least 60,000 ms per operator readiness wait. The stalled
drain guard and authenticated history checks remain active throughout.

The [original stand attempt](../../.scratch/ts-usdc-cross-j-poc/issues/12-public-rpc-capacity-and-funded-catchup.md#original-november-17-stand)
used `--operators-only` with the managed read-only gateway and
`--startup-timeout-ms 21600000` to give each operator up to six hours.
Its outer lease covered gateway and Hub API startup, readiness waits and
shutdown. It used the existing Hub and MM stores and kept the user database
closed.

## Observation and shutdown

The launcher prints `USDC_SESSION_DIRECTORY` and, after all roles are ready,
`USDC_SESSION_READY`. Its private `sessions/restore-*` directory contains a
fixed invocation catalog, per-role replay proofs and process logs. These are
retained startup observations; use process/HTTP health for current liveness.
They are never read as replacement financial state during recovery.

From the repository root, point the progress command at a job directory
containing `launcher.log`, the `restore-*` directory printed by the session,
or the `journey-*` directory printed by supervised execution.

```sh
bun jurisdictions/scripts/usdc-cross-j-preflight/operators/session/progress.ts "$POC_SESSION_DIRECTORY"
bun jurisdictions/scripts/usdc-cross-j-preflight/operators/session/progress.ts "$POC_SESSION_DIRECTORY" --watch
```

The command reads local logs and startup proofs. It shows the last recorded
phase for Hub, MM and user. Per chain it shows authenticated and committed
cursors and blocks remaining to the captured startup target when present.
The WAL frame is the one restored at startup. The authenticated height can
advance ahead of durable scan progress.

With `POC_HEADER_BATCH_TIMING=1` at launch, the command shows the latest
available queue wait and upstream read time for header batches, HyperRPC
receipts and HyperSync ranges. A supervised journey also shows the authority
deadline and the last known state of each transaction slot. A gateway response
records acceptance by the RPC. Confirmed and reverted states come from receipt
reconciliation. The monitor makes no RPC requests.

`--watch` refreshes every 10 seconds. Press Ctrl+C to stop watching. Managed
jobs and supervised journeys also stop watching after recording `exit-status`.

SIGTERM/SIGINT stops the owned Runtimes before the managed gateway and releases
store ownership after the children exit. Watcher shutdown aborts active reads
and removes cancelled gateway requests from the queue. The Runtime waits for
the stopped poll and the active frame before closing storage. If Hub or MM
stops while J catch-up is still fencing delivery, recovery resumes from the
committed WAL prefix and republishes its outbox. Submission and receipt reads
have their own lifecycle. An unexpected child exit stops the session.
If the supervisor is killed, the parent-liveness mechanism stops Hub, MM, user
and gateway. An external supervisor retains ownership of its gateway.

## Verification and scope

The [retained local evidence](../evidence/ts-usdc-cross-j-poc/local-evidence.md#funded-runtime-restorejson)
binds the tested source hashes, per-role replay proofs, three session starts,
identified chain observations and verification results. The owning scenario
passes 33 assertions; the related suite passes 69 tests and the existing
financial recovery matrix passes three cases with eight restores. The full
check and deployment TypeScript validation pass on the dirty local candidate.

The [funded restore scenario](../../core/__tests__/market/startup/usdc-funded-restore.test.ts)
uses two private Anvil chains with the selected public chain IDs. It funds a
user through real approval/E2R/R2C, crashes operators with live Pulls, compares
the user's exact restored roots, Account heads/Hankos and outbox digest, and
checks unchanged on-chain nonces and token/reserve balances across restarts.
Balance observations identify a chain height/hash and include the user's native
balance and wallet nonce, so a repeated failed transaction cannot hide behind
unchanged contract balances.
It also exercises a protected gateway with relocated RPC bindings, concurrent
owners, missing/foreign vaults, missing state and incompatible contract config.

For a financial campaign, use `--operators-only --authority-file <approved-file>`
and let the [financial CLI](usdc-poc-execution.md) exclusively own the existing
user store. This mode restores Hub/MM and starts the explicitly authorized
gateway. Stop the old Hub/MM session before replacing its relay; do not hot-swap
the relay underneath active operators. `--external-gateway` remains available
for a separately supervised gateway.

The default gateway stays read-only and will reject a restored effect requiring
submission. Such a failure is not permission to discard the effect or replace
the Runtime. The finite normal-flow authority implemented in ticket 08 is not
public spending approval. The capital packet, actual operator funding and full
journey/recovery preparation remain tickets 10, 11 and 05 respectively.

## Shared historical receipts

A managed Gateway starts one private Bun child. Only that child opens
`<directory>/watcher-receipts/receipts.level`. The two Sepolia networks
share the process and have separate compressed payload budgets of 512 MiB
and 32 MiB respectively. Set `POC_RECEIPT_CACHE_DIR` to choose another
dedicated parent directory on local SSD outside all Runtime stores. To run
the managed control with sharing and storage disabled, set
`POC_RECEIPT_CACHE=0`. Keep the same watcher and provider settings.
The cache is disposable. Stop the owning Gateway before moving its directory.

For an external Gateway or a separately launched Hosted process, call
[receiptSession](../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/access.ts)
once in the parent launcher. Pass its `gateway` environment to the Gateway
and the external session supervisor. Pass only `watcher('user')` alongside
`sessionWatcherEnv()` to Hosted. The supervisor selects `watcher('hub')`
and `watcher('mm')` for the operators. A standalone Gateway with no cache
directory serves the uncached transport. Keep all three random tokens
out of logs, the cache child and the other roles' environments. Redact
`x-xln-watcher` and settlement IDs in any HTTP tracing.

Each authenticated range has a fresh random scope. The Gateway returns
`[orderedSets, confirmationIds]` on the scoped receipt method. The watcher
uses `xln_settleReceipts` on the same route and scope to confirm or cancel
the retained responses. Both header passes and proof checks run on hits.
Polling also checks the expected parent. Recovery links all pages and
checks the supplied tip before confirmation. An acknowledgement counts
accepted and skipped IDs. Only the child's write result establishes
storage. A lost acknowledgement is logged without retry. Cache integrity
errors fail the observation. A process outage leaves paced reads available.

The trial defaults are 64 MiB retained JSON including queued payloads,
4,096 live IDs, 180 s lifetime and 96 outstanding writes. The Gateway
accepts `POC_RECEIPT_PENDING_BYTES`, `POC_RECEIPT_PENDING_IDS` (up to 4,096),
`POC_RECEIPT_PENDING_MS` and `POC_RECEIPT_WRITE_LIMIT`. Exhaustion skips
the store immediately. Disk entries have no TTL. The child serializes
reads with mutations, checks lengths and digests, and evicts whole sets
in ascending height order within each network.

In `gateway.log`, count `USDC_RECEIPT_CACHE` events by network. Join
`read` and `shared` consumers to each `upstream` dispatch by request number.
Count one dispatch per HTTP attempt and one method per block. Control
dispatches have no shared request numbers. Separate `accepted`, `completed`,
`skipped` and `writeFailed`. The `USDC_RECEIPT_CACHE_IPC` events report
disk lookup outcomes, durations including queue time, evictions, payload
bytes, file sizes, allocated space, peak RSS and child generations.
The operation timeout is 3 s, startup allows 15 s, and the Gateway makes
three restart attempts over its lifetime after delays of 100, 200 and
400 ms. An exhausted Gateway continues serving RPC and relay traffic.
