# Release handoff

## Latest verified live boundary (`2026-12-27`, SHA `e1f75b318`)

- **Live on `xln.finance` and `bridge.xln.finance`:** `e1f75b31810ecc5b742ded3c154f92996b0a5646` (Waves A -> B -> C1 -> C2 -> D1 -> D2 -> E -> F -> G).
- **CI:** `build-and-test` `#52074967187` (8/8 active jobs `success`, including portable `brainvault` shard) and `pages` `#52074964443` (`success`).
- **Quorum & M3 verification:** Wave G 3/3 unanimous `APPROVE` on `e1f75b318` (Claude Opus 5.6 + GPT-6.3 Astra + Gemini Neon XHigh, 0 P0/P1/P2); M3 `32/32` targeted (`274` expects), `ui` `tsc` + `665/665` (`134` files) + `check:i18n`, `bun run check` EXIT 0 (`gates=41+4+2`, `SOUNDCHECK_OK gates=10`, `check:state-machine-size` `over100=0/0`, `custody` `243/243` / `8,464` expects), `test:release-integrity` `82/82` (`1,024` expects) + `ReleaseHanko 1 passing`.
- **Live health:** Vultr loopback `prod-health-smoke.ts` passed (`run=2211`, `elapsedMs=16199`, `openIncidents: 0`, `hubCount: 3`, `hubMeshOk: true`, `marketMakerOk: true`, `towerCount: 1`, `startupPhase: "offers-ready"`, `storageOk: true`, `source.dirty: false`, `height: 756`, `18G` free); `https://bridge.xln.finance/api/health` returned `ok: true, reconcile: { ok: true, error: null }, reserveAheadOfFinalized: false`; `HTTP_UI=200`, `HTTP_BRIDGE=200`.
- **Open owner decision (Release 4 contracts):** Solidity bytecode sits near EIP-170 on live M3 (`Depository` `23,930 B` / `646 B` headroom, `EntityRegistry` `23,171 B` / `1,405 B`, `Court` `22,608 B` / `1,968 B`; `DepositoryOps` has `10,259 B` free), and `Court.sol:450` hardcodes a `block.chainid` floor table returning `0` on XLN/Tempo/`31337`. Updating Solidity changes canonical runtime bytecode checked by `assertCanonicalRpcContractStack`, so live testnet redeploy waits for explicit owner approval.
- **Open owner decision (BrainVault release rebuild/tag):** `brainvault/tests/native-build.test.ts:91` fails on M3 solely because Apple clang drifted (`clang-2100.3.34.2` vs Sep 4 prebuild `94385b809`); two fresh local rebuilds match byte-for-byte. Prebuilds remain untouched pending owner-authorized BrainVault release rebuild/tag.
- **Open mobile verification:** Capacitor Android builds React `native/dist/mobile-wallet`, `assertSyncedMobileWallet` verifies `.js`/`.css` inline SHA-256 post-sync, and `initializeNativeShell` is now wired in `ui/src/bootstrap.tsx` / `ui/src/native/shell.ts` with deep-link routing in `ui/src/App.tsx`; physical signed APK and Xcode/iPhone device testing remain open follow-ups.

## Integrator review of release 3 on 25 December 2026

This is an integrator review under the exception for the current public testnet in [AGENTS.md](../AGENTS.md). This handoff limited the exception to the rollout of 20 December. The integrator uses it again for release 3 on the same testnet, because the owner ordered this release to be finished and put out. It is not a quorum and no quorum is claimed. No fresh Claude, Gemini or Astra reviewed it, and no model read the complete release or its final commit. Kimi K3.1 Pro, GLM 5.3, Grok 4.7 and DeepSeek V4 Pro read single changes from a text without tools: they saw the diff and our description of the tests, and ran nothing.

| Change | Answers | Objection and what closed it |
|---|---|---|
| Orders between networks on a Hub with two Entities, ten commits up to `9d44cf3a8` | Kimi and GLM agree, Grok and DeepSeek object | DeepSeek: the Rust round counter could overflow after 2^64 rounds. Not reachable in practice, no change. Grok: a command of a second device whose number is already used is dropped. True in both engines. The person is not told, only a log line says it. Open for release 4. |
| A Hub stopped itself on a setup and a fill in one command, `d70f0f5de` | GLM agrees, three object | One output could still hold both. `69836da33` now splits by single items. In round two three agree. Grok expects two commands of another kind to be joined. The decoder in front of this code makes only one kind. |
| Payments and orders beside a dispute, `b2ac003bf` `79892ca20` `1db8dcc40` `e1ceddd1c` | GLM agrees with all, Kimi and DeepSeek object to one each, Grok gave no verdict | Kimi: a waiting payment with a lock ended without a report. Closed by `5b5f64ff6`. DeepSeek: the two engines word a dropped answer differently after a dispute. Refuted from the code: the second wording exists exactly for that case. |
| A lock or an order beside a dispute, `1b7712010` `30eb26819` `5b5f64ff6` | All agree with the first two and object to the third | Five objections, below. |
| Wake order of the Entities of a Hub, `82e2225ac` | All four agree | None. |
| A freeze and a waiting settlement in Rust, `cd049fb50` | Kimi and DeepSeek agree, GLM and Grok object, one round | Both say that a stale mark can make a settlement pending again. The projection only clears that flag and never sets it, and a disputed Account does not return to preparation. Grok also names a settlement sent earlier in the same Entity frame. The integrator answers both from the code and with a case: a proposal, a dispute and a second proposal are committed without a difference between the engines. The two reviewers did not confirm the answer in another round. |

The five objections to `5b5f64ff6` had a second round:

- A lock reported as ended could still be sent, and the rollback guard could miss it. All four call both closed. `d75e14907` has the cases in both engines.
- A lock in the same command as a dispute could vanish. Three call it closed. Grok asks for proof that the payer keeps the money. The cases for a lock in front of and behind the dispute are in `d75e14907`.
- The forced dispute of the other leg could stop on a missing slot. Kimi calls it closed, the other three ask for a case. The dispatcher passes the slot, and `d75e14907` runs that forced dispute. Seven further cases have a lock waiting in that other leg, own locks by replay only. All end as they should.
- Rust could end an opening between networks that TypeScript keeps. DeepSeek calls it closed, the other three ask for a case. The two have different transaction types in both engines. In 70 further cases such an opening or a held Trusted payment waits at the freeze. The held payment stays and no opening is signed.

Not reviewed by another model: `ccc2fc897`, the late command of a second device in Rust, and the tests of `d75e14907`. The interface, the exchange, the installation and the release scripts are not covered by this table.

The integrator ran the further cases on `d75e14907` in both engines, after the reviews. So did 30,000 random sequences (seeds 21,000 to 50,999) and 600 random lives across networks, live and by replay. The engines never differed. These runs are not in the repository yet. They follow as a commit with tests only.

Two things are known and wait for release 4. An order between networks whose opening met a freeze can stay in the book for up to a day, and no money is locked by it. Rust takes a wake that comes without its vote on the chain event, and TypeScript waits for the vote. The watcher always queues the vote beside its event, and in that form 120 of 120 runs agree.

All of these changes passed the shared vectors, the Rust checks with parity and the static checks on `d75e14907`. The approval covers the public testnet only and gives no authority for mainnet.

### Red repairs after `0453ed007`

Six red checks on `0453ed007` / GitHub CI `2612763c1` were reproduced at the owning layer and repaired as one commit each:

- `1e25888a9`: rounded advisory probability in `search-golden.test.ts` digest across OS math libraries (M3 1/1 pass).
- `6e8a4a5a4`: switched `owned-chain.ts` teardown to POSIX `kill -s KILL -- -PGID` for Linux `dash` (Opus 5.5 `APPROVE`, Linux `dash` proven, M3 `core/__tests__/testing` 437/437 pass).
- `03979f54f`: isolated parallel scenario run folders and made passed-run pruning race-safe for gate step 20 (Opus 5.5 `APPROVE`, Linux 23/23 and M3 23/23 pass).
- `22280aea8`: kept hub/other clocks on real time in `console-commands.test.ts` via `stand.until(..., advanceMs = 0)` to prevent >30 s clock skew against real-clock `person.env` (Opus 5.5 `APPROVE`, M3 5/5 + `evil-hub` 25/25, Linux 5/5 pass).
- `21f79a68f`: split pure `direct-transfers-core.ts` from React hook wrapper so CI Frontend Build requires no `ui/node_modules` (Opus 5.6 `APPROVE`, Linux without `ui/node_modules` check + `build:static` pass, M3 33/33 + `ui tsc` + `frontend check` 0 errors).
- `25e0c2566`: removed temporary `Books` hydration/cancellation from `MarketMaker.quote()` (preserving manual orders with `expires_at IS NULL`) and added `ExchangeTransactions.runOuter()` to publish nested snapshots only after durable commit, fixing the 76 s Linux timeout in `books.test.ts:171` (Opus 5.6 `APPROVE`, M3 `market-maker.test.ts` 10/10 + `books.test.ts` 7/7 in 21.8 s; earlier pre-filter version passed full Linux `check:src` 41/41 + `build`).

### Later changes, reviewed the same way

The same four models read three more changes under the same rule and with the same limits. The hashes are those of the release. Some commits were read before a rebase that changed no line of them.

| Change | Answers | Objection and what closed it |
|---|---|---|
| The watcher asks a node again when its answer belongs to another state or block, `d64d3f1d3` `84292b986` | Three rounds, all four agree in the last | Round one: Kimi objects, GLM and DeepSeek agree, Grok gave no answer. A header with broken bytes was asked for again, and a general notice could cover the block of a history conflict. Both are repaired in `d64d3f1d3`. Round two: Grok objects, a notice could stay after a reconnect. The code refutes it: the same RPC gives back the same stopped watcher, another RPC a new one. The check of this found that a stopped watcher could still read when a payment polled it. `84292b986` closes that. |
| Test money of an own node and the texts of the hub commands, `49a628665` `ff297c903` | GLM, DeepSeek and Grok agree, Kimi objects, one round | Kimi: `fetch` may send a payment again when a reused connection breaks. Not accepted: the request sets `keepalive: false`, which in Bun turns the reuse off, and it is test money within the limits of the site. What Bun does on a real broken socket is not proven. |
| The owner of an own node pays the network fee on the testnet, `01374b95d` | All four agree | None. |

DeepSeek gave only its verdict, without reasons, in round one of the watcher and for the other two changes. Only the integrator read `e745d4909`, `5e089b701` and `cf5ecac8a`, which change sentences. No other model read `42cbd784e`, `61b1ad077` and `4c2dc5e76`, repairs of tests, `186e4b9d3` and `0696d09d9`, a list of browser proofs that was out of date and its place in the checks, `a65ec55ad` and `f748dcebf`, lines that the Mac installer prints, or `e98efd323`, `99cd9ca9c` and `f395888b9`. These three change what the wallet, the console and the exchange page say about the time to answer a dispute, the way back into an own node and a page that still loads.

Two own nodes with a hub were tried on a local copy of the testnet with the change of `01374b95d`. One moved money between its Reserve, an Account and its own address, then started and ended a dispute with its own key. 30 USDC came back to its Reserve on the chain. The other moved money into an Account with the first and paid a customer of it. The two days of the dispute were passed by moving the clock of the local chain and of the node. This ran before the rebase, without the two watcher commits. The record is not in the repository.

## Local integration on 20 December 2026

The two release histories joined at `150b91053`. The remaining local histories joined at `7cd38f36f` and `e6d5252ec`. Court sources are pinned to `ec26e5147` in the generated stack interface. Regenerate measurements only after committing any further Solidity source changes. No network contract was replaced.

The owner reserved the first half of each response window for direct action. A tower may join in the last half, subject to a shorter delegation. Without a registered response, the starter can still close a reveal-free initial proof at timeout. The new timing rule limits the tower and does not extend the starter's deadline.

Studio passed both React protection and restore scenarios, nine TypeScript credit cases and both Rust repayment tests. The isolated XLNC rehearsal on the production host completed both handovers with nine operator directories. Independent operators and live network timing remain outstanding.

Four failures from the earlier core run involved obsolete timing and gas assertions and a generated test directory. The focused checks passed after correction. Use a new complete run for promotion. Earlier review comments remain evidence only. On 20 December the owner authorized the integrator to review this joint public testnet release without external quorum. No external votes are claimed. The exception ends with this rollout and grants no mainnet authority.

## Public baseline on 20 December 2026 at 13:52 UTC

GitHub main was `035316084f002397bec0977b6969a8c374f51719`. [Push CI #2146](https://github.com/xlnfinance/xln/actions/runs/50515612476) succeeded for that revision. The [public testnet](https://xln.finance/api/health) reported backend `6cc2125e53bf3cd74f11e13d3a3354d49f8f4359`, three hubs online, healthy core, system, custody and market maker. Check again before promotion.

RC11 (`f2c1edeba`) failed the runtime clock and gas send-site checks; the fixes and focused evidence are recorded in git history. Studio exercised the three-hub journey at 1280 and 390 pixels and the two-device board invitation before integration. Earlier results cover only the code executed.

## Promotion sequence

Use the [release checklist](../todo.md) for outstanding work. Verify a clean candidate against current main. Collect the core gate, Rust checks, browser acceptance and integrator review on that commit. Push after these pass, verify the exact push CI, then run the [deployment checks](deployment/deployment.md) including `bun run gate:predeploy`.

For the public testnet use a fresh stand, retain the previous stand and verify its backup and rollback path. Keep keys and custody identity intact. Compare both served wallets, dashboard and backend with the candidate. Check deposits, transfers, both simulated jurisdictions and the separate XLNC devnet. Sepolia and mainnet are separate decisions.

## XLNC · required for mainnet

The owner requires separate XLNC acceptance before the first mainnet launch. Keep independent
operators and replay evidence distinct from the shared-host test lab. Follow the [acceptance list](../todo.md#xlnc-full-node-acceptance).

- Contract revision `c4ff92f7b916d121c1220bb95876c7e5af297ffb` passed eight governance cases. Keep the three-day minimum lifetime and the operator's explicit consent to a changed server key. Both have regression tests.
- The contract-profile QBFT build passed header checks and the first solo run reached height 5 at 30 seconds. The [runbook](xlnc.md#reproduce-on-a-dedicated-test-host) includes reproduction commands. Use `xln-macs check --rev "$(git rev-parse HEAD)"` for the integrated candidate on Studio.
- Studio exposed the baseline issuer collateral admission failure. The current trade fixture exercises a separate genesis allocation and secondary seller. Keep primary issuance and the three-review gate open. GLM preflight returned provider code 1113.
- Keep the [acceptance work](xlnc.md#acceptance-before-public-operation) open. No shared launch, executable updater, wallet migration, publication or real-funds authority.
