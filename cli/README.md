# xln CLI wallet

In-process terminal wallet for xln. Mirrors the frontend account workspace
(open / pay / receive / swap / move / lending / history / manage) without the
landing page or 3D graph.

## Quick start

```bash
# from repo root
bun cli/xln.ts onboard
bun cli/xln.ts          # interactive TUI
bun run xln -- status
```

## Orchestration tests

Uses the same stack boot as `local-prod-smoke`:
`local-test-port-lease` → `scripts/start-anvil.sh` → `scripts/start-anvil2.sh` → `scripts/start-server.sh`.

```bash
XLN_HLT_ENGINE=ts bun run test:cli:orchestration
```

## Commands

| Command | Purpose |
|---|---|
| `xln` | Interactive wallet TUI |
| `xln onboard` | Demo / mnemonic / BrainVault identity |
| `xln status` | Accounts + capacity bars |
| `xln hubs` | Discover hubs (`/api/hubs` + local gossip) |
| `xln open <hub>` | Open hub account |
| `xln pay <to> <amount> [--mode instant\|async\|trusted\|direct] [--hub <id>]` | Defaults to Instant. Trusted routes through one gateway even if you have a direct Account. Direct requires an Account with the recipient. |
| `xln receive` | Invoice / deep link |
| `xln swap --hub <id> --give <token> --want <token> --amount <give> --want-amount <want>` | Place same-j swap offer |
| `xln move r2c\|r2r\|r2e` | Put a move of your Reserve into the batch |
| `xln orders`, `xln cancel <orderId>` | Your open orders; ask the hub to withdraw one |
| `xln dispute show\|start\|finish <entityId>` | What would come back and from where; leave an Account without the other side. `start` needs `--yes`, and only `xln batch sign` sends it |
| `xln batch [show\|sign\|clear]` | What waits for your signature; `sign` sends it to the network |
| `xln lend state --hub <id> [--token <id>]` | Read the bank's terms and your positions |
| `xln lend offer\|borrow --hub <id> --amount <amt> --term <term> --rate <percent> [--token <id>]` | Save or borrow for a term such as `1h`. The rate is the minimum you accept for savings or the maximum you accept for a loan. |
| `xln lend close --hub <id> [--savings <id>] [--token <id>] [--yes]` | Take savings back. An early end that costs the interest needs `--yes` |
| `xln lend repay --hub <id> [--loan <id>] [--amount <amt>] [--token <id>]` | Repay a loan, by default all that is due |
| `xln history` | Newest events of this wallet, with the reason of every refusal |
| `xln settings --bars twin` | Closed vs twin ASCII bars |
| `xln daemon` | Unix-socket daemon for agents |

Amounts are in whole tokens (`12.5`) or in base units with an `n` (`12500000n`). The
number of decimals comes from the token list of the network, so a token that was
listed yesterday works, and one that is not listed is refused.

## Bars

- `closed` — canonical `deriveDelta().ascii` (`-` credit, `=` collateral, `|` delta)
- `twin` — out/in shells like the frontend capacity bar

```bash
xln settings --bars twin
```

## Mainnet / testnet

Defaults to `https://xln.finance` for `/api/jurisdictions` and `/api/hubs`
(same sources as the frontend). Relative RPC paths like `/rpc` resolve against
`XLN_API_BASE`.

Fresh `importJ` requires an RPC that can serve
`entityRegistryDeploymentBlock` history (archive). Pruned public RPCs fail loud:

```text
RPC_ENTITY_REGISTRY_DEPLOYMENT_ORIGIN_UNAVAILABLE
```

Use a local mesh for development:

```bash
# terminal A
bun run dev

# terminal B
export XLN_API_BASE=http://127.0.0.1:8080
bun cli/xln.ts onboard --mode demo
bun cli/xln.ts
```

Production / mainnet:

```bash
export XLN_API_BASE=https://xln.finance
```

## Agent / shared daemon

```bash
xln daemon                 # holds in-process runtime + ~/.xln/daemon.sock
xln pay 0x… 1 --token 1    # routes via daemon when socket exists
xln pay 0x… 1 --local      # force one-shot in-process session
```

Every command goes through the daemon while it runs, also `history` and `lend state`.
The TUI needs the wallet for itself: stop the daemon first. On the socket the amounts
are text in the same form (`amountText`, `creditText`, `giveAmountText`, `wantAmountText`).

`xln pay` reports `queued` only after the RuntimeInput is durably committed.
That is command acceptance, not proof that the recipient was paid; inspect the
payment activity in the wallet Runtime for the later terminal outcome.

Wallet secrets live encrypted in `~/.xln/wallet.json`. Runtime DB under `~/.xln/db` (or `XLN_DB_PATH`).
