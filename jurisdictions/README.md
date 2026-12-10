# xln jurisdiction contracts

The only production deployment path is the chain matrix, which deploys and
verifies the complete immutable contract graph in one operation:

```sh
bun run compile
bun run deploy:chains:testnet
bun run deploy:chains:mainnet --dry-run
```

The mainnet dry-run checks the configured RPCs and tokens. After reviewing the
exact deployment artifacts and transactions, the owner can explicitly run
`bun run deploy:chains:mainnet --yes` with the configured deployer key.
The flag confirms this invocation. The Ethereum path recompiles before deployment.
The owner must independently verify the signed bytes against the reviewed packet.

The matrix records each completed chain before starting the next. Once all
selected chains succeed, `--write-jurisdictions` merges their deployment
records into the local registry as pending. Activation requires a separate
reviewed configuration change. Replacing an existing target requires `--replace`.

Do not invoke Hardhat Ignition or individual deployment scripts directly.
They cannot produce the complete cross-chain release evidence required by the
runtime readiness gate.
