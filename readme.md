# xln — Cross-Local Network

Two parties can pay, swap assets or lend by signing updates to a shared
account. They set credit limits and decide how much collateral to lock.
A hub can route a payment across several accounts. Each pair keeps its own
signed state and can take a dispute to the settlement chain.

[Five-minute overview](docs/intro.md) · [Payment flow](docs/implementation/payment-spec.md) · [Documentation](docs/readme.md)

## Quick start

```sh
bun install --frozen-lockfile
bun run dev
```

Open the local URL printed by the dev server on port `8080`.
The [wallet](ui/) runs at `/ui/`; [frontend](frontend/) holds the site and the network observer.
Both share the [TypeScript runtime](core/runtime.ts).
Use local test funds. [Open release blockers](todo.md) track mainnet work.

## Follow a payment

1. A wallet submits an intent. The [runtime](core/runtime/frame/process.ts)
   orders it with incoming messages and chain observations.
2. An [entity](core/entity/consensus/input/consensus.ts) authorizes the
   operation and routes it to the appropriate bilateral accounts.
   [Pathfinding](core/pathfinding/) supplies candidate routes.
3. Each [account](core/account/consensus/index.ts) checks the proposed
   [balance change](core/account/tx/apply.ts) and agrees on a signed state
   with its peer.
4. The runtime [commits the frame](core/node/storage/commit/commit.ts)
   before the [network layer](core/node/network/) sends its outputs.

See the [state machines](docs/core/rjea-architecture.md) for the full
transition rules and [BrainVault](brainvault/README.md) for key derivation.

## Contract architecture

| Entry point | Responsibility | Linked libraries |
| --- | --- | --- |
| [EntityRegistry](jurisdictions/solidity/EntityRegistry.sol) | Registers entities, boards and governance shares | [HankoVerifier](jurisdictions/solidity/HankoVerifier.sol) verifies signatures |
| [Depository](jurisdictions/solidity/Depository.sol) | Holds reserves, collateral, debts and dispute records | [DepositoryOps](jurisdictions/solidity/DepositoryOps.sol) checks batches, moves tokens and handles dispute evidence. [Court](jurisdictions/solidity/Court.sol) settles accounts. [HashLadderRegistry](jurisdictions/solidity/HashLadderRegistry.sol) records reveals. |

[ClauseEvaluator](jurisdictions/solidity/ClauseEvaluator.sol) evaluates conditional payments,
swaps and loans during settlement. The Depository holds ERC-20, ERC-721 and
ERC-1155 assets at one address. Each EVM and TRON component must leave 500 bytes
free within 24 KiB of deployed code. [Size checks](core/jurisdiction/adapter/stack-manager/artifacts.ts)

## Verify a change

```sh
bun run contracts:sync     # regenerate contract artifacts and TypeChain after Solidity changes
bun run test:contracts     # Hardhat
bun run contracts:tron:compile  # check the separate TRON build
bun run test:e2e:fast      # wallet flows
bun run check              # repository checks
```

Run `bun run xln1000` for [engineering metrics](docs/xln1000.md).
The [mainnet acceptance gate](docs/mainnet-acceptance-gate.md) defines the
evidence required for a release. See [VERSION](VERSION) and the
[release manifest](docs/releases/manifest.json) for published versions.

[AGPL-3.0](LICENSE) · [xln.finance](https://xln.finance)
