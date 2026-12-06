# XLN mainnet operations runbook

The deployment authority and custody procedure are in [deployment.md](deployment.md).
Keep public testnet reset tooling away from funded networks.

## 1. Preflight and activation

Use the Bun version pinned in [package.json](../../package.json) in the checkout and in each
service environment. Run the status and source checks before starting release verification.
Record the Bun binary hash and verify the version from the actual service PATH with the
first command below. Preserve its checkpoint and WAL before a controlled restart.
Compare old and new process ownership, exit logs and recovered financial state.
[Pinned-runtime recovery drill](../evidence/pinned-bun-startup-20261017/readme.md)
[Public testnet pinned-runtime rollout](../evidence/public-pinned-runtime-20261017/readme.md)

```bash
bun --version
bun run stand:status
bun run frozen-core:check
bun run check
```

If the stand is occupied, wait for its owner to finish. A frozen-core mismatch stops the release.
Follow the [mainnet acceptance gate](../mainnet-acceptance-gate.md) and
[binary evidence-coverage gate](../improvement-loop.md) on the same clean, immutable candidate.
Collect financial and recovery evidence for Pay, same-j Swap, Cross-swap and Lending on EVM and
native TRON, owning browser checks for both wallets, the soak and the topology-specific rollback
rehearsal. Local drills and public testnet receipts confer zero real-funds activation authority.

Use the release and mainnet verification lanes on the authorized release stand, after preflight.

```bash
bun run gate:release
bun run gate:mainnet
```

### Keys and contracts

- Keep owner deployment/governance signing in the cold wallet. The owner verifies the unsigned EVM
  and TRON packets and signs locally. Bind each mined dependency before preparing the next packet.
  Mainnet funds transfers for deployment, funding or recovery need the applicable owner's approval.
- Provision separate hot Runtime/service identities and a dedicated watchtower signer. Protect each
  with service-specific credentials, restrictive file permissions and access limited to the owner
  process. Keep the watchtower's fee reserve separate from hub liquidity. Maintain encrypted backups
  in a separate failure domain. Keep seeds, private keys, bearer tokens and raw WAL out of release
  evidence, shell arguments and logs.
- Resolve chain IDs and expected addresses via `getAvailableJurisdictions()` in
  [the canonical loader](../../core/jurisdiction/adapter/kernel/config.ts). Independently verify the
  live network, finalized receipts and deployed runtime bytecode at those addresses, including
  linked libraries and constructor-patched immutables. Compare hashes against the reviewed
  per-network deployment packet and compare the staged ABI, event topics and selectors against the
  reviewed artifacts. The [artifact drift check](../../core/scripts/checks/contracts/check-contract-artifact-drift.ts)
  in the source gate covers local regeneration. RPC verification covers what is deployed. Stop on
  any address, chain, code, ABI or signer mismatch.
- The owner approves the exact artifact/configuration digests before switching traffic. Until the
  state-preserving rollout and custody controls in [deployment.md](deployment.md) are in place,
  keep the candidate inactive.

## 2. Hub and watchtower operations

### Orchestrator and hub

Use the local entry point at `http://localhost:8080`. Probe `GET /api/health` for `coreOk`,
`systemOk`, `degraded`, storage and hub mesh. Inspect `GET /api/metrics` from loopback for
per-child and disk metrics. Public requests receive redacted projections. An HTTP 200 alone
does not establish readiness. Check exact child identities, relay presence, storage health and
the intended chain's finalized cursor before reopening financial traffic.

```bash
bun run prod:health --url=http://localhost:8080 --operator-token-file="$OPERATOR_TOKEN_FILE"
```

Set the shell variable to the path of the existing owner-only capability file. The client also reads
`XLN_PROD_HEALTH_OPERATOR_TOKEN_FILE`. It sends that capability only to the operator surfaces,
requires HTTPS beyond loopback and rejects authenticated redirects. Keep auth failures visible.
See [the health client](../../core/scripts/operations/production/prod-health-smoke.ts).

Keep the existing PM2 `xln-server` supervisor's `--no-treekill` and `--kill-timeout 60000`
settings from [the platform launcher](../../scripts/deployment/deploy-platform.sh). The
[orchestrator](../../core/node/orchestrator/orchestrator.ts) quiesces and stops its managed children.
When a peer violates transport rules, close that session and confirm the hub is still serving its
healthy peers. For an unhealthy hub, preserve its first error, exact process identity and writer
paths. Let the orchestrator manage its children. Follow the [reject policy](../reject-policy.md).
[Supervised shutdown and parent-crash drill](../evidence/pm2-runtime-shutdown-20261017/readme.md)

| Alert condition                                                               | Check                                                                             |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `xln_core_ok` is 0 for 2 minutes or `xln_system_ok` is 0 for 5 minutes        | Compare local and public readiness. Identify the failing dependency.              |
| `xln_child_online` is 0 for 2 minutes or `xln_hub_mesh_ok` is 0 for 5 minutes | Identify the affected child or peer and compare restart counters and relay links. |
| `xln_storage_ok` is 0 or `xln_disk_free_bytes` falls below 10 GiB             | Preserve stores and logs. Escalate to the storage owner.                          |
| `xln_storage_scan_truncated` is 1                                             | Treat tracked byte rates as incomplete. Check host filesystem capacity directly.  |
| `xln_process_rss_bytes` grows by more than 25% in 30 minutes                  | Warn and correlate growth with process identity, traffic and storage activity.    |

These operational thresholds use the [Prometheus projection](../../core/node/orchestrator/prometheus.ts).

### Triage

On the orchestrator host, set the shell variable `INCIDENT_DIR` to a private existing directory.
Capture loopback health and metrics, inspect child health and compare it with the PM2 supervisor.
Read the per-child restart count and last error before restarting a service.

```bash
curl -fsS -o "$INCIDENT_DIR/health.json" http://localhost:8080/api/health
curl -fsS -o "$INCIDENT_DIR/metrics.prom" http://localhost:8080/api/metrics
jq '.process.children[] | {role, name, online, pid, restartCount, lastErrorLine}' "$INCIDENT_DIR/health.json"
jq '{disk, tracked: .storage.tracked}' "$INCIDENT_DIR/health.json"
pm2 status
pm2 logs xln-server --lines 200 --nostream
bun run debug:disk
```

Test runners clean old generated artifacts by default before new runs.
Use `XLN_KEEP_TEST_ARTIFACTS=1` when preserving traces, videos or logs deliberately.
`XLN_TEST_WORKSPACE_MAX_BYTES` sets the generated test artifact budget and defaults to 50 GiB.
[Test artifact cleanup](../../core/scripts/e2e/harness/test-artifact-cleanup.ts)

### Standalone watchtower

The [standalone CLI](../../core/node/watchtower/standalone-server.ts) defaults to port 9100 and binds
all interfaces unless configured. For an owner-approved topology, pre-provision the service key
through `XLN_WATCHTOWER_PRIVATE_KEY`, bind to loopback and expose only the intended ingress.
The existing [testnet launcher](../../scripts/operations/start-watchtower.sh) enables the
last-resort sweep by default and can generate a key or take over the configured port.

Run each command in its own service environment, with different process identities, ports,
credentials and LevelDB paths. Set the shell variables below to separate, service-owned
appointment DB paths.
Keep `XLN_PUSH_ENABLE` off for last-resort and `XLN_WATCHTOWER_ENABLE_LAST_RESORT` off for wake.
Set a separate `XLN_PUSH_DB_PATH` for the wake service's registrations, and configure
`XLN_PUSH_WEBHOOK_URL` and, where required, `XLN_PUSH_WEBHOOK_TOKEN` for actual delivery.
Without a webhook the console sender logs only. The wake process needs no funded last-resort key.
The current binary exposes its backup routes in either role. Restrict ingress by service role.

```bash
bun core/node/watchtower/standalone-server.ts --host 127.0.0.1 --port 9100 --db "$TOWER_DB" --enable-last-resort-agent
bun core/node/watchtower/standalone-server.ts --host 127.0.0.1 --port 9101 --db "$PUSH_TOWER_DB" --enable-push-wake
```

- Probe each owner directly with `GET /healthz` or `GET /api/tower/healthz`. Require HTTP 200,
  `ok: true`, the expected `towerId` and `signerAddress`, the expected enablement of `sweep`
  and `pushWake`, and plausible persisted `stats`. HTTP 503 means the last-resort sweep or
  the push-wake sweep is unhealthy. Inspect both fields to identify the failure.
  Disabled sweeps report healthy, so verify mode explicitly. Use the
  [HTTP handlers](../../core/node/watchtower/http.ts) and [sweep health logic](../../core/node/watchtower/sweep-health.ts).
- A wake ingress uses `PUT /api/push/register` and `POST /api/push/unregister`. A disabled wake
  service rejects these routes with HTTP 404 and `WATCHTOWER_PUSH_WAKE_DISABLED`.
- Backup clients upload signed encrypted appointments with `PUT /api/tower/appointment`,
  read the latest receipt with `GET /api/tower/receipt/<lookup-key>` and retrieve the encrypted
  backup with `POST /api/tower/restore`. Use the client-generated lookup key and verify the
  signed receipt before counting the backup as available.
- Keep `XLN_WATCHTOWER_OPERATOR_API` disabled for normal reachability probes. For an authorized
  investigation on private ingress, `--enable-operator-api` enables `GET /api/watchtower/actions/<lookup-key>`
  and `POST /api/watchtower/sweep`. Binding to loopback bypasses both public-bind startup guards,
  `WATCHTOWER_PRIVATE_KEY_REQUIRED_FOR_PUBLIC_BIND` and
  `WATCHTOWER_OPERATOR_TOKEN_REQUIRED_FOR_PUBLIC_BIND`. If the operator API is enabled with no
  operator token, the sweep accepts unauthenticated requests that reach that listener.
  Confirm that the owning process receives the approved `XLN_WATCHTOWER_PRIVATE_KEY` and a
  nonempty `XLN_WATCHTOWER_OPERATOR_TOKEN` from its service credential source. Check the
  signer address against the approved identity without printing either credential.
  Before use, check that the local health response shows `operatorApi.enabled == true`
  and `operatorApi.auth == "bearer"`. The POST can sign and broadcast through the same
  serialized lane as the scheduled sweep. Keep the operator routes off public ingress.
- Set `XLN_WATCHTOWER_ALLOWED_RPC_URLS` to the explicit comma-separated RPC allowlist for the
  approved chain. Native TRON last-resort uses the [canonical signer](../../core/node/watchtower/submission-support.ts).
  Set its full and solidity hosts with `XLN_WATCHTOWER_TRON_FULL_HOST` and
  `XLN_WATCHTOWER_TRON_SOLIDITY_HOST` when needed. Check both network identity and finalized head.
- Last-resort RPC read/send/receipt waits default to 10/35/15 seconds in
  [the sweep](../../core/node/watchtower/action.ts). The sweep runs serially. Three consecutive
  whole-sweep failures make health return 503. Partial failures surface as item errors.
  Treat repeated timeouts as an operator circuit-breaker trigger. Stop taking new protection
  commitments on the affected service and escalate by earliest dispute deadline. Keep independent
  defense running. No automatic RPC failover is implied by the health response. Check chain
  events and signer nonce or TRON transaction expiry before replacing any ambiguous broadcast.

## 3. Dispute windows and correlated breach reserves

Let T be the on-chain dispute deadline. The deployed-call contract to verify is
`watchtowerCounterDispute` in [Depository.sol](../../jurisdictions/solidity/Depository.sol)
with selection enforced by [Court.sol](../../jurisdictions/solidity/Court.sol).

1. **Call #1, before T.** In the authorized last-resort window, a valid winning proof must land
   on-chain before T. Verify `CounterDisputeRegistered` and the selected proof identity. An accepted
   RPC response or a submitted action receipt is insufficient. A selected counter blocks stale
   finalization.
2. **Call #2, at or after T.** Execute the selected proof and verify `DisputeFinalized` and the
   resulting reserves. The registered proof can be finalized later under the contract.
   Surge Post-T Deferral is a proposed design for sizing the pre-T liquidity requirement.
   The current daemon automatically attempts eligible Call #2 finalizations in its serial
   sweep and has no operator toggle to defer them or prioritize Call #1.

Reference model from the December 2, 2026 watchtower solvency research. These are per-call
private TVM and Sepolia measurements scaled to 5,000 breaches. Re-measure target code, calldata,
fee parameters and inclusion capacity before approval. The sizing model does not certify
throughput, automatic phase scheduling or fee replacement in this daemon.

- **TRON.** The Call #1 reference uses 132,117 Energy and 2,363 bytes. At 100 sun per Energy
  and 1,000 sun per paid byte, reserve about 77,874 TRX at 1× Energy or 302,472 TRX at 4.4×.
  Call #2 uses 234,231 Energy and 2,363 bytes, about 128,931 to 527,123 TRX for 5,000 calls.
  Compute each phase as count × (Energy × dynamic factor × Energy price + paid bytes ×
  bandwidth price) ÷ 1,000,000. Account for retry costs and enforce the approved per-call fee
  limit. A private stand's free Bandwidth can hide the entire paid byte charge. Query current
  chain parameters and account resource availability before relying on the
  [recorded reference prices](../evidence/tron-native-20260905/mainnet-parameters.json).
- **Burn versus Stake 2.0.** At 100 sun per Energy, one liquid TRX buys 10,000 Energy on demand.
  At the model's approximately 9.6 Energy per staked TRX per day, the derived estimate for an
  initially full pool is 68.8 million to 302.8 million TRX for Call #1 alone, before Bandwidth.
  This is 5,000 × 132,117 Energy × the 1× to 4.4× factor ÷ 9.6, using the reference yield.
  The model assumes a 14-day unstake wait and up to 24 hours to replenish consumed Energy.
  Delegated stake can stay locked until undelegation, with a configurable delegation lock in
  TIP-542. Committed surge capacity must be available during the actual dispute window. Use
  liquid reserve for the stress budget and count rental/delegation only once available.
  [TRON resource model](https://developers.tron.network/docs/resource-model)
  [TIP-467](https://github.com/tronprotocol/tips/blob/master/tip-467.md)
  [TIP-542](https://github.com/tronprotocol/tips/blob/master/tip-542.md)
- **EVM.** At 460,487 gas per Call #1 and 5,000 calls, effective gas prices of 10, 200 and
  500 gwei imply about 23.0, 460.5 and 1,151.2 ETH respectively. Monitor current base fee, the
  pending transaction's maximum fee and priority fee, signer balance, accountable nonce and
  observed inclusion rate. Maximum fee minus base fee must leave enough room for the intended
  tip. Raise an incident while there is still time for authorized action if funds, fee headroom
  or achievable inclusion headroom falls below the pre-T backlog. Confirm inclusion and finality
  capacity independently of the fuel budget. [EIP-1559](https://eips.ethereum.org/EIPS/eip-1559)

## 4. Halt, backup, replay and rollback

1. **Drain.** Pause new financial ingress at the owned entry point. Keep chain watchers and
   independent tower protection running through open dispute windows. Record Runtime heads,
   pending outbox IDs, outstanding Account ACKs and chain cursors. Allow accepted traffic to
   reach its durable boundary. If storage or consensus has failed, halt the affected owner
   and preserve outstanding evidence. Use the orchestrator's normal supervised shutdown for
   planned work. Confirm writer processes exited and LevelDB handles are closed before copying.
2. **Back up.** Resolve the affected Runtime's effective `XLN_DB_PATH` using
   [the platform configuration](../../core/runtime/replica/platform.ts) and obtain its actual
   namespace from the owning service. Copy the full stopped LevelDB directories for that
   namespace, including WAL, current and previous storage epochs, history views and infra,
   plus rotation metadata and any staged epoch. [The path resolver](../../core/node/storage/runtime-db-path.ts) and
   [database owner](../../core/node/storage/runtime-dbs.ts) define the names.
   Record the source SHA, paths, checksums and the committed head's height and `postStateHash`.
   Capture those values from the source Runtime's persisted head frame using
   `getPersistedLatestHeight()` and `readPersistedStorageFrameRecord()` in
   [Runtime composition](../../core/runtime/composition.ts). Preserve the original as read-only
   incident evidence. Use a second writable copy in an isolated environment. An unresolved
   rotation marker binds absolute paths. Recreate that layout inside isolation, or halt the
   rehearsal and escalate. Never edit the marker to force a relocated epoch to open.
3. **Replay.** Follow [WAL recovery](../wal.md). Use the retained checkpoint and ordered WAL
   through the captured tip, with the original Runtime identity and authorized seed. The WAL
   supplies authoritative state, including the outbox. History views are rebuildable. Run the
   verifier below against the writable copy from the repository root. Set `WAL_COPY` to the
   copied DB root, `RUNTIME_ID` to the original ID and `CHECKPOINT_HEIGHT` to a retained checkpoint.
   Set `EXPECTED_HEIGHT` and `EXPECTED_STATE_HASH` to the height and `postStateHash` captured
   from the source, and `RUNTIME_SEED_FILE` to an owner-only file containing the original Runtime seed.
   The verifier resolves the namespace from the Runtime ID. If the service uses a custom
   namespace, verify the copy with the owning service's recovery configuration.
   [Runtime composition](../../core/runtime/composition.ts) exposes both the verifier and the
   `loadEnvFromDB()` live entry point. Keep the replay host off the financial network.

```bash
XLN_DB_PATH="$WAL_COPY" bun -e '
import { readFileSync } from "node:fs";
import { verifyRuntimeChain } from "./core/runtime/composition.ts";
const [runtimeId, checkpointText, headText, expectedStateHash, seedFile] = process.argv.slice(1);
const checkpoint = Number(checkpointText);
const head = Number(headText);
if (!runtimeId || !seedFile || !Number.isSafeInteger(checkpoint) || checkpoint < 1 ||
    !Number.isSafeInteger(head) || head < checkpoint ||
    !/^0x[0-9a-f]{64}$/.test(expectedStateHash ?? "")) process.exit(2);
const seed = readFileSync(seedFile, "utf8").trim();
if (!seed) process.exit(2);
const result = await verifyRuntimeChain(runtimeId, seed, { fromSnapshotHeight: checkpoint });
const matchesCapturedHead = result.restoredHeight === head && result.latestHeight === head &&
    result.actualStateHash === expectedStateHash;
console.log(JSON.stringify({ ...result, head, capturedStateHash: expectedStateHash, matchesCapturedHead }));
if (!result.ok || !matchesCapturedHead || result.selectedSnapshotHeight !== checkpoint) process.exit(2);
' "$RUNTIME_ID" "$CHECKPOINT_HEIGHT" "$EXPECTED_HEIGHT" "$EXPECTED_STATE_HASH" "$RUNTIME_SEED_FILE"
```

4. **Investigate a corrupt tail.** Require exact recovered height and hashes. On a missing frame,
   invalid record or root mismatch, retain the first failing height/key and expected/actual
   hashes. Keep the service closed and preserve the source bytes. Recover only from a verified
   checkpoint with the complete authenticated WAL through the agreed tip, or the approved
   recovery evidence for the same Runtime. Never truncate the committed tail, run generic
   LevelDB repair, regress to an old head or bootstrap a fresh Runtime to clear an error.
5. **Roll back and reopen.** Rehearse the proposed rollback artifact against a copy of the
   current-format store, including any writes made after the candidate first started. Require
   exact head, signed financial state, chain cursor and pending outbox; reconcile dispatched
   effects against receipts before re-enabling traffic. Require owner approval of the rollback
   artifact, configuration and same-live-topology evidence. If the prior artifact cannot open
   and replay the current store, keep intake halted and escalate for an approved forward fix.

### Storage rotation and incident capture

`storage.epochMaxBytes` can trigger an epoch rotation when accumulated replay bytes plus the
next encoded input reach the configured threshold. The implementation default is
`Number.MAX_SAFE_INTEGER`, which disables the byte trigger. Read the actual service
configuration and persisted head before drawing conclusions from disk growth. The rotation
publishes a verified snapshot in the WAL, prunes only history covered by retention, seeds
the current materialized DB and retains the previous epoch.
[Checkpoint and rotation code](../../core/node/storage/index.ts)
[Storage defaults](../../core/node/storage/keys.ts)

Check stand status as in preflight, then pass one of the following commands at a time
through the repository's [exclusive stand runner](../../tools/stand-lock.ts).
For the 1M run, require the reported `rotationProbe.snapshotDocs` to equal
`rotationProbe.liveDocs`, `rotationProbe.nextRetainedHistoryBytes` to be zero, and read
p99, durable-write p99 and peak RSS within the package command's caps.

```bash
bun run bench:radapter:hub10k:rotation
bun run bench:radapter:hub1m:rotation
```

For a storage incident, keep the original stores intact. After stopping the owning writers
as above, set `STOPPED_DB_ROOT` to the captured store root, `STORAGE_HEALTH_HISTORY` to the
actual storage-monitor history file, and `SERVICE_LOG_ROOT` to the captured service logs.
`XLN_STORAGE_HISTORY_PATH` overrides the history file location resolved by the
[storage monitor](../../core/support/storage-monitor.ts). Store the archive privately alongside
the health and metrics snapshots. Include the history-views DB for diagnostic evidence and
record any missing input. Keep the archive out of release artifacts.

```bash
tar -czf "$INCIDENT_DIR/storage-incident.tgz" "$STOPPED_DB_ROOT" "$STORAGE_HEALTH_HISTORY" "$SERVICE_LOG_ROOT"
```

## 5. Public testnet maintenance

### Web-only update and rollback

For an authorized update, assume the current approved testnet source and both generated web
roots are installed. Set `WEB_ARCHIVE` to an absolute private archive path on the serving host
and preserve the current web artifacts before replacing them. Record the archive digest,
source SHA, live process identities and current financial state.

```bash
bash scripts/deployment/web-artifacts.sh pack "$WEB_ARCHIVE"
```

From the clean, checked and published local main, set `TESTNET_HOST` to the configured SSH
target and use the [platform launcher](../../scripts/deployment/deploy-platform.sh). This
path verifies the remote fast-forward and installs both web roots without restarting the Runtime.
Keep RPC proxy changes in a separate authorized rollout. Adding `--production` to this
frontend command configures the RPC proxy and reloads nginx after installing both web roots.
If that proxy step fails, inspect the installed assets and nginx state independently.
Verify live worker, runtime and frontend asset digests over HTTPS and exercise the wallet and
relay. If a backend reload is separately approved, compare storage compatibility first, preserve
the existing stores and use the parent-owned PM2 shutdown settings above. Keep the approved
service environment and compare historical Account and Runtime state after restart.

```bash
bash scripts/deployment/deploy-platform.sh --remote "$TESTNET_HOST" --frontend-only
```

For an approved web-only rollback, reinstall the preserved archive on the serving host from
the repository root. Verify installed file hashes and repeat the HTTPS, wallet and relay probes.
The historical drill included an RPC proxy reload. The archive restores the web roots only.
[Web update and rollback drill](../evidence/current-public-update-20261017/readme.md)

```bash
bash scripts/deployment/web-artifacts.sh install "$WEB_ARCHIVE"
```

### Regenerating obsolete testnet stores

1. Confirm owner authorization for the exact verified testnet namespaces. Build and hash the
   current web artifact first. Record the source and PM2 identities, protected key file hashes
   and modes, and unrelated process identities.
2. Stop just the owning XLN processes. Verify closed DB handles and reject symlinked or unknown
   reset roots. Preserve current credentials, job evidence and the separate debug-incident journal.
3. Use the [guarded remote fast-forward](../../scripts/deployment/prepare-remote-main.sh) and
   the [web artifact installer](../../scripts/deployment/web-artifacts.sh). Regenerate only the
   verified obsolete stores and verify all installed file hashes.
4. Start the existing chain and Runtime owners. Observe bounded bootstrap progress and record
   timeouts separately from later readiness. Preserve incidents before individually resolving
   any historical entry through the authenticated operator API. Confirm its last occurrence
   predates the replacement and retain evidence that the condition has cleared.
5. Verify exact live source, three hubs and their self-relay presence, one tower and public HTTPS
   wallet, runtime and worker delivery. Read the historical procedure for its original namespace
   and preservation guards. [Public testnet regeneration evidence](../evidence/public-testnet-regeneration-20261017/readme.md)

### Capped testnet gate

The historical gate name covers the public-testnet topology of one tower and three hubs.
Participation follows the [current policy](../../ops/capped-testnet-policy.json).
On the authorized testnet evidence stand, run the preflight for the fast checks and the complete
gate for the one-hour capped soak. Keep the generated report and run logs for the candidate SHA.

```bash
bun run gate:capped-testnet:preflight
bun run gate:capped-testnet
```

## Runbook invariants

Use repository links or inline code for paths and configuration references. Put executable
commands in Bash blocks and HTTP methods and paths together in inline code.
[ops-runbook-drills.test.ts](../../core/__tests__/operations/ops-runbook-drills.test.ts)
checks local links, repository paths and Bash syntax, validates package script keys and
the documented command forms, and checks named configuration keys and metric identifiers
against the linked source. It checks health and metrics routes in the orchestrator source
and probes the documented watchtower routes in process. The WAL verifier runs on temporary
stores. Production commands, including deploys, backups and HTTP probes, are checked
statically. Run the drills directly from the repository root.

```bash
bun test core/__tests__/operations/ops-runbook-drills.test.ts
```
