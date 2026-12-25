# Release 3.1 Verification & Independent 2/2 Review Evidence (`5f68a27eb`)

- **Candidate SHA:** `5f68a27ebee19b9d637575cc58bed7dc6c73b34a` (`19f4b5322..5f68a27eb`)
- **Base (`origin/main` before push):** `4b0eb4a730300a9ad8194d46117a654595024bb7` (Release 3 live)
- **Date:** `2026-12-26` (UTC+7)
- **Scope:** TypeScript-first Release 3.1 (per owner ruling, Rust `rscore/` parity re-enablement is deferred to Release 4).

## 1. Key Fixes Verified (`19f4b5322..5f68a27eb`)

- **`25d2ce56a` + `8deef7b3e` + `5f68a27eb`**:
  - `core/entity/consensus/frame/application.ts`: exhaustive `mutatesAccountProofBody(account, tx)` across all 23 `AccountTx` variants (`set_credit_limit` returns `!account.state.deltas.has(tx.data.tokenId)`, 5 metadata/request-only txs return `false`, 17 mutating txs return `true`, fail-closed `default:` throws `ACCOUNT_TX_TYPE_UNSUPPORTED`).
  - `core/entity/consensus/account/execution-stage.ts`: replaced `try/catch` around `assertAccountTxsAdmissible` with pure `accountTxAdmissionError` (zero swallowed errors) and preserved full `stagedTxs` arrays across `checkpoint()`/`rollbackTo()`.
  - `core/support/telemetry-redaction.ts`: colon-chained `PUBLIC_HEX_PREFIX_CODE`, `SENSITIVE_HEX_CODE`, zero non-null assertions, and expanded credential token prefixes (`controlToken`, `resetToken`, `authToken`, `sessionToken`, `importToken`, etc.) preserving `quoteToken`, `baseToken`, and `tokens`.
  - `core/__tests__/entity/consensus/account-worker-determinism.test.ts`: fixed invalid `credit_limit` fixture and added real 2-frame counterexample tests (`set_credit_limit` new token `99` proving `POST_SETTLEMENT_PROOF_BODY_HASH_MISMATCH`, existing token `1` control, standalone `swap_cancel_request` control, fail-closed unknown `tx.type`).
  - `core/__tests__/support/diagnostics/diagnostics-v5.test.ts`: added chained-code and token-redaction regressions.
- Earlier R3.1 commits included in `19f4b5322..5f68a27eb`: `external.ts`, `Shell.tsx`, `lending-submit.ts`, `custody/bridge/shop.ts`, doc link cleanup, `safety.ts` default-deny WAL sync, `reveal-carrier.ts` `preWindow`/`try..finally`, `settle.ts` Stage-1 guard, `orderbook/index.ts` `queuedSwapResolutions`.

## 2. M3 Verification Results (`5f68a27eb`)

- Focused tests:
  - `account-worker-determinism.test.ts` + `diagnostics-v5.test.ts`: **18/18 PASS** (`189` expects)
  - `settlement-transition.test.ts` + `settlement-execute-atomicity.test.ts` + `authority-stage-failure.test.ts` + `cross-j-opening-lifecycle.test.ts`: **82/82 PASS** (`588` expects)
  - `cross-jurisdiction-reveal-carrier.test.ts` (solo): **51/51 PASS** (`189` expects)
- Core checks & builds:
  - `bun run check`: **PASS**
  - `bun run build:static`: **PASS**
  - `bun run security:audit-pack`: **PASS** (`open=0`, total=969)
- `bun run gate:core` (`report=.logs/mainnet-preflight-2026-12-25T22-01-43-733Z.json`):
  - `[core/source]`: **PASS**
  - `[core/invariant]`: **67/67 PASS** (`20,821` expects)
  - `[core/security]`: **PASS** (`open=0`)
  - `[core/unit]`: `8,220 pass / 17 fail` (`961,818` expects across `1,083` files); `public-proof-smoke.test.ts` **exit=0** (`146.92s`). The ONLY 2 failing files are:
    1. `anvil-state-reload.test.ts` (1 fail: `ANVIL_KEYS_TEST_EXITED` — M3 runs `anvil 1.7.1`, lacking `--fund-accounts` from pinned `v1.10.1`; verify on Linux Push CI).
    2. `cross-jurisdiction-reveal-carrier.test.ts` (16 fails: parallel CPU-load timeout inside `test:unit`; passed **51/51 solo** on `5f68a27eb`).
  - `[core/parity]` (`rscore:check`): `xln_rscore_runtime` `672/673` — 1 pre-existing parity drift (`processor::projection::settlement_rejection_tests::random_sequences_match_typescript`, traced to TS `72d14331e`). Deferred to R4 Rust parity re-enable gate.

## 3. Independent 2/2 SHA Reviews (`5f68a27eb`)

- **Claude Opus 5.6 (`--effort high`):** **`VERDICT: APPROVE`**
  - Receipt: `/Users/ra/xln-improve/audits-systemic/review-sha-5f68a27eb-opus56.md`
  - Non-blocking R4 items recorded: mixed `XLN_TS_ACCOUNT_WORKERS=0` vs workers on same Entity (`settle.ts:189`), 64-char `scrubHex` lookbehind window, freeze filter without status change (`execution-stage.ts:557`), `resolveHubPolicyVersion` `2^53-1` cap (`admin.ts`).
- **Gemini Neon (`XHigh`):** **`VERDICT: APPROVE`**
  - Receipt: `/Users/ra/xln-improve/audits-systemic/review-sha-5f68a27eb-neon.md`
  - Non-blocking note: `X_SECRET:CODE:...` in `diagnostics-v5.test.ts` is already scrubbed earlier by `PLAIN_FIELD`.

## 4. Explicit Deferrals to Release 4

- `rscore/crates/entity-kernel/src/resident.rs:2658-2749` (`materialize_deferred_settlement_approvals`) does not yet inspect `kernel.proposal_work` for staged `settle_transition` or ProofBody-mutating txs. Deferred to the R4 Rust parity re-enable gate together with `random_sequences_match_typescript` and `O04` (`6 P0 + 11 P1`).
- Linux Push CI verification of `anvil-state-reload.test.ts` (pinned `anvil v1.10.1`) runs immediately after push.
