# XLN Hub-in-a-Box

Run an independent XLN Hub and Watchtower node in under five minutes with Docker Compose, bounded log rotation, and isolated durable volumes.

## Quick Start

1. Create `.env` next to `docker-compose.yml`:

```bash
XLN_EVM_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com
XLN_TRON_RPC_URL=https://nile.trongrid.io
XLN_HUB_PORT=8080
XLN_RELAY_PORT=8090
XLN_TOWER_PORT=8095
```

2. Start both services:

```bash
docker compose -f ops/deploy/hub-in-a-box/docker-compose.yml up -d
```

3. Verify live health:

```bash
curl -s http://127.0.0.1:8080/api/health
curl -s http://127.0.0.1:8095/healthz
```

## Security Notes

- Mounts the repository read-only (`:ro`) and isolates mutable WAL/SQLite storage inside named Docker volumes (`xln_hub_data`, `xln_tower_data`).
- Place TLS termination (Caddy or Nginx) in front of ports `8080` and `8090` before exposing your Hub to public peers.
- Never bake private keys or mnemonics into `docker-compose.yml`; provision signer secrets via stdin/file-descriptor handoff or an encrypted KMS volume.
