# XLN Security Bounty — Attack-the-Hub Program

Before Mainnet v1 opens for real funds on Ethereum and TRON, XLN runs a public **Attack-the-Hub** security bounty on Sepolia and TRON Nile testnets.

## In-Scope Targets

1. **Smart Contracts (`jurisdictions/contracts/`):**
   - `Depository.sol` & `Account.sol` (bilateral reserve custody, dispute finalization, FIFO debt enforcement, bounded dispute gas)
   - `HankoVerifier.sol` (recursive DAG signature verification, replay/domain separation)
   - `HashLadderRegistry.sol` (cross-J atomic pull/reveal & settlement claims)
   - `EntityProvider.sol` (weighted board transitions, timelocks, B/C/D governance)
2. **Consensus & Runtime Engine (`core/`):**
   - RJEA determinism splits (identical inputs producing divergent state roots/outputs)
   - Bilateral Account state-channel theft, double-spend, or stale-state finalization bypassing Watchtower
   - Remote Runtime Adapter capability escalation (`xlnra1.*` auth bypass) or peer DoS crashing a Hub (`reject-policy.md` violation)
3. **Desktop & Web Wallet Boundary (`native/desktop/`, `ui/`):**
   - Key exfiltration across Electron sandbox / CSP bypass / malicious `xln://` deep-link injection

## Severity Tiers (Indicative — Finalized at Program Launch)

| Severity | Impact | Illustrative Reward |
|---|---|---|
| **Critical** | Direct theft of funds, forged Hanko, unbacked credit/balance minting, or permanent freeze of valid user funds | Up to \$10,000 |
| **High** | Stale-state dispute win against online Watchtower, consensus split between validators, or Hub Runtime crash from an untrusted counterparty message | Up to \$4,000 |
| **Medium** | Griefing beyond bounded gas/fee budget, capability scope leak, or deterministic replay mismatch without fund loss | Up to \$1,000 |

## Proof-of-Exploit Submission Requirements

Every report must include:
1. Exact commit SHA (`git rev-parse HEAD`) and target contract/file + line numbers.
2. Minimal deterministic Foundry (`forge test`) or Bun (`bun test`) reproduction proving the invariant break.
3. No attacks against unrelated user data, third-party infrastructure, or social engineering.

Report privately to the repository security contact before public disclosure.
