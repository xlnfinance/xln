# Local approval WAL prototype

Can a browser submit a signed `approve` through the XLN RPC, with publication
released by the committed server WAL after a process restart?

The runner deploys the XLN stack and its registered test USDC on local Anvil
(`31337`). The official MetaMask mode imports an ephemeral test account through
the extension UI in a fresh Chrome for Testing profile. The page requests
`eth_sendTransaction` through the injected MetaMask provider. The gateway
receives `eth_sendRawTransaction` and reuses the Runtime approval reducer,
persisted frame journal, and canonical replay path. The gateway receives only
the public account address and signed transaction bytes from the wallet flow.
The runner deletes the temporary Chrome profile after the probe.

Run from the repository root with Bun, Anvil, Playwright Chromium, and the
unpacked, verified [MetaMask 13.59.0 Chrome release](https://github.com/MetaMask/metamask-extension/releases/tag/v13.59.0).
The official `metamask-chrome-13.59.0.zip` used here had SHA-256
`82ce5b5d0093ecb966fba05a195aa7b310554c65d30c502ebf852b0eefdfd55c`.

```sh
bun run stand:status
bun run stand:run --reason 'official MetaMask approval WAL prototype' -- bun .scratch/usdc-poc-metamask-only/approve-prototype/run.ts --metamask /path/to/unpacked/extension
```

The emulated provider mode supplies its own `window.ethereum` for a quick
regression run against the same Anvil and WAL path.

```sh
bun run stand:run --reason 'local browser approval WAL prototype' -- bun .scratch/usdc-poc-metamask-only/approve-prototype/run.ts
```

The runner owns the stand for the duration of the probe. It uses
`127.0.0.1:8080` for the page and gateway and temporary storage for the server
WAL. The three stops kill only the probe gateway child process. The headless
runner opens MetaMask's own notification page to drive wallet confirmations
when a native confirmation window is unavailable.

## Observed result

Local candidate based on `d3f82671d`, MetaMask `13.59.0.0`, Chrome for Testing
`156.0.8078.4`.

| Interruption | Verified outcome |
| --- | --- |
| Before WAL commit | The restored Runtime has no accepted approval and the payer nonce is still zero. The runner retains the original signed bytes and resubmits them. |
| After WAL commit, before publication | The payer nonce is still zero. On restart the server reads the exact bytes from frame 3 and publishes them without another browser request. |
| After upstream acceptance, before reply | The next process reconciles the original hash. An explicit repeat returns that hash and leaves the upstream send count at one. |

The run recorded zero upstream sends before commit, one upstream send in
total, and one successful receipt. The Depository allowance is exactly 1 USDC
and the user's token balance is still 1 USDC. Reloading the browser shows the
same committed hash. The MetaMask receipt hash on this local chain was
`0x5df3666829aa45837be337563bd1f43429da90fb2e88563dbaa1c9ce198a5017`.

The first MetaMask attempt connected the site before adding the network.
`eth_sendTransaction` failed with 4100, consistent with the upstream report.
Adding and selecting the XLN RPC network before requesting account access
let the same fixture complete the probe. [MetaMask issue #47773](https://github.com/MetaMask/metamask-extension/issues/47773).

The selected MetaMask RPC route on Ethereum Sepolia and Arbitrum Sepolia and
the production signing and authorization boundaries require evidence under the
[accepted publication checks](../issues/04-wal-before-metamask-publication.md#answer).
