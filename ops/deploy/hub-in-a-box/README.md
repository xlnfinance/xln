# XLN Hub-in-a-Box

Run an independent XLN hub node and Watchtower on the public testnet with Docker Compose, bounded log
rotation, and isolated durable volumes. Once the node is built, both services start in under five
minutes. The node is the same as in [`xlnfinance`](../../../packages/npm/xlnfinance/README.md).

## Quick Start

Use a Linux server with Bun 1.4.3, Node 22.13 or newer, and Docker. Run every command in the root of the checkout.

1. Build the node once, on this server, because its native modules depend on the platform:

```bash
for dir in . frontend jurisdictions ui; do (cd "$dir" && bun install --frozen-lockfile); done
bun scripts/release/build-xlnfinance-package.ts
(cd packages/npm/xlnfinance && bun install --frozen-lockfile --production)
```

2. Create `ops/deploy/hub-in-a-box/.env`, readable only by you:

```bash
XLN_BIND_HOST=127.0.0.1
XLN_HUB_PORT=8080
XLN_TOWER_PORT=8095
XLN_WATCHTOWER_PRIVATE_KEY=0x...
XLN_WATCHTOWER_ALLOWED_DEPOSITORIES=<chainId>:<depositoryAddress>,...
XLN_WATCHTOWER_FEE_RPCS=<chainId>=<rpcUrl>,...
```

The Watchtower pays the network fee of a counter-dispute from the account of this key. Create a new
account for it and give it test funds for fees only.

3. Start both services and check them:

```bash
docker compose -f ops/deploy/hub-in-a-box/docker-compose.yml up -d
curl -s http://127.0.0.1:8080/api/health
curl -s http://127.0.0.1:8095/healthz
```

4. Set up the owner of the node in the terminal. Then follow "Host a hub" in the
   [`xlnfinance` guide](../../../packages/npm/xlnfinance/README.md#host-a-hub) with the same prefix:

```bash
docker compose -f ops/deploy/hub-in-a-box/docker-compose.yml exec xln-hub bun packages/npm/xlnfinance/bin/xln.js hub --derive-cli
docker compose -f ops/deploy/hub-in-a-box/docker-compose.yml exec xln-hub bun packages/npm/xlnfinance/bin/xln.js hub status
```

To use the wallet of the node from your own computer, forward the port with
`ssh -L 8080:127.0.0.1:8080 <server>` (the second number is `XLN_HUB_PORT`), run the same command with
`open` instead of `hub status`, and open the printed link within one minute. The wallet of a container
cannot ask for test money. Get it in the public wallet and pay it to this node.

## Optional settings in `.env`

| Name | Meaning |
| --- | --- |
| `XLN_BIND_HOST` | Host interface for published ports. Defaults to `127.0.0.1` so neither service is exposed on `0.0.0.0`. Keep it on loopback and place TLS termination in front before public exposure. |
| `XLN_EVM_RPC_URL` | Your own endpoint of the chain on which the node starts. By default the node uses the one in the list of networks. |
| `XLN_TRON_RPC_URL` | Your own endpoint of the TRON networks in the list, for example `https://nile.trongrid.io`. It must also serve `/jsonrpc`. |
| `XLN_JURISDICTIONS_PATH` | Your own list of networks instead of the list of the public testnet. See below. |
| `XLN_RELAY_URL` | Another relay than `wss://xln.finance/relay`. The node has its own: `ws://127.0.0.1:8080/relay`. To let other people use it, set its public address, for example `wss://hub.example.com/relay`, and route only `/relay` through your TLS reverse proxy to `XLN_HUB_PORT` (or run a separate relay-only listener). |
| `XLN_WATCHTOWER_ALLOWED_RPC_URLS` | Comma-separated endpoints that the Watchtower may use, instead of its built-in list. |
| `XLN_WATCHTOWER_TRUSTED_PROXIES` | Comma-separated addresses of your own reverse proxies, as the Watchtower sees them. Only a proxy named here, or one on loopback, may name the real client; otherwise all people behind it share the limits of one address. |
| `XLN_WATCHTOWER_TRON_CHAIN_IDS` | Extra self-hosted TRON chain ids. The public TRON networks are built in. |

## Your own list of networks

`XLN_JURISDICTIONS_PATH` is a path inside the container. Because the full repository checkout is not
mounted into `xln-hub`, mount your custom JSON file explicitly (for example via a
`docker-compose.override.yml` read-only bind mount such as
`./my-networks.json:/config/my-networks.json:ro`) and set `XLN_JURISDICTIONS_PATH=/config/my-networks.json`.
It has the form of `jurisdictions/jurisdictions.json`,
but every endpoint in it must be a complete address with `https://`. The node starts on the active network
with `"primary": true`.

To start on Ethereum Sepolia with TRON Nile beside it, copy that file, give `ethereum-sepolia` the values
`"status": "active"` and `"primary": true`, give `tron-nile` the value `"status": "active"`, and set the others to
`"status": "pending"`. The contracts in the list must be those of this checkout. Choose the list before the
first start, because the store of the node belongs to its networks. The Watchtower serves such a network
only when its endpoint is in `XLN_WATCHTOWER_ALLOWED_RPC_URLS`.

## After a restart of the testnet

When the testnet is started anew, the log of `xln-hub` says `STORAGE_SCHEMA_MISMATCH` or `no code on chain`, and
the container starts again and again. Set the old store aside. Nothing is deleted, and the keys stay in use:

```bash
docker compose -f ops/deploy/hub-in-a-box/docker-compose.yml stop xln-hub
docker compose -f ops/deploy/hub-in-a-box/docker-compose.yml run --rm --no-deps xln-hub mv /data/hub/testnet/db "/data/hub/testnet/db-old-testnet-$(date +%F)"
docker compose -f ops/deploy/hub-in-a-box/docker-compose.yml up -d
```

## Security Notes

- Neither container mounts the repository root or `ops/deploy/hub-in-a-box/.env`. `xln-hub` mounts only `ops/deploy/hub-in-a-box/start-hub.js` and `packages/npm/xlnfinance` read-only (`:ro`), and `xln-watchtower` mounts only `core`, `jurisdictions`, `node_modules`, `package.json`, and `tsconfig.json` read-only (`:ro`).
- Both containers run as non-root UID/GID `1000:1000` (`bun`) with `init: true`, `read_only: true` (plus `/tmp` `tmpfs`), `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, and explicit memory/CPU limits. On Linux hosts where Docker creates root-owned named volumes on first start, initialize ownership once for `1000:1000` before starting.
- All host port bindings default to `127.0.0.1` (`XLN_BIND_HOST`). The redundant full-API `8090:8080` port mapping is removed; route only `/relay` via TLS reverse proxy (Caddy or Nginx) to `XLN_HUB_PORT` (or run a separate relay-only listener) before exposing it to other people.
- The stores and the keys of the node are only in the Docker volumes `xln_hub_data` and `xln_tower_data`. Back them up and keep them private.
- Place TLS termination (Caddy or Nginx) in front of ports `8080` and `8095` before you expose them to other people.
- Never write private keys or mnemonics into `docker-compose.yml`. Keep `.env` on an encrypted volume, or let your KMS put `XLN_WATCHTOWER_PRIVATE_KEY` into the environment of `docker compose`.
