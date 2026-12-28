# Product decisions

[AGENTS.md](../AGENTS.md) owns execution and scope. [Deployment](deployment/deployment.md)
defines promotion authority. [Mainnet acceptance](mainnet-acceptance-gate.md) defines evidence.

## Launch and delegated dispute timing

The first mainnet launch waits for XLNC as a separate network. See the [XLNC checklist](../todo.md#xlnc-full-node-acceptance).

Until the midpoint of the signed dispute period only the owner may counter. In the second half
the owner may still counter and an authorized tower may join. A shorter delegation narrows that
interval. At timeout the starter may settle an uncontested state without outstanding evidence.
A registered counter remains binding. Signed reveal deadlines and the selected response's execution
window still apply. An odd second goes to the owner.

## Financial behavior

Owner clarification, 2026-10-11: credit limits cap accepted unsecured risk;
only collateral-backed entitlement is secured. Signed debt remains disputable
but is not guaranteed repayment. Keep this distinction in protocol explanations,
wallet balances and public claims. Broad bilateral-account adoption is the route
to MML; counting accounts or gross turnover does not replace GDP attribution.

- A scope reduction must reach production admission and the wallet. Documentation
  alone does not disable an offered financial operation. Preserve existing claims
  and recovery; do not strand positions when closing new admission.
- Do not introduce arbitrary deposit limits or unrelated features. Exact arithmetic,
  authorization, determinism and recovery remain mandatory.
- Owner correction, 2026-10-12: starting a dispute must not freeze or earmark
  additional funds. Account collateral is already locked; do not add a pledge
  over the debtor's free reserve at dispute start. FIFO is settled canon, not
  a pending FIFO-versus-pro-rata decision. Preserve one debt obligation per
  debtor, creditor and token; verify the existing representation before
  proposing another debt mechanism. The parties choose their signed dispute
  windows; do not impose a new exposure-based schedule without authorization.
- Mainnet evidence includes current-bytecode Sepolia P4/P5/P6 exits, gas, wallet evidence import and external tower coverage.
- The dispute epoch in the Account nonce prevents dispute-proof replay.
- A future custom transformer clause requires explicit counterparty acceptance and a wallet
  warning that custom code can block exit. Opaque contract admission remains closed.
- No starter bond or new governance mechanism without a separate decision.
- Lending uses the signed bank, facility, term loan and savings flow with exact authority,
  deadlines and recovery. No oracle liquidation, insurance or cross-chain fungible collateral.
- Losing a board seat requires recovery from that member's BrainVault or mnemonic.
  No seat replacement by vote or organization key rotation. Generate 24-word mnemonics,
  retain 12-word import and require mnemonic backup. BrainVault backup is optional.
- Custody withdrawals use a server hot key under the v1 design. Limits are deferred.
  This design grants no authority to activate withdrawals or use real funds.
- Keep wallets usable after a testnet redeploy without manual resets. Preserve keys.
  Real-funds chains never auto-reset. Keep collateral and raw account views visible.
- Schema policy (owner decision, 2026-12-20): keep one current schema through release 0.2.
  Do not add schema v2 versions, database migrations, readers for retired formats or upgrade mechanisms.
- Owner rulings, 2026-12-25 / 2026-12-26 (full carte blanche to finish, simplify, delete duplicate code, and release):
  - **Engine & wallet scope**: TypeScript-first ideal pass; Rust `rscore/` parity is paused and Rust runtimes stay offline from public testnet until TS core review completes. Unifying on React `ui/` is gated on a full 1:1 Helium + Neon parity audit proving every Svelte file, route, DB Inspector, Graph 3D, and developer tool has an equal or better React counterpart; NO Svelte component may be removed or redirected before full parity and explicit owner approval (owner ruling 2026-12-26). Keep and ship iOS, Android, Desktop, Chrome extension, 3D Bank-Run `/docs`, and BrainVault.
  - **On-chain governance & fees (owner rulings 2026-12-26)**: instant reserve withdrawals and instant CONTROL-authorized actions remain by-design (ER-F1 two-step timelock rejected). `CONTROL` shares inside Account collateral count ONCE per vote (no flash-loan reuse) with a bounded list of 3–5 distinct (non-repeating) hubs; Foundation `processBatch` fee is a simple 1-slot fixed stablecoin fee from reserve with immutable hard cap, 7-day hike timelock, starting at `0`, while disputes/reveals/E2R/R2E remain strictly free. Single canonical `main` after absorbing all peer audits and clones.
  - **Terminology**: use strict JEA terminology (`Jurisdiction`, `Entity`, `Account`, `Runtime`) in active docs and product copy.
  - **Quorum**: fast 2/2 independent review quorum (`Gemini Neon XHigh + Claude Opus 5.6`) for code/spec changes and committed SHA receipts.
  - **Delegated testnet ops**: testnet resets (balances zero, keys preserved) and Solidity contract redeployments are authorized. Mainnet, real funds, key replacement, and force-push remain owner-only.
  - **Design defaults**: non-intersecting quorums (`2t <= W`, e.g. `1-of-N`) are intentional in core (stricter policies belong in UI guardrails); zero orphan cross-Jurisdiction swap inputs (cancel/ignore unsynchronized halves with clear log); 60-day Foundation board override is strictly opt-in (off by default); H1 publishes all hub-to-hub links rounded to `$100`/`$1,000` keeping hub accounts open.
  - **Overnight rulings, 2026-12-26 06:50 UTC+7 (full React migration, i18n, testnet fee, AI copilot, Bridge CEX, single `main`)**:
    1. **Full React transfer (3–5× better, then retire Svelte)**: migrate ALL inspectors, developer tools, Graph 3D, Time Machine, and routes to React `ui/` — NOT 1:1 clones, redesigned to be 3–5× better and reviewed by quorum — so `frontend/src/` Svelte code can be cleanly deleted once parity is verified.
    2. **10-locale external JSON i18n**: English (`en`) is canonical everywhere; all 10 languages (`en, ru, zh, ja, ko, es, fr, de, pt, tr`) live in external, easily editable JSON files covering the entire React wallet (lazy-loaded so the main bundle stays lean).
    3. **Foundation batch fee.** The initiating Entity pays a single fixed amount in the configured reserve token per `processBatch` call with at least six eligible entries. Count one per R2R, R2C, C2R or Settlement entry. Disputes, reveals, ladder registrations, E2R and R2E do not count. Foundation `#1` is exempt. Use 10% of the network's typical gas cost as an off-chain calibration target for governance. Neither transfer volume nor an individual transaction's gas bill enters the contract formula. The initial testnet amount should be minimal and non-zero to exercise the fee path.
    4. **Autonomous R4 redeploy**: authorized to change, verify, quorum-review, and redeploy R4 on testnet overnight while preserving keys and hard stops (no mainnet/real funds/force-push/data loss).
    5. **Foldable AI Treasury Copilot**: dedicated full-page IDE-style chat screen that folds into a resizable side mini-chat on ANY wallet page (and expands back to full page), reading live page/Entity context, highlighting/pointing at page controls to guide the user, and preparing drafts/simulations for explicit human sign-off.
    6. **Bridge (`bridge.xln.finance`) IS the integrated CEX + Runtime**: verify all assets are present, every EVM↔EVM token settles natively inside the XLN protocol (`same-J` / `cross-J`), and non-protocol assets route cleanly through Custody web.
    7. **Commit/merge all into one clean `main`**: no rush on release cadence; ensure zero stray sibling clones/worktrees remain after absorbing any unique commits or edits (preserving `/Users/ra/xln-improve`, `/Users/ra/xln-git-backup-20261202.git`, transcripts, snapshots, DB, outbox, and parity oracle).

## Product priorities

- Mission (`MML`, owner update 2026-12-07): by 2050, make more than 51% of humanity's active
  financial accounts—bilateral economic relationships between unaffiliated Entities—cryptographically
  signed and disputable on programmable Jurisdictions, paired with viewer-invariant `USD-days`
  (`securedUsd × 1.0 + unsecuredUsd × 0.5`) as the anti-Sybil `XLN-1000` telemetry proxy (`MML edges`).
- Institutional Review Committee (`bun run review:committee`, owner 2026-12-07): whenever updating
  public documentation, web reading surfaces, or architectural explainers, walk the live rendered
  browser pages with the 5-seat Institutional Review Committee—(1) Central Banker / Financial
  Stability Policymaker, (2) Commercial Bank Chief Architect, (3) Stripe / Global FinTech Principal,
  (4) Coinbase / Institutional Custody CTO, and (5) Paradigm / Mechanism-Design Partner—recording
  both quantitative `/1000` scores and visceral first-impression notes. Optimize strictly for
  serious policymakers, bankers, and elite fintech/crypto engineers, never generic retail hype.
- Users are everyone: nobody wants to lose money to an exchange hack, censorship or a
  counterparty. There is no narrow launch segment. The product is about hubs and banks.
- Pro mode is a plain wallet toggle, on by default. The protocol supports everything without
  flags or modes. The raw account view and the collateral split stay visible to everyone; the
  wallet shows one bar where width is dollars and colour is safety.
- Explainers for ordinary people must be about hubs and banks, obvious at a glance, with almost
  no text. Abstract dots, queues of anonymous circles and dashboards were rejected.
