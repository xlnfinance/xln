# xln deployment

This is the canonical deployment document for xln.

The commands below deploy the public **testnet**. `deploy:prod` keeps the chains
and stores; `deploy:prod:reset-mesh` deletes them. Neither is a mainnet rollout or
rollback procedure. Do not use them for a funded network. The real-funds stack has its own command, host, state and
secrets: [ops-runbook.md](ops-runbook.md#start-and-update-the-real-funds-stack). A mainnet release still requires an immutable verified
candidate, explicit network/contracts/signing authority, preserved WAL and a
recovery drill against that candidate. Reverting an executable alone does not
prove that its storage format can read the current WAL.

## Promotion order

1. Use a clean checkout on main. Run `bun run gate:core` before the integrator pushes.
   Deployment commands never publish source. Require the current GitHub main tip. Check the latest `build-and-test.yml` push run
   for this exact SHA on GitHub main. A pending run, API error or failed rerun blocks rollout.
2. Run `bun run gate:predeploy` for release integration, browser E2E, native TRON and
   watchtower recovery. Retain the partial receipt. Obtain rollout authority separately.
3. On the approved testnet run `bun run deploy:prod`. Use a clean deployment checkout without untracked files, including outside the release paths. The launcher checks GitHub before
   remote work and on direct production starts. The public API needs no credentials.
   Incomplete responses, including more than 100 matching runs, fail closed. If blocked, inspect Actions and retry only after success on the same clean SHA.
4. Verify live source and topology after a backend rollout. Check the wallet artifact hash
   separately. A frontend-only rollout cannot establish backend parity. On failure stop promotion,
   preserve logs and WAL, and use the approved storage-compatible rollback plan.
5. `bun run gate:paths` includes live health for the deployed SHA. A release requires the
   full `bun run gate:mainnet` on that clean candidate. Testnet approval
   never grants authority to activate mainnet or move real funds.

## Mainnet release authority — owner decision 2026-10-10

Codex prepares the release; Egor approves activation of the exact reviewed build
on `xln.finance` and signs Ethereum/TRON deployment transactions himself.

The review packet identifies the source commit, immutable artifact hashes,
destination, public identities, contract transactions, effective production
configuration, verification results and recovery/rollback procedure. Secret
values are excluded. Approval applies to these exact artifacts and settings;
rebuilding or changing the packet requires renewed approval before activation.

This boundary includes wallet frontend assets as well as signing Runtime and
service code. Preparing/uploading an inactive candidate does not authorize
switching live traffic, restarting into that candidate or executing transactions.
Rollback targets must be reviewed for compatibility with current durable state.

Production access must enforce this separation: a preparation account must not
also have unrestricted root or permission to replace active code, service units
or the release verifier. This is the agreed authority model, not a claim that
the existing root-based testnet deployment scripts already enforce it.

### Current-contract exit rehearsal

After deploying and verifying the current Sepolia stack, the operator command is:

```bash
bun jurisdictions/scripts/public-proof-smoke.ts --jurisdiction=ethereum-sepolia
```

Configure the funded test signer's `PUBLIC_CHAIN_PRIVATE_KEY` locally. The command
checks canonical linked bytecode before approval or deposit, signs the asset proof
before funding, waits for the real dispute deadline, verifies exact reserve recovery
and withdraws to the signer. Default amounts are atomic token units: deposit 1,000,
settle 100 to the controlled counterparty, allocate 850 collateral and withdraw 50.
Both Entities are controlled by the test operator; this is enforcement evidence,
not independent customer activity.

For a fresh pair with no reserves or debts, `--unsecured-claim=150` additionally
proves 100 collected from the counterparty's free reserve and a 50-unit debt row
owed to the signer. If the secured rehearsal ran first with the same signer, use
250 instead: that counterparty now has another 100 reserve units. Inspect the
reported `collectedUnsecured` and `remainingDebt`; a signed claim is not guaranteed
repayment. Existing outstanding debts cause rejection before another transaction,
so a completed debt rehearsal requires settling its debt or using a fresh test pair
before repeating it. Never use these controlled test identities as customer accounts.

Local real-clock coverage lives in
`core/__tests__/network/jurisdiction/public-proof-smoke.test.ts`; automatic offline
defense is exercised in
`core/__tests__/security/watchtower/watchtower-rpc-last-resort.test.ts`.
Passing local Anvil tests does not replace the public Sepolia receipts and tower drill.

## Wallet-managed launch — owner scope 2026-10-10

The owner creates one BrainVault wallet and manages XLN from the wallet UI.
The earlier requirement to manually create two vaults below is superseded;
service key provisioning remains an implementation responsibility, not a second
manual owner onboarding flow. The owner's seed stays local. Service operating
keys remain separate from the owner's signing authority, and preparing a release
does not authorize its activation.

Launch jurisdictions are Ethereum and native TRON; XLNC was removed from launch scope by the 2026-10-18 and
2026-12-02 release scope in [AGENTS.md](../../AGENTS.md) and [todo.md](../../todo.md). A jurisdiction is the network
execution field, not an individual stack. Each launch stack has its own EP,
Depository, Foundation Entity #1 and onchain shares. Ordinary companies are
multisig Entities in the existing EP, with onchain shares. See
[the current XLNC scope and first gas boundary](../xlnc-soft-mainnet.md#owner-decisions--2026-12-19).

## BrainVault provisioning package — earlier proposed design 2026-10-10

Status: design for the owner to review, not an implemented exporter or approved
production release. The authority boundary above is already agreed. No seed,
credential, contract transaction or production service is created by this document.

### Owner-held material

Create two independent BrainVault vaults locally using a reviewed build:

- Owner vault: owner-held deployment/funding keys and explicitly selected
  governance signers. Constructor recipients and Entity boards bind governance;
  the transaction deployer is not assumed to possess every administrative power.
- Mainnet infrastructure vault: the root used locally to derive service-specific
  material. It is distinct from all testnet roots and is never provisioned to a
  production orchestrator.

Retain the exact BrainVault spec, original name, factor/shard count, recovery
inputs and an offline recovery copy of each resulting mnemonic. Names/cost
presets must not be guessed during recovery. Re-derive on a fresh trusted local
session and compare the public fingerprints before funding. Keep cold recovery
material outside the agent-accessible workspace and production hosts.

The exporter must reuse canonical key derivation and record the exact role-to-
derivation mapping. Existing mesh Runtime roles use `runtime:H1`, `runtime:H2`,
`runtime:H3` and `runtime:MM`; corresponding radapter credentials are separate
from financial signers. Any missing tower/export role mapping must be specified
and tested before real identities are provisioned, rather than invented at boot.
An export format update must not silently select new identities.

### Package ownership

The following names describe proposed artifacts, not current CLI outputs:

| Artifact | Contents | Recipient |
|---|---|---|
| `public.json` | Package schema, deployment identity, role/derivation metadata, expected Runtime and Entity IDs, public signer/encryption keys, network-qualified addresses, service endpoints and secret-slot names | Owner, Codex and verifier |
| `recovery.private` | Root recovery material, exact derivation inputs/mapping and instructions for recovering each service | Owner only; encrypted/offline storage |
| Per-service secret payload | Only that role's Runtime/signing/encryption material and required credentials; no owner/infrastructure root or sibling seeds | Owner transfers directly to the intended host's provisioning service |
| `release.json` | Source SHA, executable and frontend asset digests, effective public config digest, chain/contract bindings, selected TS/Rust engine, evidence references and compatible rollback target | Owner, Codex and verifier |
| Runtime recovery bundles | Existing encrypted signed checkpoint/journal representation plus freshness metadata | Independent backup storage; owner/service recovery decrypts |

`public.json` and `release.json` never contain private keys, mnemonic words,
passphrases, bearer tokens, secret-bearing RPC URLs or hashes of secret contents.
Expected public identities establish the secret-to-role match. Sensitive RPC
credentials are referenced by slot; their values use the private provisioning path.

Each hub keeps its Ethereum/TRON Entities in the intended owning Runtime; the
two network legs are not accidentally deployed as unrelated Runtime owners.
The market maker owns its own capital and key scope. No managed end-user custody
service is implicitly enabled by provisioning the official hubs.

Tower receives its own operational key, encrypted backups and narrow signed
last-resort appointments. It receives no wallet mnemonic or general spend key.
An authorized breach/reveal can unlock the appointment payload; this is distinct
from access to ordinary encrypted backup contents.

### Creation through first launch

1. Prepare and review the local exporter, public schema and exact derivation
   mappings with disposable seeds. Prove repeat export, wrong-role rejection and
   recovery before requesting any real secret.
2. Owner creates the two vaults and verifies their fresh-session recovery locally.
   Export the public manifest; Codex can prepare deployment from public data alone.
3. Establish separate preparation and activation permissions on `xln.finance`.
   Codex can stage inactive artifacts and inspect redacted diagnostics, but cannot
   read service credentials, submit privileged Runtime commands, change active
   frontend/code/config, service units, proxy routes or the release verifier.
   Unrestricted root access would invalidate this separation.
4. Owner verifies the host fingerprint independently and provisions each role
   directly over authenticated SSH via stdin. Do not pass secrets in argv,
   command history, chat, git, build context, logs or RuntimeInput/WAL. The host
   installer recomputes public identities and rejects a mismatch, duplicate role,
   wrong deployment or unexpected overwrite before starting a service.
5. Service credentials are durable host-protected files/credentials readable by
   the intended service. Use the existing inherited secret pipe or native secret
   file interface at startup. The proposed default is automatic restart of the
   already-approved release; this requires service secrets to remain recoverable
   on that host. Host root compromise can expose its hot keys. Restart never
   authorizes a new release, new identity, database reset or secret rotation.
6. Freeze one verified release. Codex supplies per-network deployment payloads
   with constructor arguments, signer/recipient, fee/resource bounds, expected
   contract code and transaction dependencies. Owner signs locally. After each
   dependency is mined, bind its actual address and verified code to the next
   payload and final configuration; do not guess addresses or reuse signatures
   across networks. Foundation/governance recipients are reviewed explicitly.
7. Owner approves the final artifact/configuration digests after contract
   bindings are known. A host-side activation mechanism verifies that approval
   and those exact bytes. Changes require a new approval; activation does not
   rebuild from mutable source or fetch a new latest image.
8. Start the approved services with real network adapters, testnet reset/faucet
   routes disabled and the existing durable state preserved. Verify network IDs,
   Runtime/Entity/signing identities, contract bindings, relay connectivity and
   independent backup/tower health. Fail closed on any mismatch.
9. Owner funds the explicitly reviewed gas/resource and liquidity addresses.
   Run agreed-value real-network payment, swap, move, dispute and recovery
   journeys. Operational Runtime signatures are automatic under its canonical
   rules; the owner does not manually sign every routed payment. A submitted
   transaction or healthy process alone is not a completed financial operation.
10. Enable the public entry point after the required evidence is green. Preserve
    release receipts, transaction hashes, current state and recovery evidence.
    Subsequent updates repeat the immutable-candidate/owner-approval procedure.

### Loss, recovery and updates

Seed recovery restores keys, not the latest Account balances or commitments.
Restore the same service identity with its authentic, sufficiently fresh
checkpoint/WAL or existing encrypted recovery bundles, then check roots, money
and outstanding deliveries before reopening financial traffic. The role mapping
is required: opening the infrastructure root as a normal wallet does not restore
all derived service Runtimes. Missing state is a loud recovery failure, never
permission to bootstrap a fresh wallet or zero a live database.

Keep backup data outside the production host's failure domain. A tower on the
same machine cannot defend against that machine's total outage. Independently
hosted tower operation is recommended; shared-host keys are not independent
security domains merely because their filenames differ. Key compromise requires
the applicable signed rotation/revocation process, not a directory rename.

### Existing support and implementation gaps

Existing primitives: mesh child derivation, BrainVault fingerprint checks,
private child-process secret pipes, native secret-file loading, signed encrypted
Runtime recovery bundles and scoped tower appointments. The BrainVault node
custody path deliberately persists its mnemonic on the node; it must not be
used to derive the cold owner/infrastructure vaults.

The real-funds start reads one secret file per service and no root seed
([ops-runbook.md](ops-runbook.md#start-and-update-the-real-funds-stack)).

Still required: the local exporter and owner provisioning flow; enforced
preparation/activation permissions and owner approval verification; and a
recovery drill for the mainnet stack. Existing `deploy:prod` remains
public-testnet-only and must not be used to implement this plan with real funds.

## Scope

This doc covers:
- the production nginx surface on `xln.finance`
- runtime + relay + custody process expectations
- the anvil/testnet bootstrap path
- the minimum verification steps after deploy

For live health, alerting, and storage incident response, use
[ops-runbook.md](ops-runbook.md).

## Deployment Topology

### Public surface

- `https://xln.finance/` and `https://app.xln.finance/` serve the frontend
- `https://xln.finance/api/*` proxies to the core/orchestrator server
- `https://xln.finance/ws` upgrades to the runtime WS surface
- `https://xln.finance/rpc` proxies to local anvil/RPC
- `/c` and `/c.txt` expose the plain-text context surface for LLMs and quick reads

### Local services

- core/orchestrator HTTP + WS: `127.0.0.1:8080`
- relay: `127.0.0.1:9000` when deployed separately
- anvil RPC: `127.0.0.1:8545`
- custody dashboard/service: `127.0.0.1:8087`
- custody daemon/runtime: `127.0.0.1:8088`

## Production Nginx Notes

Canonical file location:

```text
/etc/nginx/sites-enabled/xln
```

Required capabilities:

1. Serve the built frontend over HTTPS.
2. Proxy `/api/` to the runtime server.
3. Proxy `/ws` with WebSocket upgrade headers.
4. Proxy `/rpc` and `/rpc2`...`/rpc8` to the orchestrator RPC safety filter.
5. Serve `/c` and `/c.txt` with permissive CORS and aggressive no-cache.
6. Preserve the frame-ancestor policy expected by app and custody surfaces.

RPC JSON compression belongs to `scripts/deployment/nginx/configure-rpc-nginx.ts`.
It updates both RPC locations in the application host, preserves other directives
and hosts, and requires the orchestrator upstream at `127.0.0.1:8080`. The
orchestrator still enforces its method allowlist, 128-call batch limit, 256 KiB
request limit and 8 MiB decoded response limit before Nginx compresses the body.
The upstream must emit one valid JSON media type; a duplicated `Content-Type`
value prevents MIME-based compression.

Production frontend rollout applies this bounded configuration after installing
the web artifact. For a checked configuration-only release:

```bash
bun run deploy --remote root@xln.finance --rpc-proxy-only --production
```

This path backs up the site, runs `nginx -t` before reloading Nginx, and restores
the previous site on validation/reload failure. It does not build, restart Runtime
services, reset stores, or invoke the broader custody/recovery configuration
maintenance. Verify identity versus gzip decoded bytes, actual public startup,
and unchanged backend process/storage evidence after rollout.

### Required proxy surfaces

```nginx
location /api/ {
    proxy_pass http://localhost:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection 'upgrade';
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location /ws {
    proxy_pass http://localhost:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location = /rpc {
    proxy_pass http://localhost:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 300s;
    proxy_connect_timeout 75s;
}

location ~ ^/rpc[2-8]$ {
    proxy_pass http://localhost:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 300s;
    proxy_connect_timeout 75s;
}
```

### `/ui/` — the React wallet

The canonical platform deployment builds both `frontend/build` (landing and
observer) and `ui/dist` (React wallet) from the same checked main commit. The React
build uses `NODE_ENV=production`, `base=/ui/` and the same-origin API/relay. Its
runtime and Account worker bytes must match the landing/observer bundles.

```bash
bun run deploy:prod:frontend
```

This builds on the caller, packages both current roots, and installs the web
artifact through the one platform deployment path. It creates no UI worktree.
Remote checkout preparation refuses local edits, hidden index flags and divergent
history; it only fast-forwards main to the exact published SHA. Unsupported old
single-root archives are rejected before either current generated build changes.

The canonical Bun static handler owns `/ui/`, deep-route reloads, `/ui/runtime.js`
and `/account-worker.js`. Platform deployment includes
`scripts/deployment/nginx-wallet.conf` in the existing application host; its
`^~ /ui/` route takes precedence over the generic static asset regex and forwards
to that handler. The worker has an exact route, and `/ui` redirects with its query
intact. The plain address `/app` opens `/ui/`. With a query it opens the page that keeps
the tools, such as the observer at `/app?observer=1`. The installer rejects ambiguous hosts or competing wallet routes. Do not
install an alias to a separate wallet checkout. API/relay authorization, TLS and
other hosts remain unchanged; compare the active configuration before rollout.

A current artifact is not proof of readiness: retain its matching build, browser,
financial and recovery evidence. The central signed release scope includes `ui/`;
a wallet source change participates in the same release authority as Runtime.

### `/c` and `/c.txt`

Keep both endpoints:

- `/c` for direct text display
- `/c.txt` for explicit download

Both should have:
- `Access-Control-Allow-Origin "*"`
- no-cache headers
- UTF-8 text content type

### Custody upstream note

If custody serves HTTPS on `localhost`, nginx must proxy with TLS to
`https://127.0.0.1:8087` and disable local cert verification for that upstream.
If custody is configured as plain HTTP on loopback, normal `http://127.0.0.1:8087`
proxying is fine.

## Process Model

### PM2-managed services

Recommended expectation:

- `xln-server` for the core/orchestrator (`xln-mainnet` on a real-funds host)
- `xln-custody` for the custody stack when enabled
- `xln-anvil` for local anvil/testnet if used
- `xln-relay` only if relay is still deployed as a separate process

If relay is already absorbed by the main server path, do not keep an extra
relay deploy path alive just because an older doc mentioned it.

### Relay deployment

If relay remains separate:

```bash
pm2 start core/node/network/relay/standalone-server.ts \
  --name xln-relay \
  --interpreter bun \
  -- --port 9000 --host 127.0.0.1
```

Expose it through nginx if a public `/relay` endpoint is still required.

### Anvil / testnet bootstrap

Typical local/prod-like bootstrap:

```bash
pm2 start scripts/operations/start-anvil.sh --name xln-anvil --interpreter bash
pm2 save
```

Runtime startup should set the RPC path explicitly:

```bash
export ANVIL_RPC=http://localhost:8545
export USE_ANVIL=true
```

## Deploy Ownership Rules

- do not rely on legacy auto-redeploy cron drift
- deploy from an explicit operator/release script
- keep the repo clean before deploy except approved runtime data outside git
- after deploy, verify health instead of assuming a process restart means success
- `bun run deploy:prod` and `deploy:prod:runtime` roll out code and keep the chains, runtime, mesh and custody state
- after a healthy testnet rollout the host keeps two releases, named by `healthy` and `previous` in `~/xln-releases`: their
  folders there and the state their resets closed (`.switch-<commit>` beside the stores). Older recorded ones are removed.
  A SHA-named folder that these files no longer name is reported as `DEPLOY_TESTNET_FOLDER_LEFT`, keeps a retirement
  marker (`.stale-since-<name>`), and stays for `XLN_TESTNET_STALE_RELEASE_HOURS` (default 24h) after leaving
  `healthy`/`previous` (and while its `.switch-<name>` directory is newer than that window) before automatic removal.
  Non-SHA folders stay until a person removes them
- `bun run deploy:prod:reset-mesh` is the only command that rebuilds the public testnet from clean chains and stores
- PM2 restarts a failing `xln-server` or `xln-watchtower` after 1 s, then 1.5 times later each time, at most every 15 s
- a rollout ends only its own PM2 processes; it never ends a process by name or port, so test stands on the host keep
  running, and a stack port that another process still holds fails the rollout with that process's pid and program
- a dedicated Custody seed is the file `<rdb>/secrets/custody.seed`, read by the server itself: a regular file of the
  server's user with mode exactly 600, never a symlink (hard links are allowed; `CUSTODY_SEED_FILE_UNSAFE`); without the
  file Custody derives from the mesh root seed. No shell reads it: a seed in `XLN_MESH_RUNTIME_SEEDS_JSON`,
  `XLN_MESH_ROOT_SEED`, `XLN_RUNTIME_SEED` or `XLN_MESH_RADAPTER_AUTH_SEEDS_JSON` stops a rollout before it ends
  anything (`ROLLOUT_ENVIRONMENT_CARRIES_RUNTIME_SEEDS`), and a Custody seed in `XLN_MESH_RUNTIME_SEEDS_JSON` stops
  every start except a test stand that names no file (`XLN_EPHEMERAL_TESTNET=1`; `CUSTODY_SEED_ENV_FORBIDDEN`)
- the Custody ledger records the entity it was created with: the first Custody step of a start claims the
  `custody_entity` row in one transaction, before the Custody daemon exists. A seed that derives another entity stops
  with `CUSTODY_IDENTITY_MISMATCH`, a ledger with any row and no pin with `CUSTODY_LEDGER_UNPINNED`, a pin of another
  shape with `CUSTODY_LEDGER_PIN_MALFORMED`, a `-wal`, `-shm` or `-journal` file whose ledger is gone with
  `CUSTODY_LEDGER_REMNANT`. Such a refusal keeps only the exchange down: the hubs run, health stays red and the start
  is tried again every minute. Only `deploy:prod:reset-mesh` deletes the ledger
- before a rollout ends the serving stack it asks the claim program (`custody/identity/claim.ts --check`) whether the
  seed files the next start will read make the entity the ledger holds; a forgotten, swapped or damaged
  `custody.seed` stops it with `ROLLOUT_CUSTODY_IDENTITY_UNPROVEN` and every process still running
- the debug dump of a failed rollout prints named fields of the PM2 process list and never a process environment

## Verification Checklist

After deploy:

```bash
nginx -t
systemctl reload nginx
pm2 status
curl -fsS https://xln.finance/api/health | jq '{coreOk, systemOk, degraded}'
curl -fsS https://xln.finance/api/metrics | grep -E 'xln_(core_ok|system_ok)'
curl -I https://xln.finance/c
```

If anvil/testnet is part of the environment:

```bash
curl https://xln.finance/rpc \
  -X POST \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}'
```

If public relay remains enabled:

```bash
curl -i -N \
  -H "Connection: Upgrade" \
  -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" \
  -H "Sec-WebSocket-Key: test" \
  https://xln.finance/relay
```

Expected result: `101 Switching Protocols`.

## Troubleshooting Priorities

1. nginx config sanity: `nginx -t`
2. PM2 child health: `pm2 status`, `pm2 logs --lines 200`
3. public health surface: `/api/health`, `/api/metrics`
4. disk pressure and log growth
5. anvil/RPC responsiveness
6. relay connectivity only if relay is still a separate concern
