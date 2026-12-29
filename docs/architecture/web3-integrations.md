# Web3 Integration Roadmap

Concrete proposals grounded in the current XLN stack (`Depository.sol`, `EntityRegistry.sol`,
`topup-xln`, and `RpcJAdapter`). None of these require custodial intermediaries or router contracts.

## 1. EIP-7702 + EIP-5792 Atomic Top-Up & Permit2 Fallback

**Current state.** `topup-xln` builds `approve` + `Depository.processBatch([E2R, R2C])` + optional
native gas transfer as an EIP-5792 `wallet_sendCalls` bundle (3 calls) when supported, falling back
to sequential EOA transactions otherwise.

**Proposal.**
- Enable EIP-7702 smart-account delegation on supporting EVM chains so all 3 calls execute atomically
  in one on-chain transaction with zero partial-state risk (no dangling allowance if `processBatch`
  reverts) and optional ERC-4337 paymaster gas sponsorship for first-time depositors.
- For EOAs without EIP-7702, add Permit2 (`SignatureTransfer`) support as an optional path so users
  who already approved Permit2 can skip the per-token `approve` transaction entirely.

**Impact.** Single signature and single transaction on EIP-7702 wallets; removes failed-gas edge
cases after `processBatch`; ~21k gas saved per avoided standalone tx overhead.
**Contract changes.** None for EIP-7702; optional helper wrapper only if Permit2 pull is integrated
into `Depository.sol` (avoid if EIP-7702 coverage is sufficient to preserve EIP-170 headroom).

## 2. ERC-7683 Cross-Chain Intents for Cross-J Liquidity

**Current state.** Cross-J swaps and deposits settle bilaterally through XLN hubs and HTLCs across
independent `Depository.sol` instances.

**Proposal.**
- Define an XLN ERC-7683 `CrossChainOrder` settlement adapter allowing external intent fillers to
  fulfill user top-ups or withdrawals across chains directly into
  `Depository.processBatch([E2R, R2C])` for the recipient `entityId`.
- Order output binds `(chainId, depository, recipientEntityId, hubEntityId, tokenId, minAmount)`,
  matching the existing direct-deposit format used by `topup-xln`.

**Impact.** External liquidity fills cross-chain deposits in seconds without custody or hub
rebalancing lag; XLN stays strictly non-custodial.
**Contract changes.** Standalone external filler/settler contract (zero changes to `Depository.sol`
or `EntityRegistry.sol`).

## 3. TRON Energy Delegation / JustLend Rental + TIP-712 Onboarding

**Current state.** TRON mainnet `approve` + `processBatch` calls carry 100–400 TRX fee limits; users
without staked TRX or delegated Energy burn substantial TRX per onboarding deposit.

**Proposal.**
- Add optional Energy-rental quoting (JustLend / TronSave API) inside `topup-xln` before TRON
  signing, showing exact estimated burn vs rental cost (often 60–80% cheaper) and delegating Energy
  for the deposit window when chosen by the user.
- Adopt TIP-712 typed-data signing for TRON-native operator/governance intents so wallets display
  human-readable board and collateral fields instead of opaque hex blobs.

**Impact.** Cuts TRON onboarding friction dramatically without changing XLN consensus or TVM
contracts.
**Contract changes.** None (pure client/UX + optional sponsor backend).

## 4. Safe (ERC-1271) & WalletConnect v2 for Organizations

**Current state.** Organizations already support multi-signer XLN boards and Hanko proofs inside
`EntityRegistry.sol`, while browser top-ups rely on injected EIP-6963 wallets or TronLink.

**Proposal.**
- Add WalletConnect v2 (`@reown/appkit` or lightweight WC v2 sign client) in `topup-xln` and the
  React wallet so mobile wallets and Safe treasury apps can sign top-up links directly.
- Support ERC-1271 smart-contract signature verification for external treasury deposits and
  governance onboarding while keeping internal XLN board consensus strictly Hanko/ECDSA.

**Impact.** Unlocks DAO/corporate treasuries holding funds in Safe multisigs without requiring key
extraction into an EOA.
**Contract changes.** None for WC v2 top-ups (`Depository.processBatch` uses the ephemeral batch
key and pulls from `msg.sender` via allowance); ERC-1271 requires verification only if Safe signs
entity-level claims directly on-chain.

## 5. External DeFi Hooks for Auto-Registered Company Shares (`CONTROL` / `DIVIDEND`)

**Current state.** Per Owner Ruling #2, `EntityRegistry._registerEntity` auto-registers each
company's `CONTROL` and `DIVIDEND` share tokens on bound Depositories, and `Depository.sol` allows
full account deposit/transfer/swap while enforcing `isBlockedGovReserveOutflow` and
`TreasuryCannotVote` / `InvalidShareSupportSignature` anti-self-voting guards.

**Proposal.**
- Provide an optional permissionless ERC-20 wrapper contract for external DEX liquidity / price
  discovery (e.g., Uniswap v3/v4 pools or lending markets) strictly over circulating `DIVIDEND`
  shares, leaving `CONTROL` governance proofs anchored inside `EntityRegistry.sol`.
- Evaluate ERC-4626 vault wrappers for passive hub liquidity pools funded by `DIVIDEND` or
  stablecoin reserves without modifying core `Depository.sol` invariants.

**Impact.** Lets companies access external Web3 liquidity after an instant XLN IPO while preserving
exact on-chain governance integrity.
**Contract changes.** External wrapper contracts only; zero core bytecode growth.

## 6. ERC-681 / EIP-3770 Universal QR & Deep Links

**Current state.** `topup-xln` generates shareable HTTPS URLs (`?to=&hub=&chain=&signer=&token=&amount=&gas=`).

**Proposal.**
- Pair HTTPS share links with chain-prefixed EIP-3770 addresses (`eth:0x...`, `tron:T...`) and
  ERC-681 payment URIs in QR codes for wallets that natively parse payment requests.
- Keep `topup.xln.finance` as the canonical universal handler when full `processBatch` encoding
  (entityId + hubEntityId + gas) is needed.

**Impact.** Better interoperability with mobile wallets and hardware-wallet companion apps.
**Contract changes.** None.

## Prioritized Implementation Matrix

| Priority | Proposal | Impact | Complexity | Contract Changes | Key Security Risk | Recommended Phase |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | TRON Energy delegation + TIP-712 | High | Low–Medium | None | Rental API spoofing (mitigate via quoted fee cap + user confirm) | Post-v1 launch (Phase A) |
| 2 | WalletConnect v2 + Safe top-ups | High | Medium | None (top-up) | Relay session hijacking (standard WC v2 origin/verify API) | Post-v1 launch (Phase A) |
| 3 | EIP-7702 atomic top-up | High | Medium | None | Malicious delegate target (pin audited delegation contract) | Phase B (wallet ecosystem maturity) |
| 4 | ERC-681 / EIP-3770 QR links | Medium | Low | None | Chain-prefix confusion (strict chain validation before sign) | Phase B |
| 5 | ERC-7683 cross-J intents | High | High | External settler | Filler censorship/expiry griefing (tight deadlines + fallback) | Phase C (liquidity scaling) |
| 6 | External `DIVIDEND` ERC-20 / ERC-4626 hooks | Medium–High | Medium–High | External wrapper | Governance capture if `CONTROL` wrapped (scope wrappers to `DIVIDEND` only) | Phase C (post-IPO ecosystem) |
