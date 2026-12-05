# xln — Cross-Local Network

**Make existing financial accounts provable.**

xln starts with the structure of existing finance: Jurisdictions, Entities and
bilateral Accounts (J/E/A). It makes their state replicable and verifiable, and
their account obligations signed and disputable on programmable J-machines.
The Reserve-Credit Provable Account Network (RCPAN) combines chosen credit,
collateral and programmable conditions in one account model.

**MML: by 2050, make the accounts supporting 51% of world value provable.**
Ordinary payments and swaps update accounts locally; the underlying jurisdiction
enforces registration, collateral, settlement and disputes. World value coverage,
economic turnover and technical throughput are separate measurements.

## Start here

1. [xln in five minutes](docs/intro.md) — existing finance, J/E/A, MML and the
   three protections: proof, collateral and Delta Transformers.
2. [Unified Financial Theory](docs/core/10_UFT.md) — the financial model and
   its implementation through xln.
3. [RCPAN invariant](docs/core/12_invariant.md) — the bilateral financial bound.
4. [Runtime → Entity → Account → Jurisdiction](docs/core/rjea-architecture.md) —
   the canonical implementation model.
5. [Documentation index](docs/readme.md) — theory, specs, runtime, security,
   operations, and release evidence.

For comparisons, read [the architecture argument](docs/competitors.md).
Implementation and release claims require evidence about the actual candidate.

## Repository map

```text
xln/
├── core/                         # Canonical TypeScript engine & node infrastructure
│   ├── account/                  # Bilateral state machine, consensus, dispute proofs
│   ├── entity/                   # Entity quorum consensus, routing, board/control authority
│   ├── runtime/                  # Single-writer loop, mempool, WAL stages, j-submit, delivery
│   ├── books/                    # PayBook, SwapBook (same-J & cross-J), LendBook
│   ├── protocol/                 # Shared binary codecs, unit brands, crypto, invariants
│   ├── hanko/                    # Recursive threshold signature encoding & verification
│   ├── jurisdiction/             # J machine schemas + RPC/TRON/BrowserVM adapters & watchers
│   ├── node/                     # Storage (LevelDB/WAL/snapshots), P2P/WS relay, API, orchestrator
│   ├── pathfinding/              # Multi-hop route & liquidity search
│   ├── extensions/               # Cross-jurisdiction boundary extensions
│   ├── presentation/             # 3D Universe / RCPAN state projections
│   ├── support/ config/ types/   # Pure utilities, shared constants, cross-layer types
│   └── qa/ scenarios/ scripts/ __tests__/
│
├── rscore/crates/                # Rust engine (H1 accelerator; secondary post-v1)
│   └── abi/ batch/ crypto/ engine/ entity-kernel/ hanko/ process/ protocol/ runtime/
│
├── jurisdictions/                # Solidity settlement & dispute stack + deploy scripts
│   └── solidity/                 # Core J contracts, math/, interfaces/, custody/, mocks/
│
├── ui/                           # Flagship React wallet (/ui/)
├── frontend/                     # Competing Svelte wallet (/app) & static contract artifacts
├── brainvault/                   # Standalone memory-hard deterministic key derivation package
├── cli/                          # Terminal CLI entrypoints
├── custody/ proofs/ tests/       # Custody helpers, formal proofs, browser & E2E suites
├── docs/ audits/ tools/ scripts/ # Specs (xlnc-pq-architecture.md), audit registry, CI/checks
├── ops/ packages/ patches/       # Deploy/nginx ops, shared packages, toolchain patches
└── release/ native/ lab/ design/ agents/ types/ .archive/
```

`core/runtime.ts` is the narrow public facade. Core behavior belongs to its
owning Runtime, Entity, or Account module; physical I/O remains outside the
deterministic state-machine transitions.

## Contract architecture

```text
  Off-chain Signed Proof / Hanko (EOA 65B or recursive board ERC-1271)
                                   │
         ┌─────────────────────────┴──────────────────────────┐
         ▼                                                    ▼
┌─────────────────────┐      authorizes tokens       ┌──────────────────────┐
│ EntityRegistry.sol  │ ───────────────────────────► │ Depository.sol       │
│ - Board & shares    │                              │ - Collateral & debts │
│ - Foundation voting │◄──── binds share ledger ──── │ - Batch settlement   │
│ - Governance delays │                              │ - Dispute lifecycle  │
└────────┬────────────┘                              └───┬───────┬───────┬──┘
         │ verifies recursive signatures                 │       │       │
         ▼                                               │       │       │
┌─────────────────────┐                                  ▼       │       ▼
│ HankoVerifier.sol   │ ◄───── checks signatures ── ┌─────────┐  │  ┌──────────────────────┐
│ + HankoCodec.sol    │                             │Court.sol│  │  │HashLadderRegistry.sol│
│ + HankoEncoding.sol │                             │(Account │  │  │- Cross-J HTLC/pull   │
└─────────────────────┘                             │ logic)  │  │  │  reveal witnesses    │
                                                    └────┬────┘  │  └──────────────────────┘
  Custody & Limits                                       │       ▼
  ┌─────────────────────────┐   ┌───────────────────────┐│  ┌──────────────────────┐
  │ NftCustody.sol          │   │ DepositoryBounds.sol  ││  │ ClauseEvaluator.sol  │
  │ + GovReserveCheckpoints │   │ (FIFO & dispute caps) ││  │ (HTLC & swap clauses)│
  └─────────────────────────┘   └───────────────────────┘│  └──────────────────────┘
```

Public testnet deployments configured in `jurisdictions/jurisdictions.json`:
- `ethereum-sepolia` (`chainId: 11155111`) · `tron-nile` (`chainId: 3448148188`)
- `tempo-moderato` (`chainId: 42431`, demo deploy with `USDT`, `WETH`, `USDC`, `WBTC`)

## BrainVault: standalone module used by XLN

[BrainVault V1](brainvault/README.md) is an independently packable, installable,
and auditable memory-hard wallet-derivation module. It has its own package,
frozen [byte specification](brainvault/docs/spec-v1.md), vectors, native sources,
binaries, manifest, CLI, and tests entirely inside `brainvault/`; it does not
import XLN runtime, storage, network, frontend, or consensus code.

XLN is one consumer. Its terminal onboarding, browser wallet creation, remote
runtime adapter, and recovery tests call BrainVault's public derivation and
worker interfaces. Engine choice and XLN state never enter the frozen root.

Run and audit only BrainVault without starting XLN:

```bash
cd brainvault
bun install --frozen-lockfile --ignore-scripts
bun ./brainvault --smoke
bun ./brainvault
```

The exact minimal and expanded reading paths are in BrainVault's
[audit surface](brainvault/README.md#auditor-entrance-five-files-603-lines). Coding agents must
also load its package-local [contract](brainvault/AGENTS.md).

## Quick start

```bash
bun install
bun run dev
open https://localhost:8080
```

The canonical release identity is [VERSION](VERSION), mirrored by
`package.json`. Do not infer the current version from prose or historical
changelog entries.

## Architecture

```text
RuntimeInput
  ├─ RuntimeTx[]
  └─ routed EntityInput[]
      └─ EntityTx[]
          ├─ accountInput → exact child AccountInput
          └─ financial intent → local AccountTx[] admission
```

Each live replica follows one deterministic transition law:

```text
(previous replica, input) → { next replica, outputs }
```

- Runtime is the single writer and owns WAL commitment before external effects.
- Entity certifies organization-level state and routes exact child inputs.
- Account owns bilateral financial mutation, proposals, ACKs, and dispute proof.
- Jurisdiction enforces registration, collateral, settlement and disputes;
  J adapters bring verified jurisdiction observations into Runtime inputs.
- Outputs move upward as deterministic data; network and chain I/O begin only
  after the enclosing Runtime frame is durable.

The complete vocabulary and ownership rules are in
[the canonical cascade guide](docs/core/rjea-architecture.md).

## Key commands

```bash
bun run dev                 # full local stack
bun run check               # repository verification gate
bun run build               # browser runtime bundle
bun run test:e2e:fast       # focused browser/full-stack bar
bun run test:e2e:full       # complete E2E suite
bun run test:contracts      # Solidity tests
```

Use Bun throughout the repository. Solidity and frozen-core changes have
separate owner-controlled integrity gates.

## Auditor reading path

1. [Architecture comparison](docs/competitors.md)
2. [Canonical cascade](docs/core/rjea-architecture.md)
3. [Payment and HTLC flow](docs/implementation/payment-spec.md)
4. `core/runtime/frame/process.ts` — Runtime transition and WAL ordering
5. `core/entity/consensus/input/consensus.ts` — Entity transition entry
6. `core/account/consensus/index.ts` — bilateral Account consensus
7. `core/account/tx/apply.ts` — financial validation and mutation dispatch
8. `core/node/storage/commit/commit.ts` — durable Runtime commit boundary

Audit reports and release artifacts are evidence about particular bytes and
dates. They are not live architecture documents and are not a substitute for
reading the current canonical path.

## Readiness score (XLN-1000)

Measured via `bun tools/xln1000/cli.ts --ledger` on commit `6214d9e20`
(`total: 229.5 / 1000` with local QA ledger, `191.8 / 1000` tree-only,
`ci: off`, `vetoes: none`):

```text
Total Readiness: [█████░░░░░░░░░░░░░░░]  229.5 / 1000  (ceiling w/o CI/J/D/M: 461.0)

Axis                           Score / Max     Bar          Notes
─────────────────────────────────────────────────────────────────────────────────────────
R  Reclaimability                0.0 / 200   ░░░░░░░░░░   Needs --ci on Studio (ceiling 134)
J  Journey reality               0.0 / 150   ░░░░░░░░░░   Needs React E2E ledger + public J
X  Exit economics               45.2 / 120   ████░░░░░░   Worst exit+counter $364.95 (17.8k/d)
H  Evidence honesty             69.1 / 120   ██████░░░░   193/270 clean runs; +24 waiting --ci
K  Kernel size & clarity        47.1 / 100   █████░░░░░   148,470 closure LOC; 26 infra edges
S  Single canonical path        52.0 /  90   ██████░░░░   329 extra helper defs remain
F  Feedback latency              0.0 /  90   ░░░░░░░░░░   Missing timed check/unit/lock-ahb logs
P  Process weight               16.1 /  50   ███░░░░░░░   75.8 process lines/kLOC; 276 scripts
D  Public-J reality              0.0 /  40   ░░░░░░░░░░   Pending Sepolia/TRON real-clock exits
M  MML edges (unaffiliated)      0.0 /  40   ░░░░░░░░░░   0 unaffiliated USD-days on ledger
```

Recompute anytime with `bun run xln1000` or `bun tools/xln1000/cli.ts --ledger --ci`.

## Release and operational status

- [Active work and blockers](todo.md)
- [Minimum remaining work and accepted timing policy](docs/launch-design.md#minimum-remaining-work--owner-alignment-2026-09-30)
- [Current status](docs/status.md)
- [Mainnet release bar](docs/mainnet.md)
- [Mainnet acceptance gate](docs/mainnet-acceptance-gate.md)
- [Signed release manifest](docs/releases/manifest.json)
- [Security evidence](docs/security/)

These sources intentionally remain separate from the architecture verdict.

## License

AGPL-3.0 · [xln.finance](https://xln.finance)
