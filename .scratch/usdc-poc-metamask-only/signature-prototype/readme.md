# Local MetaMask signature compatibility probe

Can the current Account admission and Depository accept an EIP-712 signature
from MetaMask as an XLN Hanko? The probe sends three typed requests to the
official extension and exercises each owning verifier on local Anvil (`31337`).
The prototype fields are experimental. A protocol decision must define the
final typed schema and verifier changes.

## Run

Use Bun, Anvil, Playwright Chromium, and the unpacked, verified MetaMask
13.59.0 Chrome release from the [approval probe](../approve-prototype/readme.md).

```sh
bun run stand:status
bun run stand:run --reason 'MetaMask XLN signature probe' -- bun .scratch/usdc-poc-metamask-only/signature-prototype/run.ts /path/to/unpacked/extension
```

The runner creates an ephemeral wallet and imports it in a fresh Chrome profile.
It selects the local network before requesting account access and obtains all
three signatures through `eth_signTypedData_v4` and the extension UI. The fixture
runner separately signs the existing raw digests for positive controls and to
provide valid auxiliary dispute witnesses for the Account inputs. The browser
receives only public signing requests. The runner deletes the profile on exit.

## Observed result

Repository base `d3f82671d`, MetaMask `13.59.0.0`, Anvil `31337`.
Each wallet signature recovered the same expected EOA. The existing TS Hanko
verifier accepted each envelope when explicitly given the EIP-712 digest. The
owning entry points each recomputed the current protocol digest and rejected
the wallet signature.

| Proof | MetaMask signature at the owning entry point | Raw-digest control |
| --- | --- | --- |
| Batch Hanko | `Depository.processBatch.staticCall` reverted `E4`. The wallet Entity nonce stayed `0`. | Actual submission committed nonce `1` and credited `300` atomic units to the receiver. |
| AccountFrame proposal | `applyAccountInput` returned `ACCOUNT_INPUT_FRAME_HANKO_INVALID`. | The same Account input with the native frame signature committed height `1`. |
| AccountFrame ACK | `applyAccountInput` returned `ACCOUNT_INPUT_ACK_CERTIFICATE_INVALID`. | The same pending frame committed height `1` with the native ACK signature. |

The two Account vectors used distinct `1/1` and `2/2` lazy Entities of the same
EOA. Verification of the typed digest rejected changes to the chain, contract,
Entity, expected signer board, and operation payload. The batch checks changed
the batch hash and nonce independently. The Account checks changed the frame
hash, switched proposal and ACK purpose, and tried the other Entity of the same
wallet. These checks exercise the candidate message bindings at the cryptographic
verification boundary. Session deadlines and full-journey signing remain under
the [specification](../spec.md#verification-and-acceptance).

The canonical control batch receipt hash was
`0xc4543ee32dd2f6604132aae66c8e711e9e60c09a79a827c3f76237224cecf5d5`.
The EIP-712 batch digest was
`0xa696e1f1aac0ba886265c8b71641e13b53a6fcd3ec2894fee3696e4d8ed71fc3` and
the canonical batch digest was
`0x7aa99bcff3979e0485d26e89e6edc5d68fb58ed80f175685a6323f5bfb6dbb88`.
The next protocol decision is how TypeScript and Solidity will reconstruct
and verify the same digest that MetaMask signs.
