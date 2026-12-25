# Diagnostics v5 Evidence & 2/2 SHA Review Receipt

- **Base live commit:** `4b0eb4a730300a9ad8194d46117a654595024bb7`
- **Feature commit:** `027a6139940da737918201c7420052efc180dba5` (`SPEC-DEBUG-BENCH-V5.md`, SHA-256 `fc544e042103989f1c85c0bead8e6353c8f5dd439aa07e09d9c72a174ca8eebf`, 4/4 `APPROVE`)
- **Fixup commit:** `a036b5ed5134e10259ed5dcfe624b34ad3674983` (binds `performance.now()` receiver, defers clean shutdown sentinel until `failures === 0 && code === 0`, adds bounded FIFO `auditRetryEvents` cap 256 outside `clearPendingAuditEvents`, scrubs camelCase secrets in strings, removes empty `catch` in `lifecycle.ts`, propagates real `authSource`, drops dead `DIRECT_INBOUND_REJECTED`, fixes `fatalByKey` hydration/eviction, guards `Origin: null` and `[::1]` suffix, clears `flushTimer`, deletes `nestedPerfUs` when unset)

## M3 Verification (`w-diag-v5`, `bun run stand:run`)
- `bun test` (7 core files incl. `diagnostics-v5.test.ts` 11/11, `telemetry-redaction`, `env-events-audit-commit`, `relay-incident-journal`, `hub-http-admission`, `operator-access`, `health-redaction`): **83 pass, 0 fail (895 expect() calls)**
- `bun build core/support/diagnostics/perf-ring.ts --target=node` + `node` (`Bun` absent): **`NODE_PERF_NOW_OK 11661`**
- `bun tools/soundcheck.ts`: **`SOUNDCHECK_OK gates=10`** (`eslint-ratchet`, `unsafe-types`, `frontend-unsafe-types`, `determinism`, `no-weak-collections`, `runtime-dependencies`, `fints-negative-types`, `fints-compiler-policy`, `fints-decoder-authority`, `nested-hash-coverage`)
- `bun run check:runtime-types`: **PASS** (`@typescript/native` `ts7`)
- `bun run check:ui-types`: **PASS**
- `bun run check:unused-surface`: **`UNUSED_SURFACE_OK runtimeDebt=0 externalRuntime=22 nonRuntimeDebt=0 new=0 stale=0`**
- `bun run check:ui-tests`: **611 pass, 0 fail (6061 expect() calls, 122 files, 10.43s)**

## 2/2 Independent SHA Review on `a036b5ed5134e10259ed5dcfe624b34ad3674983`
- **Gemini Neon (XHigh):** `VERDICT: APPROVE` (`/Users/ra/xln-improve/audits-systemic/review-sha-a036b5ed5-neon.md`)
- **Claude Opus 5.6:** `VERDICT: APPROVE` (`/Users/ra/xln-improve/audits-systemic/review-sha-a036b5ed5-opus56.md`)

## Open Follow-Ups (Tracked for Release 3.1 / 4)
- Add byte cap alongside 256-event cap on `auditRetryEvents` in `env-events.ts`.
- Add real-browser Playwright regression for `nowMicros()` (`Bun` absent), on/off/throwing-sink replay parity test, and overhead benchmark.
- Wire `ensureErrorFeedRegistered()` inside `core/node/api/public/browser.ts` (`/runtime.js`), redact `hub-runtime-transport.ts:125` `debug.lastError.error`, normalize `custody` `apiBaseUrl` (`orchestrator.ts:1625`), and bracket IPv6 literal in `normalizeLoopbackHost('::1')`.
- Re-check `check:contract-artifact-drift` during full Release 3.1 M3 gate (timed out at 25s during partial run; zero Solidity files changed).
