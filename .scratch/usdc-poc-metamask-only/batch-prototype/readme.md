# Local MetaMask E2R probe with the preserved batch ABI

This probe commits a MetaMask E2R wire to the Runtime WAL, restarts the writer,
and publishes the recovered wire through `processBatch(bytes,bytes,uint256)`
on an isolated Anvil deployment.

## Run

Use the repository's Bun, Anvil, canonical Solidity build artifacts, Playwright
Chromium, and the unpacked [MetaMask 13.59.0 release](https://github.com/MetaMask/metamask-extension/releases/tag/v13.59.0).
The [approval probe](../approve-prototype/readme.md) records the verified
extension archive checksum.

```sh
bun run stand:status
bun run stand:run --reason ticket07-metamask-e2r-wal-restart --timeout-ms 180000 -- bun .scratch/usdc-poc-metamask-only/batch-prototype/run.ts /path/to/unpacked/extension
```

The runner deploys the current generated artifacts through `createJAdapter` and
`deployStack`. It checks the Depository artifact against TypeChain, matches the
deployed code size to the artifact, and reports the linked runtime hash. A fresh
Chrome profile uses one ephemeral MetaMask account for both Entity certificates.
The canonical TypeScript codec builds and reads the deposit payload. The digest
computed by TypeScript must match the independent `eth_signTypedData_v4` payload
and the digest emitted by `HankoBatchProcessed`. The local RPC forwards the
ERC-20 approval and hands the E2R wire to the prepared Runtime attempt.

## WAL before publication

The probe uses a native fixture signer to certify the Entity frame and create
the initial J attempt through `e2r`, `j_broadcast` and `retryJSubmit`. It checks
that the attempt's compact Hanko equals the actual MetaMask Hanko byte for
byte. It then reopens the checkpoint without the payer key. The local gateway
binds the signed EVM wire to the original attempt, payer, stack, nonce, call,
and fee limits. Runtime commits `recordJPreparedTransaction` with the exact
wire and derives the fee limits from the signature. The runner reads the
record before opening the fence for the canonical J outbox.

On 2026-12-05, base `d3f82671d`, MetaMask `13.59.0.0`, Anvil chain `31337`,
Runtime frame `5` persisted all `1335` signed bytes. The upstream RPC recorded
zero E2R sends before WAL commit and one after it. An exact gateway retry
returned the same hash with zero additional sends. The mined transaction in
block `26` matched the WAL bytes and credited `1000000` atomic units (1 USDC)
once through `0x7a4ef025`. `HankoBatchProcessed` matched the TypeScript digest
and Entity nonce `1`. Reusing the Entity nonce reverted `E2`.

| Identifier | Value |
| --- | --- |
| J attempt | `0x7e2315ca08b86cf940d2e05cec00325f0b2ecb2e4bb9941cc87d18b8b733f1dd` |
| E2R transaction | `0xfaacf7e24340644370afbaa2b146e05848bae5aa2dc4fa2618f7b6e0eabd04e3` |
| Signed batch digest | `0xeaad3ccf759190d717336674150796c0fbd92b79a81e59fb0c28253f8b8193bc` |

The [PoC specification](../spec.md#publication-and-recovery) describes the
hosted gateway handoff.

## Runtime restart before publication

On 2026-12-05, base `d3f82671d`, MetaMask `13.59.0.0` and Anvil chain `31337`,
the commit process wrote `recordJPreparedTransaction` at frame `5` and stopped
on `SIGKILL` before the outbox opened. Anvil recorded zero E2R sends and the
payer's pending EVM nonce remained `1` at the cut. The replacement process
received the payer address and the original WAL path. It opened checkpoint `4`
without the payer key and recovered all `1335` signed bytes from frame `5`.

Replay on the original WAL with 1 TS worker matched the read-only copy with
4 TS workers. The R/E/A roots and ordered event, effect and outbox digests
matched. The replacement's canonical J outbox sent the original wire once.
The receipt in block `26` credited `1000000` atomic units (1 USDC), and the
Runtime committed `recordJSubmitResult` at frame `6`. An exact gateway retry
returned the same hash without another upstream send. The Entity nonce was
`1` and a repeat at that nonce reverted `E2`.

| Identifier | Value |
| --- | --- |
| J attempt | `0x24b46b205239352bd4f4dfaa35bc1af70ce34181e60ca22173b1f61ca077c1a2` |
| Recovered E2R transaction | `0x9a43346255a44367b35c78391fa14744a5eee087c0ed2bb5d0640ef8e31acab4` |
| Signed batch digest | `0x2eef90adc92011d4d74e822d4ff309985c296748ae2859505e6f2708dfb7643e` |

The rerun after migrating Entity frame and dispute proof signatures credited
`1000000` atomic units in block `26` through selector `0x7a4ef025`. The two
worker runs matched after restart. Anvil recorded one E2R send, Entity nonce
`1`, and `E2` for the consumed nonce. The receipt and TypeScript agreed on
digest `0x6fbccae0765134814a3512a67d0b09a2a92511797c32c6b1e77610a38fbe3e7a`.
The receipt transaction was
`0x3e156b21ffb84d058bd2fd96ef2381ef3e69553c0ebe56e23478e06d23320f11`.

## Observed result

2026-12-04, `testnets_deploy` working tree on base `d3f82671d`, MetaMask
`13.59.0.0`, Anvil chain `31337`. The runner deployed the canonical generated
artifacts through the TypeScript RPC adapter. The artifact and TypeChain
Depository bytecode matched.

- The MetaMask E2R mined successfully in block `26` through selector
  `0x7a4ef025` with a 65-byte Hanko and used `154490` gas. The `1/1` Entity
  reserve advanced from `0` to `1000000` atomic units (1 USDC) and its nonce
  from `0` to `1`. The sender's token balance fell from 1 USDC to zero.
- The receipt's `HankoBatchProcessed` matched the Entity, nonce and TypeScript
  EIP-712 digest. Repeating the exact call at the consumed nonce reverted `E2`
  and left the reserve at 1 USDC.
- The `2/2` Entity's signature passed `eth_call`. Its reserve and nonce stayed
  at zero. Substituting the certified Entity, encoded Entity, batch amount or
  nonce reverted `E4`.

| Identifier | Value |
| --- | --- |
| Depository build ID | `solc-0_8_37-062b2997bfc638ccd19b4b25d8b3760535c17309` |
| Linked Depository runtime | `23930` bytes, `0xf875337e143016c061ae76c92e61de8dab3825764665a04598fc8770835f56ec` |
| Approval transaction | `0x663ab3b9da325cbe98498c6f0ee795da7a24f4aeb6c6d245896c978e83dd8867` |
| E2R transaction | `0x2e2a154f3c3ff416e837a894692293148172d2b392e230f62abda5a8c759c28b` |
| Signed batch digest | `0x6fcb453917866b5ebf28c9b5700ead985e2207bd7ce2913a1fd8eba0bbbf85bd` |

### Mined E2R on two local stacks

On local Anvil chains `31337` and `31338`, one MetaMask `13.59.0.0`
account signed a batch for its `1/1` Entity on the first stack and its
`2/2` Entity on the second stack. Each browser connection used its
stack's local RPC. Both receipts used selector `0x7a4ef025` and credited
`1000000` atomic units (1 USDC) exactly once. Each emitted one
`HankoBatchProcessed` event with the TypeScript digest and Entity nonce
`1`. Reusing either nonce reverted with `E2`. Substituting signatures
between stacks or wrapping the second signature for the other Entity
reverted with `E4`. The two opposite-Entity reserves remained zero.

| Chain | Entity board | E2R transaction | Signed digest |
| --- | --- | --- | --- |
| `31337` | `1/1` | `0x22a23bc36b1e7e04902070d89358c70522697b3c53fa27b6ca0a31c0f7567bf1` | `0xa2a817c52198a21310ecc53f4d7d2bc0e9501c8b650d60abe27330f71c92f61b` |
| `31338` | `2/2` | `0x8e457de231e44a97d03c4dcf86682902ecd54b9a985821a7d531ff1c840208a4` | `0x162a70e75495165483ddfa812ad65e4d8741872e678bd5d0869b38c771dd2383` |

The [hosted Account check](../issues/07-metamask-eip712-xln-signatures.md#second-local-jurisdiction)
records WAL evidence for the `2/2` Entity on the second stack.

### Hosted 2/2 E2R through WAL

On local Anvil chain `31338`, MetaMask `13.59.0.0` signed the
`EntityCommand`, Entity frame and profile certificates, the
`DepositoryBatch`, and the EVM transaction for the `2/2` Entity. The
hosted Runtime used an independent technical identity. The wallet key was
absent from both Runtime processes. The test fixture funded the ephemeral
wallet and set its ERC-20 allowance before the E2R flow.

The canonical hosted API committed the certified Entity frame in Runtime
WAL frame `2` and the exact wallet wire in `recordJPreparedTransaction`
at frame `4`. The probe sent `SIGKILL` after that commit with the outbox
fenced and confirmed zero sends to Anvil. The replacement process opened
the same WAL, published the exact wire once, and committed
`recordJSubmitResult` in frame `5`. The J-watcher was paused for the probe.

The receipt used selector `0x7a4ef025` and credited `1000000` atomic units
(1 USDC). The only `HankoBatchProcessed` event matched the TypeScript digest
and Entity nonce `1`. Reusing that Entity nonce reverted with `E2`. After
the restart, a fresh wallet session retried the same certified command and
received the original Runtime receipt. An exact raw-transaction retry
returned the original EVM hash without another send.

Read-only replay of the same WAL from checkpoint `1` with `1` and `4`
TypeScript workers matched all four replayed Runtime frames and their ordered
outbox digests. Both runs checked the stored wallet signatures and the
`2007` signed EVM bytes.
Ticket 08 owns [keyless J-prefix recovery](../issues/08-watcher-and-wal-replay-without-wallet-key.md#scope).

| Identifier | Value |
| --- | --- |
| Entity | `0x25839b38d0222d9e4b40add24e5fbba8afb170db9606035f584e6798a964bc04` |
| J attempt | `0x745d73e6a83c01d34e72bc40cc76cbab5099317a9d9debece152eef744e579f0` |
| E2R transaction | `0x6b4b8d90767bbd1a0e4e6cf27776f2968551b3edc705c641155be79f4daed2a9` |
| Signed batch digest | `0x54b2ed62a04ab26e55a76d64c1810b87da6135be7ed5f73c2496ffa8745828e7` |
| Receipt | Block `34`, status `1`, gas used `169059` |
