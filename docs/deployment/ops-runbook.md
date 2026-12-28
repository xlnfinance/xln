# XLN Ops Runbook

This runbook covers the production orchestrator surface exposed by `core/node/orchestrator/orchestrator.ts`.

Scope: every section is public-testnet operations except [Mainnet operations](#mainnet-operations-real-funds),
which is the only part that applies to real funds. `deploy:prod*` is for the public testnet and must never touch a funded
network. Revision audited against code: `ba8c7614d` (static read; no deploy, transaction or drill was run).

## Health Endpoints

- `GET /api/health`: JSON readiness. Local loopback callers receive full diagnostics; public callers receive redacted status.
- `GET /api/metrics`: Prometheus text metrics derived from the same health object, with the same redaction. Per-child, hub restart, tracked-storage, `xln_disk_free_bytes`, external-client and `xln_custody_*` waiting metrics are operator-only: scrape them from loopback on the host or with the daemon bearer.

Quick checks:

```bash
curl -fsS https://xln.finance/api/health | jq '{coreOk, systemOk, degraded, disk, storage, hubMesh, marketMaker, custody}'
curl -fsS https://xln.finance/api/metrics | grep -E 'xln_(core_ok|system_ok|disk_used_pct|process_rss_bytes|hub_online)'
bun run prod:health
```

For remote operator health, supply the existing node capability through an owner-only file:

```bash
bun run prod:health --operator-token-file=/absolute/private/operator-token
```

`XLN_PROD_HEALTH_OPERATOR_TOKEN_FILE` supplies the same option for release/preflight scripts.
The client reads the file without creating or rotating credentials. Obtain it through the existing
operator access procedure; never put its contents in command arguments, logs or evidence.
Only API incidents, health and metrics receive the capability. Authenticated requests require HTTPS
(or loopback HTTP) and reject redirects; separate tower URLs and the wallet request receive no token.
A missing/wrong capability remains an authorization failure, not permission to skip incident checks.

## Orchestrator shutdown ownership

Start `xln-server` with PM2 `--no-treekill --kill-timeout 60000`, as the canonical
platform deploy does. The orchestrator owns child quiesce and termination; PM2's
default tree signal races that sequence and its default 1.6 s grace preempts it.
The current normal shutdown hierarchy requires up to 50.15 s. Existing parent-liveness
watches still close managed children when their exact parent disappears.

[Actual normal and parent-crash drills](../evidence/pm2-runtime-shutdown-20261017/readme.md)
record supervision before/after, old process identities, current-WAL financial-state
comparisons and unchanged unrelated owners. Preserve the current stores on restart.

## Start after a reboot of the machine

The rollouts run `pm2 save`, which only writes the list of processes. Nothing in the repository makes PM2 read that
list when the machine starts, so without this step the server stays down after a reboot. Do it once on every host, as the
user that owns the PM2 processes (`root` on the testnet, the `--remote` user on a real-funds host):

```bash
pm2 startup systemd   # any user but root: run the command that it prints
pm2 save              # only while `pm2 status` shows every service online
systemctl is-enabled "pm2-$(id -un)" nginx
```

The last command must print `enabled` twice. Repeat the step after a new installation of Node.js or PM2, because the unit
holds their paths. A test copy of the machine that is rebooted and turns green is the only full proof.

Before a planned reboot stop the stack first, so that it ends with a checkpoint while its chains still answer:
`pm2 stop xln-server` on the testnet, `pm2 stop xln-mainnet` on a real-funds host. Do not run `pm2 save` until it is
online again: PM2 would remember it as stopped.

After the start all processes begin at the same time. The server ends and is started again until the chains answer, so a
few restarts are normal. Then check `bun run prod:health` on the testnet, or `/api/health` of the real-funds host.
A failed start can leave an open incident. `prod:health` then ends with `OPEN_DEBUG_INCIDENTS_BLOCK_RELEASE` on a healthy
server too, until you resolve the incident through the operator API.

The testnet chains write their state every 60 seconds. After a power failure a chain can be up to a minute older than the
stores of the hubs. A Hub that has already recorded a lost block then stops with `J_HISTORY_FINALIZED_REORG`. Keep the
stores and logs and ask the release owner: only a reset of the testnet brings such a pair back together.

## Pinned runtime executable

`package.json` owns the exact Bun version. Startup and deployment reject a different
version before opening stores, creating keys, killing listeners or deleting fresh
state. Configure each XLN service's PATH with the verified app-scoped Bun directory
first; server, custody and watchtower execute the selected checked binary. Do not
replace another application's global runtime to satisfy this requirement.

Record archive/binary hashes and verify the selected executable with `bun --version`
in the actual service environment. Preserve its current checkpoint/WAL before a
controlled restart. A successful short crypto/worker test does not prove a previously
observed shutdown crash fixed; capture old/new process ownership, exit logs and exact
financial state after the actual restart. See
[pinned runtime and recovery evidence](../evidence/pinned-bun-startup-20261017/readme.md).
The [actual public pinned-runtime deployment](../evidence/public-pinned-runtime-20261017/readme.md)
records executable provenance, current-store backups, bounded restart, exact financial
comparisons and HTTPS verification. Its retained shutdown warnings and release limits
are part of the result.

## Updating current testnet web artifacts without a reset

For an already-authorized testnet update, preserve the previous generated web roots
with `scripts/deployment/web-artifacts.sh pack <absolute-archive>` and record the
archive digest, source SHA, live process identities and current financial snapshots.
From the clean, checked and published local main, use the canonical
`deploy-platform.sh --remote <configured-host> --frontend-only --production` path.
It guards the remote fast-forward and installs both generated roots without restarting
the backend. A new checkout SHA alone does not prove the running backend changed.

If the update also requires an existing backend owner to reload, compare actual
storage/financial compatibility first, retain its current stores, and use the exact
parent-owned PM2 procedure above under the stand lock. Do not use `--update-env` to
propagate the stand runner's environment into the service. Require exact historical
Account/Runtime state plus current financial comparisons after recovery. Explain any
new committed frames from their actual inputs and hash links; never waive a mismatch.

For this compatible web-only rollback, the same `web-artifacts.sh install` command
can reinstall the preserved archive. Verify every installed file and the public HTML,
JavaScript, runtime and worker digests; exercise the real wallet and relay before
returning to the current artifact. Preserve process owners and stores throughout.
[Actual update and web round-trip evidence](../evidence/current-public-update-20261017/readme.md)
records the exact candidate, first failed comparison and its complete explanation.
This is not a backend rollback procedure or authorization for mainnet activation.

## Daily jurisdiction root on xln.finance

Clients fetch [one manifest](https://xln.finance/.well-known/xln/jurisdictions.json) over HTTPS.
Use the exact URL, refuse redirects and validate the manifest, freshness and local network pins before use.
A missing or stale observation cannot authorize a checkpoint. The catalog remains private on disk.

The publisher reads the orchestrator's enriched `/var/lib/xln/rdb/core/prod-mesh/jurisdictions.json`.
Relative RPC paths use `http://127.0.0.1:8080`. Keep the single public file in
`/var/lib/xln-daily-root/jurisdictions.json` across releases. Each successful run carries its root forward.
The [nginx wallet include](../../scripts/deployment/nginx-wallet.conf) serves that exact file on xln.finance.
The directory and unfinished outputs are unavailable over HTTP.

On an authorized release with the wallet include in place, install as root on the testnet host.

```sh
cd /root/xln
systemctl link /root/xln/scripts/operations/xln-daily-root.service
systemctl enable --now /root/xln/scripts/operations/xln-daily-root.timer
systemctl start xln-daily-root.service
nginx -t && systemctl reload nginx
curl -fsS https://xln.finance/.well-known/xln/jurisdictions.json | cmp - /var/lib/xln-daily-root/jurisdictions.json
```

The timer checks at startup and at 00:05 UTC daily, catching up missed runs. Today's valid file skips RPC collection.
A failed refresh keeps the previous file and retries after 15 minutes. Inspect `journalctl -u xln-daily-root`.
After unit changes run `systemctl daemon-reload` and restart the timer.
To pause publication use `systemctl disable --now xln-daily-root.timer` followed by
`systemctl stop xln-daily-root.service`. Keep the last manifest for the next run.

## Hourly walk through the hosted wallet

Every hour the testnet server opens the hosted wallet as a new person does: registration, test money, a
payment, swaps on one network and between two, a reload. `/status` says in one line how the last walk ended,
and `/qa#live-walk` shows its steps and video. A failed walk is recorded too. Install it once on the server:

```sh
cd /root/xln
bun x playwright install --with-deps chromium   # again after every Playwright upgrade
systemctl link /root/xln/scripts/operations/xln-live-walk.service
systemctl enable --now /root/xln/scripts/operations/xln-live-walk.timer
```

Run `systemctl daemon-reload` after a release that changes these two files. `systemctl start xln-live-walk`
walks at once and `journalctl -u xln-live-walk` shows the output of the earlier walks, because only the last
record is kept. Stop it, for example before a planned reset, with `systemctl disable --now xln-live-walk.timer`.

## Regenerating obsolete testnet stores

The owner-authorized October 17 recovery is recorded in
[public testnet evidence](../evidence/public-testnet-regeneration-20261017/readme.md).
Its archived commands identify the exact namespaces and preservation guards; do not
reuse a reset list against a different host without resolving its current owners.

1. Build and hash the current canonical web artifact before stopping services.
2. Record exact PM2 owners, protected seed/key hashes and modes, unrelated process
   identities, and current source. Stop only the owning XLN services; verify zero
   open handles and reject symlinked/unknown reset roots.
3. Use `scripts/deployment/prepare-remote-main.sh` for a guarded fast-forward.
   Delete only confirmed obsolete testnet stores; preserve current credentials,
   job evidence and the sibling debug-incident journal. Install through
   `scripts/deployment/web-artifacts.sh` and verify every installed file hash.
4. Start existing canonical chain/runtime owners. Observe their bootstrap through
   bounded checks without restarting a still-progressing managed service. Preserve
   timeout results separately from later readiness observations.
5. Snapshot incidents and health before resolving any historical incident. Require
   its last occurrence to predate the replacement deployment and concrete evidence
   its condition is gone. Resolve individually through the authenticated operator
   API; never clear the journal to satisfy release health. Recurrence reopens it.
6. Run exact-source `prod:health` with three hubs/self-relay and one tower, then
   actual public HTTPS wallet/runtime/worker verification. Preserve all failures.

These steps regenerate obsolete testnet data. They are not the current-format
checkpoint/WAL recovery drill or a rollback proof, and do not authorize a mainnet reset.

## Mainnet operations (real funds)

Evidence legend: **[code]** read in code at `ba8c7614d`; **[open]** no code path or no executed evidence.
The release queue is [todo.md](../../todo.md) (blocker 5 is this drill); testnet evidence never authorizes
real-funds activation.

### 1. Network classes: 31337/31338 are not testnets

| Class | chainId | Source |
|---|---|---|
| Local dev EVM | `31337` primary (Anvil/BrowserVM), `31338` second local EVM (second J in cross-J stands) | `DEV_CHAIN_IDS` in `core/jurisdiction/adapter/chain-ids.ts` |
| Valueless public testnet | `11155111` Sepolia, `84532` Base Sepolia, `3448148188` TRON Nile, `42431` Tempo Moderato | `VALUELESS_CHAIN_IDS` (same file) |
| Real mainnet | Ethereum `1`, native TRON `728126428` | `profiles.mainnet` in `jurisdictions/scripts/deploy-chain-matrix.cjs` |

| Behavior **[code]** | 31337 / 31338 | Sepolia / Base Sepolia / Nile / Tempo Moderato | Ethereum 1 / TRON 728126428 |
|---|---|---|---|
| Confirmation depth (`rpc-finality.ts`) | 0 | 2 (EVM); TRON solidified head | 12 (EVM); TRON solidified head, non-zero depth rejected |
| HTLC min timelock / enforcement reserve (`resolveHtlcTimingProfile`) | 10 s / 30 s | 300 s / 600 s | 300 s / 600 s; `assertSafeMainnetHtlcTiming` floors 120 s / 300 s apply only outside `VALUELESS_CHAIN_IDS` |
| `Depository.mintToReserve`, `adminRegisterExternalToken` (`onlyLocalDevAdmin`) | allowed | revert `E2` | revert `E2`; tokens enter only through `EntityRegistry.foundationRegisterExternalToken` under a Foundation Hanko |
| `debugFundReserves*`, `ERC20Mock` default tokens, `anvil_reset` | allowed | refused | refused (`LOCAL_ANVIL_RESET_CHAIN_FORBIDDEN` for reset) |
| Public development key sponsors gas | yes (`sponsorsWithPublicDevKey`) | no | no |
| Native server jurisdiction path | `SERVER_DEV_CHAIN_REQUIRES_EXPLICIT_LOCAL_MODE` | needs `entityRegistryDeploymentBlock` | needs `entityRegistryDeploymentBlock` |

`31338` is an EVM simulator. Its unnamed catalog gets the TRON-flavoured token list, which is not evidence for
the Tron Virtual Machine. Native TRON proof comes from `scripts/tron/native-stand.ts` (a real local java-tron
node) and Nile, never from `31337/31338`. **[open]** No mainnet or native-TRON-mainnet transaction exists.

### Operator jurisdiction preflight

Run from a checkout with the canonical EVM and TVM build artifacts available:

```bash
bun core/node/orchestrator/orchestrator.ts --preflight-jurisdictions /path/to/operator-jurisdictions.json
```

Supply one active `mode: "rpc"` entry and one active `mode: "tron"` entry with their chain IDs,
canonical contract addresses, declared registry deployment heights and absolute JSON-RPC URLs.
The TRON record also needs explicit `tronFullHost` and `tronSolidityHost` REST URLs. Use HTTPS
for external endpoints. The CLI reads each chain ID, contract code and Depository bindings. It
checks the solidified TRON header against the FullNode and JSON-RPC at that height. On success it
prints the input file's SHA-256, both checked bindings, the solidified header, and
`activation: "not_started"`. The declared deployment heights are not historical proofs.
Run this command on its own. It exits before the orchestrator starts its runtime services.

The same record starts the stack. It also needs `name`, `blockTimeMs`, `currency` and `explorer` per entry and
`version`, `lastUpdated` and `defaults` at the root. `defaults.rebalancePolicyUsd` holds `r2cRequestSoftLimit`,
`hardLimit` and `maxFee` in dollars; without it the start stops with `ATTACHED_REBALANCE_POLICY_REQUIRED`. Display names are part of the hub and market-maker identities,
so they never change after the first start.

### 2. Deploy surfaces

- `bun run deploy:mainnet --remote <user@host> --origin https://<host>` starts the stack or updates its code; see
  [Start and update the real-funds stack](#start-and-update-the-real-funds-stack).
- `deploy:prod` and `deploy:prod:runtime` keep testnet state; `deploy:prod:reset-mesh` and `deploy:fresh` delete
  it. Never use them with real funds.
- The bare `bun run deploy:chains:mainnet` exits before checking RPCs or broadcasting.
  Once the owner has reviewed the exact artifacts and transactions, the explicit manual invocation is
  `bun run deploy:chains:mainnet --yes`. The Ethereum path recompiles before deploying. The CLI has no
  approved-packet input, so the owner must independently verify the bytes being signed against the review.
  After each chain completes it records local deployment evidence. After all selected chains succeed,
  `--write-jurisdictions` merges the profile's records into the local registry and updates its version.
  Newly deployed entries are pending: after the bytecode comparison, a reviewed change sets their `status` to `active`. **[code]**
- Free, key-less preflight (checks `eth_chainId` equals the profile, the code and decimals of every asset it would list: USDT 6, WETH 18, USDC 6 on Ethereum, USDT 6 on TRON):

  ```bash
  export ETH_MAINNET_RPC=https://<ethereum-rpc>      # slot name only; use your own endpoint
  export TRON_MAINNET_RPC=https://<tron-jsonrpc>
  cd jurisdictions && bun scripts/deploy-chain-matrix.cjs --profile=mainnet --dry-run
  ```

  The listing order fixes the token ids: USDT 1, WETH 2, USDC 3 on Ethereum and USDT 1 alone on TRON. The record
  carries that list, and hubs, market maker and watchtower use exactly those assets.

  **Observed on 2026-12-10.** The read-only deployment path verified USDT and the wrapped native token on
  Ethereum mainnet and TRON mainnet. On TRON it matched the same solidified block across FullNode,
  SolidityNode and JSON-RPC before the token reads. The public endpoint returned HTTP 429 on the first
  attempts. All eight requests succeeded with 2.2 seconds between requests to that endpoint.
  TRON mainnet matched at block 88,740,588 and Nile matched at block 73,449,450.
  [RPC observations](../evidence/public-deployment-preflight-20261210.json)

### Start and update the real-funds stack

One command does both. The first run starts three hubs, the market maker and the watchtower on the two chains in
the record. Every later run replaces the code and keeps all state. There is no reset, faucet, mint, Anvil,
development key or predeployed address in this mode: such a flag or variable stops the start with `ATTACHED_FORBIDDEN_*`.

Prepare the host once. It must not be the testnet host: the testnet rollout ends every orchestrator on its machine,
so each command refuses a host that runs the other stack.

1. Install the pinned Bun, pm2 and nginx, clone the repository to `$HOME/xln` and run `bun install --frozen-lockfile`
   there. Later rollouts only fetch into this clone. Every release runs from a folder of its own, and commands on the
   host belong into the folder of the running one: `cd ~/xln-releases/$(cut -d' ' -f1 ~/xln-releases/healthy)`.
2. Create two directories with mode 0700 that belong to the service user (the `--remote` user):
   `/var/lib/xln-mainnet` for all state and `/etc/xln-mainnet` for secrets. A missing state directory stops the
   start, because an unmounted disk must never look like a new bank.
3. Write ten files into `/etc/xln-mainnet`, each with mode 0600 and 64 lowercase hex characters from its own
   `openssl rand -hex 32`. Back them up offline first. Nothing creates or changes them, and no value may repeat.

   | File | What it controls |
   |---|---|
   | `h1.seed`, `h2.seed`, `h3.seed` | All money of that hub on both chains: its signing keys and its identity. |
   | `mm.seed` | All money of the market maker. |
   | `h1.access`, `h2.access`, `h3.access`, `mm.access` | Remote administration of that process. Its holder can send it financial commands. |
   | `watchtower.key` | The chain account that pays fees for last-resort dispute answers. Keep only fee money on it. |
   | `operator.token` | The operator API of the orchestrator: incidents, diagnostics and full health. |

4. Get a certificate for the public host, then install its complete nginx site:

   ```bash
   install -Dm644 scripts/deployment/nginx/edge-zones.conf /etc/nginx/conf.d/00-xln-edge.conf
   install -Dm644 scripts/deployment/nginx/edge-server.conf /etc/nginx/snippets/xln-edge.conf
   sed 's/MAINNET_HOST/<host>/g' scripts/deployment/nginx/mainnet-site.conf > /etc/nginx/conf.d/xln-mainnet.conf
   nginx -t && systemctl reload nginx
   ```

   Remove the default site of the distribution (`/etc/nginx/sites-enabled/default`) first. It answers every other host name
   on port 80 and logs without the limits of the edge file.

   It opens 443, which leads to the orchestrator on `28080` and the watchtower on `28100`, and the direct ports
   8090 to 8093 of H1, H2, H3 and the market maker. Open those ports in the firewall and keep every `28xxx` port closed.

   The hubs open accounts with each other through these direct ports, so DNS, the certificate and nginx must work,
   from the host itself too, before the first start.

5. Give both RPC endpoints an IP allowlist for this host. Do not put a key into an RPC URL: the record travels into
   process arguments and Entity configuration.
6. Let PM2 start the stack when the machine starts: [Start after a reboot of the machine](#start-after-a-reboot-of-the-machine).
   The list to save exists after the first run of the command below.
7. Limit the logs of the host: `sudo -H bash ~/xln/scripts/lib/limit-host-logs.sh`. It writes size limits for journald and
   nginx into `/etc`. A service user without root needs it again whenever a release changes a limit: the command below then
   stops with `HOST_LOG_LIMIT_NOT_WRITTEN`, the running release goes on, and the message names the script to run. Take
   that path, because `~/xln` still holds the older limits. Then repeat the command.

Then, from a clean checkout of a published commit:

1. Keep the record outside the checkout and export its path as `XLN_MAINNET_PROFILE`. The default path,
   `jurisdictions/deployments/mainnet.json`, works only for a committed file: an untracked one fails the clean-source check.
2. Copy it to the host with mode 0600 and list the accounts to fund. This opens no connection and no store.

   ```bash
   bash scripts/operations/start-mainnet.sh --plan <record.json> <record-sha256> https://<host>
   ```

3. Fund them. The `entityId` of each hub (H1, H2, H3) needs a reserve above zero of every listed token on its chain;
   the market maker's needs none. Until then health stays red with `bootstrapReserves` and the command fails.
   Deposits made later are picked up. Each `signerId` (`signerTronAddress` on TRON) and the `watchtower` address
   need ETH or TRX for fees. The watchtower is red, and the command fails, while it cannot pay for one full answer of
   16,777,216 gas or energy on each chain: about 0.05 ETH at 3 gwei and 1,700 TRX at 100 sun. Give it several times that.

   **No command makes these deposits.** A deposit is an `externalTokenToReserve` entry in a batch that some Entity
   signs, so a plain token transfer to the Depository or to an `entityId` does not work and would lose the money.
   The one existing way is a wallet. Run step 4 first: it fails on `bootstrapReserves` and leaves the stack and the
   site running. Put the tokens and fee money on the address of your own wallet there, and on its Move screen send
   each token from Wallet to Reserve with the `entityId` as "Recipient entity ID". That is 9 deposits on Ethereum
   and 3 on TRON. Try one small deposit first: this route has been rehearsed on local chains only.
   `jurisdictions/scripts/fund-demo-wallet.ts` funds a test wallet and must not be used here.
4. Run the command. It checks the record, builds and uploads the web files and puts the release into its own folder on
   the host, `$HOME/xln-releases/<commit>`. There it validates every secret and compares the contract code on both chains
   with this build. A host with less than 5 GiB free is refused too, because the new process would not start on it.
   A refusal up to this point leaves the running release as it is. Only then does the command replace the
   `xln-mainnet` pm2 process and wait for health.

   ```bash
   bun run deploy:mainnet --remote <user@host> --origin https://<host>
   ```

It prints `DEPLOY_MAINNET_OK` only after the public origin reports this commit from a clean tree, three hubs, the
watchtower, chain ids `1` and `728126428` from both the running processes and the public RPC paths, and all four
direct WebSocket ports. On any other result the command exits non-zero. If the new process has already replaced the old
one, it and its state stay in place. A failed start records an incident, and an open incident fails the proof: remove
the cause, resolve the incident through the operator API and run the command again.
Take the [store copy](#5-recovery-rehearsal) before every update.

To put the last healthy release before the running one back:

```bash
bun run deploy:mainnet:rollback --remote <user@host>
```

It starts that release from its folder with its own web files, record and origin and with the state as it is now. It
needs no build and no GitHub, checks the release like an update before it stops anything, and proves it from outside.
It goes back one step. For anything older publish a revert commit and update to it.

Both commands first stop the running process. A clean stop ends with a checkpoint, so the next build replays nothing;
pm2 waits 60 s for it. After a crash, or when the old log ends with `shutdown.unclean`, the frames after the last
checkpoint need the build that wrote them. Another build then logs `recovery.frame.failed` and has
changed nothing. Start the build that wrote them again (`deploy:mainnet:rollback` after an update, `deploy:mainnet`
after a rollback), stop it with `pm2 stop xln-mainnet`, read its log, and repeat only after a clean stop.

`STORAGE_RESTORE_REPLAY_HASH_MISMATCH` is another case: the build computes another hash of the same saved state. A clean
stop does not help. Go back to the build that wrote the store. Such a change needs a new `STORAGE_SCHEMA_VERSION`.

The React wallet keeps an offline copy of itself only in a browser that has opened `/ui/` at least once while this host
answered. The iPhone wallet has none: without this host it does not open.

`degraded` with `chainWork` means that a Hub's batch has waited for its chain for more than ten minutes. Payments go
on, but deposits, withdrawals and dispute answers of that Hub do not. Look at the fee balance of its signer, the RPC
endpoint and the chain itself before the next dispute deadline.

`chainHead` means that a Hub could read no new block of a chain in `stalledChains` for ten minutes. Compare its height
with a block explorer. If the explorer moves on, the RPC endpoint stands still or refuses the logs: replace it in the
record and run the command.
`tower` means that the watchtower is down, that its sweep fails or that its fee money does not pay for one answer.
`tower.fees` shows how many answers it pays for on each chain. All three reasons leave `systemOk` true, so payments go on.

The exchange in `custody/` is not part of this mode. `--custody` stops the start with
`ATTACHED_FORBIDDEN_FLAG:--custody`, because its launcher still builds a local development daemon.

### Local EVM gas measurements

The canonical deployment and timed exit fixtures produced these successful receipts on chain 31337
at source `161a5b046daad0fdc50ade253af1c81a9d5761be` with synthetic assets and a 1-of-1 Foundation.
Deployments used Hardhat 3.20.0 / EDR 0.23.0 (Osaka). Exits used Anvil 1.10.1 (Bpo1), one-second
blocks and a ten-second dispute window. Each exit began on a fresh chain.

| Measured operations | Transactions | Gas used |
|---|---:|---:|
| Eight CREATEs, Registry binding and two external-token listings | 11 | 23,276,017 |
| Eight CREATEs, binding, test USDT CREATE and its listing | 11 | 23,668,787 |
| Secured exit including approval, deposit, settlement and collateral funding | 7 | 1,134,910 |
| Unsecured claim of 150 token base units, including the same preparation | 7 | 1,338,438 |
| Secured dispute start, finalization and withdrawal alone | 3 | 552,062 |
| Unsecured dispute start, finalization and withdrawal alone | 3 | 755,590 |

The externally supplied tokens were created before measurement. The unsecured exit collected 100
base units and recorded 50 as debt. Actual fees are the sum of each receipt's `gasUsed` times
`effectiveGasPrice`. Quote each unsigned transaction on the intended chain before funding a signer.
[Per-transaction gas, local fees and fixture settings](../evidence/local-evm-gas-161a5b046.json)

### 3. Signing authority

- Owner decision (2026-10-10): the owner signs Ethereum/TRON deployment transactions and approves exact
  artifact digests ([deployment.md](deployment.md)). [AGENTS.md](../../AGENTS.md) delegates preparation (unsigned
  packet, cost); real-funds signing stays with the owner.
- What the code can do **[code]**: `deploy-chain-matrix.cjs` and `jurisdictions/hardhat.config.ts` read the deployer
  as a raw 32-byte hex key from `DEPLOYER_PRIVATE_KEY`. The offline draft covers all seven EVM stack CREATEs, the Registry binding, and
  public Foundation listing digests. Completing the listings needs the Foundation board's Hankos.
  Hardware signing and KMS integration are **[open]**.
  The native TRON matrix CLI prepares seven unsigned CREATE transactions from a public TAPOS capture as described below.
- Prepare the first EVM transaction using the compiled Hardhat Court artifact. Supply the intended chain ID,
  the owner's public EOA and its reserved transaction nonce. The command prints JSON to stdout and works offline.

  ```bash
  cd jurisdictions
  bun scripts/deployment/prepare-court-deployment.cjs --chain-id "$CHAIN_ID" --from "$PUBLIC_DEPLOYER" --nonce "$NONCE" > court-draft.json
  shasum -a 256 court-draft.json
  ```

  Review the artifact SHA-256, init-code Keccak-256 and predicted CREATE address. Court has no constructor
  arguments or allocation of Foundation authority. The draft carries zero value and `gasQuote: null`.
  Gas limit, max fee and priority fee need a fresh quote before signing. The full deploy script starts at Court.
- To prepare the three consecutive CREATEs (Court, HankoVerifier, EntityRegistry), add
  `--foundation "$PUBLIC_FOUNDATION"` to the same command and reserve all three consecutive nonces. Optionally supply
  `--foundation-board /path/to/public-board.json` with the same fields as `XLN_FOUNDATION_BOARD_JSON`.
  Without that flag the draft encodes the recipient's 1-of-1 board. Review the public recipient,
  board members, weights, threshold, delays, board hash, library address and all three init-code hashes.
  The recipient also holds the one-time authority to bind the first share Depository. The current live
  script sends that binding from the deployer. A distinct recipient requires its own binding step.
  This packet ends before ClauseEvaluator, Depository libraries, Depository, binding and token listings.
- To prepare the full EVM graph, supply the public deployer as both `--from` and `--foundation` and add
  `--full-stack /path/to/tokens.json`. The live binding is sent by that EOA. Pass the same optional
  `--foundation-board` used for genesis. Give the assets in listing order, USDT first, with their decimals:

  ```json
  [
    { "symbol": "USDT", "decimals": 6, "address": "<public USDT address>" },
    { "symbol": "WETH", "decimals": 18, "address": "<public WETH address>" },
    { "symbol": "USDC", "decimals": 6, "address": "<public USDC address>" }
  ]
  ```

  The draft contains seven CREATEs followed by `bindShareDepository`. On a test network the first entry may be
  `{"symbol":"USDT","decimals":6,"deployTestToken":true}`, which adds the test ERC20 CREATE after binding. Ethereum
  mainnet requires existing addresses. The offline command cannot check on-chain code or decimals.
  Check every asset at the intended chain and quote gas before signing.
  Each `listings` entry reserves the next EOA nonce and identifies the expected token ID, Foundation
  action nonce and chain-bound action digest. Obtain the configured board's Hanko for each digest
  before building the listing calldata. The packet contains no signatures.
- Before broadcasting owner-signed EVM drafts, fill each `gasQuote` with the exact quoted
  `gasLimit`, `maxFeePerGas` and `maxPriorityFeePerGas` as integer strings (gas units, wei/gas, wei/gas).
  The owner reviews the complete final file and records its SHA-256 in the approved release record.
  Obtain `APPROVED_SHA256` independently from that record. A fee change needs a new review and digest.
  Export the owner's signed type-2 transaction bytes as a JSON array of hex strings in draft order.
  Keep this file private until broadcast. From `jurisdictions/`, verify it offline:

  ```bash
  bun scripts/deployment/verify-signed-evm.cjs --packet reviewed-evm.json --approved-sha256 "$APPROVED_SHA256" --signed signed-evm.json
  ```

  A successful check reports the hash of each verified signed transaction and the count of pending
  Foundation listings. Use those same signed bytes for the owner's separate broadcast and compare their
  hashes with the receipts. The command accepts the Court, first-three and full-stack EVM drafts.
  Full-stack listing intents still need board Hankos and a separately reviewed transaction packet.
  The live Hardhat matrix recompiles and signs independently of this offline workflow.
- For a native TRON packet, run `bun run contracts:tron:compile` with the pinned compiler and capture a recent solid
  block from a trusted node (`walletsolidity/getnowblock`). Save the JSON-RPC `eth_chainId` and
  `eth_getBlockByNumber` responses from the same network, using that block's height. Assemble the public
  JSON from those captures. The following command expects the three saved JSON files in the current directory
  and explicit numeric resource limits and lifetime in the environment.

  ```sh
  jq -n --slurpfile native solid-block.json --slurpfile rpc rpc-block.json --slurpfile chain chain-id.json \
    --arg deployer "$PUBLIC_TRON_ADDRESS" --argjson lifetime "$LIFETIME_MS" --argjson fee "$FEE_LIMIT_SUN" \
    --argjson user "$USER_FEE_PERCENTAGE" --argjson origin "$ORIGIN_ENERGY_LIMIT" \
    '{chainId:$chain[0].result, deployer:$deployer, nativeBlock:$native[0], rpcBlock:$rpc[0].result,
      expiration:($native[0].block_header.raw_data.timestamp + $lifetime),
      resources:{feeLimit:$fee,userFeePercentage:$user,originEnergyLimit:$origin}}' > public-tron-input.json
  bun jurisdictions/scripts/deploy-chain-matrix.cjs --profile=testnet --chain=tron --prepare-tron=public-tron-input.json > unsigned-tron.json
  ```

  Select `testnet` for Nile or `mainnet` for TRON mainnet. `deployer` accepts Base58Check or a 21-byte
  TRON hex address with prefix 41. That account is the genesis Foundation recipient. Add the public
  `board` object for an explicit weighted board, using the EVM-form member IDs accepted by
  `XLN_FOUNDATION_BOARD_JSON`. Omitting it installs the deployer's 1-of-1 board.
  The CLI checks the declared chain ID and the native and JSON-RPC block hash, height and timestamp.
  The native wire contains only the shortened TAPOS reference. Authenticating the source network
  and confirming the reference is recent enough for all stages remain operator checks.

  Set feeLimit to 1–15,000,000,000 SUN, userFeePercentage to 0–100, originEnergyLimit to 1–10,000,000,
  and expiry within 24 hours of the captured block. Review each `raw_data_hex`, txID, predicted
  contract address, init-code hash and the fee cap.
  The first six contracts are independent. Link EntityRegistry after HankoVerifier and Depository
  after its dependencies. Changing TAPOS or resources changes the txIDs and addresses. Regenerate
  dependent drafts when predecessor addresses change. The packet carries unsigned CREATEs only.
  Check their confirmed receipts and runtime code before binding the Registry and listing USDT
  under the approved Foundation board. The CLI writes its preparation result to stdout.
- Enter the key without argv, history or files in the repo, and drop it afterwards:

  ```bash
  read -rs DEPLOYER_PRIVATE_KEY && export DEPLOYER_PRIVATE_KEY
  # ... run the reviewed deploy command ...
  unset DEPLOYER_PRIVATE_KEY
  ```

- Foundation Entity #1 starts with `foundationRecipient = XLN_FOUNDATION_ADDRESS || deployer`
  (`deploy-stack.cjs`), so by default the deployer EOA holds genesis Foundation authority (token listing).
  Review the recipient or board (`XLN_FOUNDATION_SIGNER_KEYS`, `XLN_FOUNDATION_TOKEN_LISTING_HANKO_JSON`) before
  signing. Native TRON checks listing authority against the configured genesis board before the
  first CREATE. Its default is the deployer as a 1-of-1 board. An operator-configured board must
  authorize the actual listing digests.
- Runtime policy is the signing boundary; an HSM is optional custody, not a gate ([mainnet.md](../mainnet.md)).
  Tower uses its own funded `XLN_WATCHTOWER_PRIVATE_KEY`, never a wallet mnemonic
  ([watchtower-services.md](../watchtower-services.md)). The real-funds stack has no root seed: each hub and the market maker has its own (`requireAttachedSeeds`).
- The BrainVault provisioning package (`public.json`, `release.json`, exporter) is design only: no exporter exists
  in the tree.

Record the public identities alongside the approval packet so the operator can check each signature.

| Role | What to compare |
| --- | --- |
| Ethereum deployment owner | Match the hardware wallet's public EOA to `--from` and verify the chain ID and nonce for each deployment or binding. |
| Native TRON deployment owner | Match the Base58Check address (or its `41`-prefixed hex equivalent) to the packet's `deployer`. This address receives genesis Foundation authority on that chain. |
| Foundation board | Compare the genesis board hash, weights and threshold to the reviewed packet. Check each listing Hanko against its token listing digest. |
| H1 runtime operator | Compare the independently approved H1 runtime address to the identity restored on the release host. Mesh provisioning resolves the H1 override or derives the `runtime:H1` child. `start-mainnet.sh --plan` prints it. |
| Native TRON runtime operator | Compare the approved native owner address to the Base58Check address derived by the configured TRON signer. Record this separately from the deployment owner and H1 identity. |
| Official jurisdiction announcement | When publishing with `scope=official`, the recovered signer must match the announcement's deployer, Foundation recipient and trusted official signer ID. This signature authenticates the announcement. |

The runtime resolves these identities in [mesh provisioning](../../core/node/orchestrator/mesh/mesh-seeds.ts),
the [TRON signer](../../core/jurisdiction/adapter/operations/tron-signer.ts) and the
[announcement verifier](../../core/jurisdiction/gossip/announcement.ts).

### 4. SHA and bytecode proof

A candidate is one clean, pushed SHA. Run on the release host, not a laptop with other work in the tree:

```bash
git fetch origin && test -z "$(git status --porcelain)" && git rev-parse HEAD origin/main
bun run stand:status
bun run check
bun run frozen-core:check            # read-only; never run frozen-core:approve
bun run check:contract-artifact-drift
bun run check:contract-artifact-reproducibility   # two independent checkouts; takes the stand lock
bun run contracts:tron:compile && shasum -a 256 jurisdictions/build-tron/contracts/*.json
find jurisdictions/artifacts/build-info -name '*.json' -print0 | sort -z | xargs -0 shasum -a 256
```

On-chain identity after deployment:

- TRON: the deploy script records `runtimeCodeHash` = keccak256 of `getContractInfo().runtimecode` per contract
  and refuses a prepared-transaction mismatch (`TRON_PREPARED_DEPLOYMENT_MISMATCH`). **[code]**
- For Ethereum, run the read-only comparison against the per-chain manifest emitted by `deploy-stack.cjs`.
  Use the clean candidate’s compiled Hardhat artifacts and an RPC serving historical code at the deployment blocks.
  Supply the release’s required confirmation depth as a positive integer.

  ```bash
  bun jurisdictions/scripts/verify/verify-public-stack.ts --bytecode-only \
    --deployment=jurisdictions/deployments/ethereum-mainnet.json \
    --rpc="$ETH_MAINNET_RPC" --confirmations="$REQUIRED_CONFIRMATIONS"
  ```

  The command checks the chain ID, seven successful CREATE receipts, their addresses and confirmation depth.
  It compares complete runtime bytes at deployment with the Solidity artifacts, binding library links and
  compiler-declared immutable values. It checks those bytes again at one confirmed observation block. The JSON
  contains the block hash, addresses, transaction hashes, deployment blocks and runtime code hashes.
  USDT and WETH are independently listed assets. Their issuer code and listing transactions are outside this
  protocol bytecode proof. Runtime attach still checks non-empty code and the EntityRegistry deployment origin.
  The separate Sourcify submission mode expects a faucet-token deployment record and the older combined compiler
  build-info layout.
- Evidence record (public data only) under `docs/evidence/<name>/`: SHA, clean-tree proof, artifact digests,
  chainId, deploy transaction hashes, addresses, `runtimeCodeHash` or Sourcify result, approving owner message
  reference. No keys, tokens, secret RPC URLs.

### 5. Recovery rehearsal

Recovery order: local encrypted backup, independent tower restore, optional peer refresh, then explicit on-chain
dispute/exit; never a silent fresh wallet ([recovery-watchtower-protocol.md](../recovery-watchtower-protocol.md)).
Seed recovery restores keys, not the latest balances.

Executable today (stand or local chain `31337`; none of it certifies mainnet bytes):

```bash
bun run stand:status
bun run test:persistence:cli       # signed checkpoint/WAL fixture, cold archive extraction and strict replay
bun run test:recovery:fast
bun run test:watchtower:smoke
bun run test:recovery:e2e          # wiped-browser tower restore
bun run test:dispute:fast
bun run test:rpc-settlement
```

Public-chain exit rehearsal (valueless Sepolia only; funded test signer in `PUBLIC_CHAIN_PRIVATE_KEY`):
`bun jurisdictions/scripts/public-proof-smoke.ts --jurisdiction=ethereum-sepolia` ([deployment.md](deployment.md)).

Store drill: one command copies the state folder of a stopped service and opens only the copy. Run it before every
update, and once a month on a second host with an extracted archive as `--state`.

1. Stop the owning service as in [Orchestrator shutdown ownership](#orchestrator-shutdown-ownership). Archive its whole
   state folder at once (`/var/lib/xln-mainnet`; on the testnet the folder in `XLN_MESH_DB_ROOT`). Every Runtime has
   `*-wal`, `*-history-views`, `*-storage-current` and any archived `*-wal-epoch-*` folders in it. Store the archive with its
   hash outside the host's failure domain, and note the height of every Runtime. The second host needs the same commit
   and the pinned Bun version. Verify the hash there, keep the sealed archive unchanged and work on an extraction.
2. Let the owner's secret manager deliver one JSON object with the seed of every Runtime on private stdin, from a
   protected file or a pipe. The names are free (letters and digits), the values are the seeds. The seed of the
   exchange's daemon is the custody seed followed by `:runtime`. Nothing prints or stores them.

   ```sh
   XLN_CHILD_SECRET_FD=0 bun run drill:stores --state "$state" --scratch "$new_folder" \
     --older-release "$HOME/xln-releases/$previous_commit" < "$private_seeds_path"
   ```

3. Require exit zero and compare the printed heights with the noted ones. Then remove the scratch folder: it holds a
   copy of all state. After a real restore, also compare the Runtime, Entity and Account roots and the balances with the
   source before you reopen traffic.

The command refuses a folder that a live process uses or that changes during the copy. It needs free space for one more
copy of the state. It compares every copied file and replays each TypeScript Runtime store from its last checkpoint to
the recorded state hash. It covers three cases:

- **Older release** (`--older-release`, a folder with its packages installed): that release opens the copies which this
  one wrote. `works` means the same height and state hash, `refuses` names its reason. In both cases this release must
  still read the same state afterwards. When the older release refuses, `deploy:mainnet:rollback` cannot start it on
  these stores: go forward with a fix.
- **Exchange:** `custody.sqlite` and the `daemon-db` beside it are one unit. Archive and restore them together, from one
  moment. The command audits the ledger and compares it with its daemon. A ledger older than its daemon can show money
  as free that a customer has already withdrawn; a newer one waits for payments which that daemon never made. It cannot
  see lost trades or native transfers, because no other store holds them. Hence never mix two archives.
- **Hub:** a copy is good for service only when no frame was signed after it, that is, when its height is the last height
  that the Hub reached before the loss. **Never let a Hub serve from an older copy.** No message brings the later frames
  back, neither engine can know that they are missing, and the Hub would sign a second state at a height that it has
  signed before. Each user keeps the newer state, refuses the second one and wins a dispute with it, but every Account
  that has moved since the copy stands still. Keep the Hub stopped and look for the newest store first: the disk itself,
  a disk snapshot or a replica. Without it, the users leave through the chain with the states in their wallets.

**Full disk:** a frame that does not reach the disk is not sent to anybody. The Runtime halts, the service stops after a
few attempts at most, and it refuses to start until 5 GiB are free (`XLN_MIN_DISK_FREE_BYTES`). Make space outside the
stores: old logs, releases and archives. Never delete a file inside a store. Then start the service again; it goes on
from the last committed frame.
`storage-real-crash-recovery.test.ts` rehearses this in a scratch folder under a file size limit.

To look at one store by hand, point `XLN_DB_PATH` at the absolute folder of a disposable copy that holds
`<runtime-id>-wal`. Opening LevelDB can change its files, so never do this on the archive. For the metadata only, run
`XLN_DB_PATH="$scratch_db_root" bun run debug:persistence --runtime-id "$runtime_id" --strict --json`. A replay from the
latest checkpoint also takes `{"runtimeSeed": "..."}` on private stdin, because inputs which the owner wrote may need the
identity of that Runtime:

```sh
XLN_DB_PATH="$scratch_db_root" XLN_CHILD_SECRET_FD=0 bun run debug:persistence \
  --runtime-id "$runtime_id" --verify --strict --json < "$private_envelope_path"
```

Require exit zero, `verification.ok`, the noted height and its recorded state hash. Missing state or an identity mismatch
stops a recovery.

Not yet executed for this revision: restore drill on a real production-format store, an off-laptop run, three
real-clock disputes on controlled EVM and native TRON chains (todo.md blockers 1, 2, 5).

### 6. Open items

| Item | State |
|---|---|
| Unsigned deployment packet / hardware signing for EVM | All stack CREATEs, binding and listing digests available. Signed Foundation Hankos and hardware signing **[open]** |
| Foundation board hardening after genesis (M-of-N, TRON) | **[open]** |
| EVM on-chain bytecode comparison | **[code]** Read-only protocol verification above. Mainnet receipts and comparison output are pending deployment. |
| Preparation/activation permission split | **[open]** ([deployment.md](deployment.md)) |
| Operator tool that deposits the listed reserves in one signed batch per chain | **[open]** |
| Way back to the previous release | **[code]** `deploy:mainnet:rollback`. No run on a real host yet. |
| Store restore drill on mainnet-format data, monitoring thresholds for mainnet | **[open]** |
| Production activation | **[open]** Public RPC preflight passed. Signing, deployment and canary receipts are pending. |

## Alert Rules

- Page immediately when `xln_core_ok == 0` for 2 minutes.
- Page when `xln_system_ok == 0` for 5 minutes, unless a planned deploy is active.
- Page when `xln_disk_free_bytes < 10GiB` or `xln_storage_ok == 0`.
- Page when any `xln_child_online{name=...} == 0` for 2 minutes.
- Page when `xln_tower_ok == 0` for 5 minutes. Warn when any `xln_tower_fee_answers{chain=...} < 5`. The testnet runs its
  watchtower as a process of its own: page there when `https://xln.finance/api/tower/healthz` gives no 200 for 5 minutes.
- Page when any `xln_chain_head_stalled{chain=...} == 1`: no deposit, withdrawal or dispute of that chain is seen.
- Page when `xln_degraded_count > 0` for 15 minutes. A batch that its chain does not confirm shows only here.
- Page when `xln_hub_mesh_ok == 0` for 5 minutes.
- Page when `xln_custody_ok == 0` for 5 minutes. The exchange starts again by itself after a crash or a halt, with a
  pause of one minute once the same failure repeats. The hubs keep running. `custody.unexpected_stop` in the log of
  `xln-server` names the reason.
- Warn when `xln_custody_unassigned_receipts`, `xln_custody_held_deposits` or `xln_custody_withdrawals_in_review` stays
  above 0 for 10 minutes: money at the exchange waits for its operator. `bun custody/operator.ts unmatched` lists the
  receipts. The same numbers are in `custody.waiting` of the operator's health answer, and they are absent when the
  exchange does not answer.
- Warn when `xln_process_rss_bytes` grows by more than 25% in 30 minutes.
- Warn when any `xln_storage_scan_truncated == 1`; increase scan budget before trusting tracked byte deltas.

## Triage

1. Snapshot current health and metrics:

   ```bash
   curl -fsS https://xln.finance/api/health > /tmp/xln-health.json
   curl -fsS https://xln.finance/api/metrics > /tmp/xln-metrics.prom
   ```

2. Check child process state:

   ```bash
   jq '.process.children[] | {role, name, online, pid, restartCount, lastErrorLine}' /tmp/xln-health.json
   pm2 status
   pm2 logs --lines 200
   ```

3. Check storage pressure:

   ```bash
   bun run debug:disk
   jq '.disk, .storage.tracked[] | {name, kind, currentBytes, bytesPerHour, scanTruncated}' /tmp/xln-health.json
   df -h /
   du -sh logs .logs playwright-report test-results db 2>/dev/null || true
   ```

   Test runners clean old generated artifacts by default before new runs.
   Use `XLN_KEEP_TEST_ARTIFACTS=1` only when preserving traces/videos/logs is
   intentional. Generated test artifacts are budgeted at 50 GiB by default via
   `XLN_TEST_WORKSPACE_MAX_BYTES`.

4. If a hub is down but the orchestrator is healthy, prefer an orchestrator-managed restart over killing child PIDs manually:

   ```bash
   pm2 restart xln-server # on a real-funds host: xln-mainnet
   sleep 10
   curl -fsS https://xln.finance/api/health | jq '{coreOk, systemOk, degraded, hubs}'
   ```

## Storage Recovery

- The `*-wal` Runtime WAL is authoritative for replay. The `*-history-views`
  database is a rebuildable inspection/UI index, never a commit authority.
- On startup, current state and history views reconcile from the WAL if either
  lagged after a crash. A secondary-database failure must not roll Runtime back.
- `storage.epochMaxBytes` is the byte trigger for a full storage epoch rotation.
  The normal runtime default is `100 MiB`; smaller values belong only in
  explicit rotation tests and smoke drills. The Runtime writes a full snapshot,
  seeds and verifies a fresh WAL + `*-storage-current` epoch DB, archives the
  closed WAL verbatim at `*-wal-epoch-<start>-<end>`, and serves historical
  reads transparently through mounted archives until pruned with
  `cutOffRuntimeHistory`.
- Treat `*-wal` as the recovery source of truth. Preserve both `*-wal` and
  `*-history-views` during incident investigation; the latter can be rebuilt,
  but contains useful evidence about materialization progress.
- For high-load hub drills, use the rotation benchmarks:

  ```bash
  bun run bench:radapter:hub10k:rotation
  bun run bench:radapter:hub1m:rotation
  ```

  The 1M drill should show `rotationProbe.snapshotDocs == rotationProbe.liveDocs`, `rotationProbe.nextRetainedHistoryBytes == 0`, read p99 under the script cap, durable-write p99 under the script cap, and peak RSS under the configured cap.
- If health reports storage verification failure, keep the DB directories intact and collect:

  ```bash
  tar -czf /tmp/xln-storage-incident.tgz db data/storage-health-history.json logs .logs 2>/dev/null || true
  ```

- Do not change `XLN_TS_ACCOUNT_WORKERS` between `0` and any other value on an existing store. The two modes order some
  Account work differently, so a WAL written in one mode may not replay in the other. The number of workers may change.
- Do not delete `db/` or `.logs/e2e-*` during incident capture unless the release owner explicitly approves it.

## Release Check

Use `bun run gate` during development. Pushes and pull requests run the Runtime
catalog and non-browser CI checks. For the final SHA, `bun run gate:predeploy`
includes the wallet and full browser E2E. The GitHub workflow also offers a
manual `release` input for running the wallet matrix on CI.

Before declaring a deploy healthy:

```bash
bun run gate:ci
bun run soundcheck
bun run test:e2e:fast
bun run test:rpc-settlement
bun run security:audit-pack
bun run prod:health
```

Use `bun run deploy:prod` for the canonical production rollout. It keeps the
public testnet chains, runtime, mesh and custody state. `bun run deploy:prod:reset-mesh`
deletes all of them before bootstrapping.

Before a public-net release candidate, also run:

```bash
bun run gate:release
bun run soak:release   # optional
```

For the public-testnet launch envelope in the current `AGENTS.md` scope,
with one tower and three hubs, use the existing operator gate below. The owner
removed the global monetary cap on 2026-10-11; these historical command names
do not restrict participation or imply guaranteed unsecured recovery.

```bash
bun run gate:capped-testnet:preflight
bun run gate:capped-testnet
```

`gate:capped-testnet` writes a JSON report under `.logs/gates/` and runs the
one-hour capped soak, which a release does not need. If any step fails, fix the root cause, commit the fix,
and start the capped gate again from a fresh release-candidate commit.
