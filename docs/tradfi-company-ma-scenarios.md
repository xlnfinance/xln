# TradFi-to-XLN Company, Hub, Class C/D Shares, and Bank M&A Scenarios

> Synthesized from the 3-model quorum audit (Opus 5.6 High, Astra 6.3 High, Gemini Neon XHigh) on 2026-12-26.
> Strict JEA terminology: **Jurisdiction**, **Entity**, **Account**, **Runtime**.
> Status legend: `SUPPORTED_NOW` (implemented in code, static verification), `PARTIAL`, `GAP`, `BUG`.

## 1. Hub Incorporation & Capitalization

**Scenario:** Three founders incorporate numbered Entity `#42` (2-of-3 Board), allocate 60/30/10B Class C (`CONTROL`) shares, deposit 1M USDC into reserves, publish `#42` as a Hub, and onboard a retail customer Account.

| Step | Status | Evidence & Notes |
| --- | --- | --- |
| Delaware-style numbered Entity & Board validation | `SUPPORTED_NOW` | `EntityRegistry.sol:397,817-840`, `EntityRegistryOps.sol:259-289`, `ui/src/components/ownership/Charter.tsx:47-57`. |
| Fixed 100B Class C + 100B Class D mint to `entityTreasury(N)` | `SUPPORTED_NOW` | `EntityRegistry.sol:112-117,382`. Initial release credits own Depository reserve (`EntityRegistry.sol:1267-1305`). |
| Splitting initial Class C 60/30/10 across founders | `BUG` (Medium) | After the first `R2R`, external circulation locks remaining own-reserve C shares (`Depository.sol:663`, `EntityRegistryOps.sol:765-781`), even inside the same batch. Workaround: one `R2R` to a distributor Entity. `r2r.ts`/`r2e.ts` do not pass `lockedOwnControl` because Jurisdiction holds circulation state. |
| Reserve capitalization (1M USDC `E2R`) | `SUPPORTED_NOW` | `Depository.sol:614-631` credits actual received amount. |
| Hub publication (`isHub` + fees) & customer `openAccount` | `PARTIAL` | Core supports `setHubConfig` (`admin.ts:235-247`) and bilateral `openAccount` (`hub-opening.ts:68`). React `Profile.tsx:36-47` lacks `isHub` publication toggle; `Ownership.tsx:345` forces lump-sum C+D release. |
| Opt-in 60-day Foundation fallback at birth | `PARTIAL` | Solidity supports `registerNumberedEntityWithDelay` (`EntityRegistry.sol:405-412`, default `0`). `numbered-registration-codec.ts:56` hardcodes batch registration without delay. |

## 2. Corporate Actions

**Scenario:** Hub `#42` conducts secondary Class C issuance, protects against dilution, pays pro-rata Class D dividends, buys back/retires shares, and supports custodial Hub proxy voting with single-count anti-flash-loan protection.

| Step | Status | Evidence & Notes |
| --- | --- | --- |
| Secondary Class C issuance (`>50%` C) | `BUG` (High) | Snapshot votes read at `t-1`, but `releaseControlSharesByControl` executes immediately with no `controlDelay` (`EntityRegistry.sol:1371,1384`). A seller exiting 100% C can drain treasury C/D in the same instant. Also unwired in Core/UI (`entity-registry-action.ts:32-35`). |
| Class D anti-dilution | `GAP / BUG` (P0) | Treasury/own-reserve outflow locks (`EntityRegistry.sol:1098,1295`, `DepositoryOps.sol:245`) check only Class C (`id >> 255 == 0`). Board or 51% C can issue unissued Class D unilaterally. |
| Pro-rata Class D dividends / fee waterfall | `GAP` (P1) | No `declareDividend` or claimable vault exists yet; only manual `R2R` (<=50 ops/batch, `DepositoryOps.sol:68`). |
| Share buyback / treasury stock vs burn | `PARTIAL` | Returning shares to own Depository reserve or `entityTreasury(N)` excludes them from circulating supply (`EntityRegistryOps.sol:519,739`). True burn does not exist (`TOTAL_*_SUPPLY` immutable). |
| Anti-flash-loan vote snapshot | `SUPPORTED_NOW` | C and D checkpoints read at `block.timestamp - 1` (`EntityRegistry.sol:604,697`). |
| Custodial Hub proxy voting (`proposeBoardWithCollateral`) | `PARTIAL` | Solidity verifies up to 5 sorted Hubs with `C(5,2)=10` pair deduplication (`EntityRegistryOps.sol:556-745`). Validation loop upgraded to sorted O(N+M) two-pointer merge. Unwired in Core/UI; lacks Foundry Hub-to-Hub tests. |
| Co-signing `CONTROL` proposals in wallet | `PARTIAL` | Core now accepts lazy Entity supporters (`entityId == boardHash`, matching `EntityRegistry.sol:907-909`) in `control-board-proposal.ts`. Wallet builder (`ownership-flow.ts:167-175`) still needs multi-supporter Hanko aggregation UI. |

## 3. Bank Acquisition & Merger (Bank A buys Bank B)

**Scenario:** Bank A acquires `>50%` of Bank B's circulating Class C shares, replaces Bank B's Board via recursive Hanko control, migrates/merges reserves, Accounts, lending books, orderbooks, and liabilities without stranding depositors.

| Step | Status | Evidence & Notes |
| --- | --- | --- |
| Control takeover (EOA Board, `controlDelay=1d`) | `SUPPORTED_NOW` | `EntityRegistry.sol`, `ownership-flow.ts` `readyAt` updated under Owner Ruling #1 to enforce single-slot `previousBoardValidUntil` grace (`BoardGracePeriodActive`). |
| Recursive parent Entity Board (`[BankA]`) | `GAP / BUG` (P0) | `EntityRegistryOps.sol:260,269` & `HankoVerifier.sol:332-338` reject Entity claim at slot 0; Core `decodeBoard` (`core/entity/factory.ts:149-165`) returns `null` for Entity members, stalling `board-activation.ts:48,210`. Workaround: seat Bank A's directors directly. |
| Operating Bank B without Account migration | `SUPPORTED_NOW` | Entity id persists across Board rotation; reserves, Accounts, lending, orderbooks, and debts remain in place. |
| Offline depositor counter-dispute after 7d retired-Board grace | `BUG` (High) | After 7d grace expires, an attacker Board starting a dispute with an older signed state blocks counter-dispute (`Court.sol:1319-1328`, `HankoVerifier.sol:486-491` `E4`). Pending owner decision on retired-Board counter-dispute carve-out. |
| Hostile takeover state handoff | `GAP` | Without pre-added observers, ousted directors withholding state trigger height-0 restart after 24h (`member-sync.ts:245-253`). |
| Merger / novation terminating Bank B | `GAP` (P0) | Accounts bind `orderedAccountKey(left, right)` (`Types.sol:82-84`). No tripartite Account/lending/orderbook/Debt novation exists; keep Bank B operating as a subsidiary Entity while depositors move voluntarily. |

## 4. Distressed Wind-Down, Bank Run & Governance Deadlock

**Scenario:** Bank B loses Board quorum, Class C splits 50/50, minority Class D holds 40%, depositors demand 12M USDC against 8M USDC available reserves.

| Step | Status | Evidence & Notes |
| --- | --- | --- |
| Authority priority (`C > B > D > F`) | `SUPPORTED_NOW` | `EntityRegistry.sol:382-387,946-1002`. 50% C cannot pass; `>50%` D waits 3d. |
| Class D voting from Depository reserves | `GAP / BUG` (P0) | `checkDividendShareMajority` (`EntityRegistryOps.sol:509-535`) reads only raw ERC-1155 balances; Depository-held external D shares remain in `circulating` with 0 voting weight. |
| Foundation delay extension (`60d → 90d`) | **FIXED** | `EntityRegistryOps.sol` `commitExtendFoundationDelay` now advances pending `FOUNDATION` proposal `activateAt` by `+(newDelay - oldDelay)` (and `0` still cancels). Verified by `test_extendFoundationDelayAdvancesPendingFoundationProposalActivateAt`. |
| Depositor dispute finalization & same-token FIFO debt | `SUPPORTED_NOW` | `Depository.sol:642-667`, `DepositoryOps.sol:444-467,521-574`. |
| Pre-finalization & cross-token reserve drain priority | `GAP / BUG` (P0) | Open disputes place no lien on reserves before finalization (`Court.sol:1684-1703`), and `debtOutstanding` is per-token (`Depository.sol:61`), so unrelated tokens remain withdrawable to equity. |
| Pro-rata insolvency recovery (8M vs 12M) | `GAP` | FIFO queue does not allocate equal 66.67% recovery across depositors (`DepositoryOps.sol:420-467`). |

## Applied in Wave 2C (Zero ABI / Storage Break)
- `EntityRegistryOps.sol`: `commitExtendFoundationDelay` advances pending `FOUNDATION` `activateAt`; `_validateHubAttestations` uses sorted O(N+M) two-pointer merge.
- `Depository.sol`: `BatchScratch` verified & cleared before external `R2E` loop (CEI); EIP-7623 256 KiB comment aligned.
- `frontend/src/lib/components/Entity/ownership/ownership-flow.ts`: `readPendingBoard.readyAt` enforces `max(activateAt, previousBoardValidUntil)` per Owner Ruling #1 (single rotation per 7-day grace window).
- `core/entity/tx/handlers/control-board-proposal.ts`: lazy Entity co-signers (`entityId == boardHash`) accepted in `verifyControlSupporterVotes`.
- `core/node/network/relay/store.ts` & `router.ts`: read-only gossip precheck before signature verification; immediate close on invalid pre-auth `hello`.
