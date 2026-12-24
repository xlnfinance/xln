# XLN Security Bounty — Attack-the-Hub Program

Before Mainnet v1 opens for user funds on Ethereum and native TRON, xln operates a public **Attack-the-Hub** security bounty across Sepolia and TRON Nile testnets.

---

## 1. In-scope targets

1. **On-chain Jurisdiction modules (`jurisdictions/solidity/`):**
   - `Depository.sol`, `DepositoryOps.sol`, & `Court.sol` — bilateral reserve/collateral accounting, `BatchScratch` netting, dispute finalization clocks, Watchtower sequence fences, senior `_enforceDebts` + FIFO `_debts` queue, and the 5,000,000-gas admission bound.
   - `ClauseEvaluator.sol` — stateless `Payment`, `Swap`, `Pull`, and `TermLoan` evaluation within sequential per-group `allowances`.
   - `HankoVerifier.sol` & `EntityRegistry.sol` — recursive weighted quorum DAG verification (`MAX_HANKO_CLAIMS = 64`, `MAX_HANKO_ENTITIES = 256`), 7-day retired-board grace verification, and Board / Control / Dividend governance checkpoints.
   - `HashLadder.sol` & `HashLadderRegistry.sol` — base-16 nibble preimage verification and open reveal slots that only rise and close at their deadline.
2. **Canonical TypeScript Runtime & RJEA engine (`core/`):**
   - Determinism or replay splits where identical checkpoint + WAL inputs produce divergent R/E/A roots or ordered outbox digests.
   - Bilateral Account double-spend, credit-bound bypass, or stale-state finalization defeating an online funded Watchtower within its configured response window.
   - Remote Runtime Adapter (`xlnra1.*`) capability escalation, authenticated relay session spoofing, or untrusted counterparty message halting a Hub Runtime ([consensus-invariants.md](consensus-invariants.md)).
3. **Web wallet (`ui/` at `/ui/`) and network observer (`frontend/` at `/app?observer=1`):**
   - `BrainVault` key exfiltration, XSS/CSP bypass, or Wallet Runtime Bridge origin/capability spoofing. (Desktop Electron, iOS, browser extension, `XLNC`, and custody daemons are outside launch scope.)

---

## 2. Public testnet severity tiers

Rewards below apply to the pre-launch Sepolia / TRON Nile testnet Attack-the-Hub program (production mainnet bounty tiers scale separately upon launch):

| Severity | Impact | Illustrative Reward |
|---|---|---|
| **Critical** | Direct theft of collateral or reserves, forged Hanko quorum, unbacked balance/credit minting, or permanent freeze of valid user funds | Up to \$10,000 |
| **High** | Stale-state dispute win against an online Watchtower inside `W_lastResort`, validator consensus split, or Hub Runtime crash triggered by a malformed peer message | Up to \$4,000 |
| **Medium** | Dispute-gas griefing past the 5,000,000-gas ceiling, capability scope leak, or deterministic WAL replay divergence without fund loss | Up to \$1,000 |

---

## 3. Proof-of-exploit submission requirements

Every submission must include:

1. Exact commit SHA (`git rev-parse HEAD`) and target module path + line numbers.
2. Minimal deterministic Foundry (`forge test`) or Bun (`bun test`) reproduction demonstrating the broken invariant.
3. Zero testing against third-party infrastructure, unrelated user sessions, or social engineering.

Report privately via GitHub Security Advisories on `xlnfinance/xln` prior to public disclosure.
