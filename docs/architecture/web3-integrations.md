# Web3 Integration Roadmap

Concrete proposals grounded in the current XLN stack (`Depository.sol`, `EntityRegistry.sol`,
`topup-xln`, and `RpcJAdapter`). Core deposits and withdrawals never use custodial intermediaries;
optional settlement wrappers and cross-chain settlers live strictly outside `Depository.sol`.

## 1. EIP-7702 + EIP-5792 Atomic Top-Up & Permit2 Fallback

**Current state.** `topup-xln` builds `approve` + `Depository.processBatch([E2R, R2C])` + optional
native gas transfer as an EIP-5792 `wallet_sendCalls` bundle (3 calls) when supported, falling back
to sequential EOA transactions otherwise.

**Proposal.**
- Enable EIP-7702 smart-account delegation on supporting EVM chains so all 3 calls execute atomically
  in one on-chain transaction with zero partial-state risk (no dangling allowance if `processBatch`
  reverts) and optional ERC-4337 paymaster gas sponsorship for first-time depositors.
- For EOAs without EIP-7702, add Permit2 (`SignatureTransfer`) support as an optional path so users
  can skip the per-deposit ERC-20 `approve` transaction after a one-time Permit2 approval.

**Impact.** Single signature and single transaction on EIP-7702 wallets; removes failed-gas edge
cases after `processBatch`; ~21k gas saved per avoided standalone tx overhead.
**Contract changes.** None for EIP-7702. Permit2 pull would require a standalone external helper
wrapper (or an optional `Depository.sol` change, avoided unless EIP-170 headroom permits).

## 2. ERC-7683 Cross-Chain Intents for Cross-J Liquidity

**Current state.** Cross-J swaps and deposits settle bilaterally through XLN hubs and HTLCs across
independent `Depository.sol` instances.

**Proposal.**
- Add standalone external ERC-7683 origin-escrow and destination-settler contracts allowing
  permissionless fillers to fulfill cross-chain top-ups without modifying `Depository.sol`.
- **Recipient auth model.** Direct `E2R` reserve crediting requires no recipient signature; moving
  funds all the way into `Account` collateral (`[E2R, R2C]`) binds the order output to a
  pre-signed recipient `R2C` authorization (or uses an ephemeral batch key like `topup-xln`).
- **Escrow unlock.** Destination fill emits an order-fulfilled receipt verified by the origin
  escrow (optimistic challenge window or canonical message bridge) before releasing the filler's
  escrowed funds.

**Impact.** External liquidity fills cross-chain deposits in seconds without custody or hub
rebalancing lag; XLN stays strictly non-custodial.
**Contract changes.** Standalone origin-escrow and destination-settler contracts outside core
(`Depository.sol` and `EntityRegistry.sol` unchanged).

## 3. TRON Energy Delegation / JustLend Rental + TIP-712 Onboarding

**Current state.** TRON mainnet `approve` + `processBatch` calls carry 100–400 TRX fee limits; users
without staked TRX or delegated Energy burn substantial TRX per onboarding deposit.

**Proposal.**
- Add optional Energy-rental quoting (JustLend / TronSave API) inside `topup-xln` before TRON
  signing, showing exact estimated burn vs rental cost (often 60–80% cheaper) and delegating Energy
  for the deposit window when chosen by the user.
- Adopt TIP-712 typed-data signing for **off-chain UX/operator requests** (no contract changes).
  If on-chain governance or consensus proofs adopt TIP-712 directly, the corresponding TVM/Runtime
  verifiers must be updated in lockstep.

**Impact.** Cuts TRON onboarding friction dramatically without changing XLN consensus or TVM
contracts for the rental and off-chain UX scope.
**Contract changes.** None for Energy rental and off-chain UX intents; verifier updates required
only if on-chain/consensus governance signatures switch to TIP-712.

## 4. Safe (ERC-1271) & WalletConnect v2 for Organizations

**Current state.** Organizations already support multi-signer XLN boards and Hanko proofs inside
`EntityRegistry.sol`, while browser top-ups rely on injected EIP-6963 wallets or TronLink.

**Proposal.**
- Add WalletConnect v2 (`@reown/appkit` or lightweight WC v2 sign client) in `topup-xln` and the
  React wallet so mobile wallets and Safe treasury apps can sign top-up links directly.
- **Invariant constraint.** XLN preserves bounded dispute gas and keeps opaque custom contracts
  closed. Never invoke arbitrary `IERC1271.isValidSignature` inside the Hanko/dispute verification
  path; restrict ERC-1271 to non-dispute treasury periphery or explicit gas-capped adapters outside
  core dispute settlement.

**Impact.** Unlocks DAO/corporate treasuries holding funds in Safe multisigs without requiring key
extraction into an EOA.
**Contract changes.** None for WC v2 top-ups (`Depository.processBatch` pulls from `msg.sender`
via allowance); ERC-1271 applies only to non-dispute periphery.

## 5. External DeFi Hooks for Auto-Registered Company Shares (`CONTROL` / `DIVIDEND`)

**Current state.** Per Owner Ruling #2 (2026-12-29):
- `EntityRegistry.sol:762` (`_registerEntity`) auto-registers each company's `CONTROL` and
  `DIVIDEND` share tokens on bound Depositories.
- `Depository.sol:623` calls `DepositoryOps.sol:277` (`isBlockedGovReserveOutflow`) to block
  dilutive treasury/reserve outflows of governance shares.
- `EntityRegistryOps.sol:622,629,774` (`TreasuryCannotVote`) and
  `EntityRegistryOps.sol:193,620,695,707,714,773` (`InvalidShareSupportSignature`) block issuer
  self-voting and invalid share support attestations.

**Proposal.**
- Explore an optional ERC-20 / ERC-4626 wrapper contract that owns a registered XLN Entity, holds
  deposited `DIVIDEND` reserves inside `Depository.sol` (moved via standard `r2e`/`e2r` reserve
  transfers), and mints transferable wrapper shares for external DEX liquidity / price discovery.
- Keep `CONTROL` governance proofs anchored strictly inside `EntityRegistry.sol`. Note: in a
  permissionless environment, social convention cannot stop third parties from wrapping `CONTROL`
  — if `CONTROL` wrapping must be prevented, it must be enforced via an on-chain invariant or
  transfer policy, not documentation alone.

**Impact.** Lets companies access external Web3 liquidity after an instant XLN IPO while preserving
on-chain governance integrity.
**Contract changes.** External wrapper contracts only for `DIVIDEND`; on-chain policy required if
wrapping `CONTROL` must be disallowed permissionlessly.

## 6. ERC-681 / EIP-3770 (EVM) & CAIP-10 (TRON) Universal QR & Deep Links

**Current state.** `topup-xln` generates shareable HTTPS URLs (`?to=&hub=&chain=&signer=&token=&amount=&gas=`).

**Proposal.**
- Pair HTTPS share links with EIP-3770 chain-prefixed addresses for EVM (`eth:0x...`), CAIP-10
  identifiers for TRON (`tron:...:T...`), and ERC-681 payment URIs in QR codes for wallets that
  natively parse payment requests.
- Keep `topup.xln.finance` as the canonical universal handler when full `processBatch` encoding
  (entityId + hubEntityId + gas) is needed.

**Impact.** Better interoperability with mobile wallets and hardware-wallet companion apps.
**Contract changes.** None.

## Prioritized Implementation Matrix

| Priority | Proposal | Impact | Complexity | Contract Changes | Key Security Risk | Recommended Phase |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | TRON Energy delegation + off-chain TIP-712 | High | Low–Medium | None (UX/rental) | Rental API spoofing (mitigate via quoted fee cap + user confirm) | Post-v1 launch (Phase A) |
| 2 | WalletConnect v2 + Safe top-ups | High | Medium | None (top-up) | Relay hijacking / arbitrary ERC-1271 gas (keep out of disputes) | Post-v1 launch (Phase A) |
| 3 | EIP-7702 atomic top-up | High | Medium | None | Malicious delegate target (pin audited delegation contract) | Phase B (wallet maturity) |
| 4 | ERC-681 / EIP-3770 / CAIP-10 QR links | Medium | Low | None | Chain-prefix confusion (strict chain validation before sign) | Phase B |
| 5 | ERC-7683 cross-J intents | High | High | External escrow + settler | Filler censorship/expiry griefing + R2C auth (tight deadlines + proof) | Phase C (liquidity scaling) |
| 6 | External `DIVIDEND` ERC-20 / ERC-4626 hooks | Medium–High | Medium–High | External wrapper (policy if blocking `CONTROL`) | Governance capture if `CONTROL` wrapped permissionlessly | Phase C (post-IPO ecosystem) |
