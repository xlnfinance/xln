# Svelte (`frontend/`) vs React (`ui/`) Parity

Generated from read-only comparison of `/Users/ra/xln-orch/frontend/src/` and `/Users/ra/xln-orch/ui/src/` (2026-12-19).

Only the React wallet gates releases. The Svelte wallet is switched off; its code stays.

## Owner Decisions Reflected

- **Flagship focus**: Active development focuses strictly on React (`/ui/`). Do **not** delete Svelte (`/app`, `frontend/`). Both share the canonical runtime, jurisdiction watcher, and storage via `Wallet Runtime Bridge` and `ShellSwitcher`.
- **PRO mode parity target**: React `proMode` (`xln-ui-pro-mode` in `ui/src/runtime/store.ts`, toggled in `ui/src/screens/Home.tsx`) exposes the **Network Graph**, **Database & WAL Inspector**, **J-Machine & Replica Inspector**, **Conservation-Law Solvency Check**, and **Gossip Directory** via `/inspector` alongside existing pro controls.
- **Move buckets & terminology**: Move works across all 3 ownership buckets — **Jurisdiction** (never call it `"on-chain"` or `"chain"` in user copy), **Reserve** (Depository), and **Account**.

## 1. Capability Matrix

Status key: `Complete` | `Partial` | `Missing` | `Pro-Only` (gated behind React `proMode`).

| Route / Feature | Svelte file(s) | React file(s) | Status |
|---|---|---|---|
| Shell switcher (`Wallet Runtime Bridge`) | `lib/wallet-shells/registry.ts`, `Topbar.svelte` | `components/ShellSwitcher.tsx`, `components/Shell.tsx` | Complete |
| Gate / Create / Unlock / Restore / Password vault | `components/Views/RuntimeCreation.svelte`, `WalletUnlock.svelte` | `screens/Gate.tsx`, `components/gate/*`, `components/RestoreChoice.tsx` | Complete |
| Remote runtime import / attach | `components/Runtime/RemoteRuntimeManager.svelte` | `components/RemoteRuntimeImport.tsx` | Partial (single attach) |
| Home / Balances / Faucets / Entity switcher | `EntityAssetsTab.svelte`, `AssetFaucetCard.svelte` | `screens/Home.tsx`, `screens/Assets.tsx`, `components/home/*` | Complete |
| Dense operator console (`Desk`) | Dock multi-pane layout | `screens/Desk.tsx` | Pro-Only |
| Pay (HTLC, routing, invoice checkout, QR scan) | `PaymentPanel.svelte`, `payment-routing.ts` | `screens/Pay.tsx`, `screens/PaymentRoutes.tsx`, `components/ScanSheet.tsx` | Complete |
| Receive / Invoices / QR / Print | `ReceivePanel.svelte`, `xlnInvoice.ts` | `screens/Receive.tsx`, `components/ReceiveCapacity.tsx` | Complete |
| Same-J & Cross-J Swap / Orderbook | `SwapPanel.svelte`, `OrderbookPanel.svelte` | `screens/Swap.tsx`, `components/Orderbook.tsx`, `components/ManualSwapRoutes.tsx` | Complete |
| Move (all 3 buckets, all 9 routes) | `MoveWorkspace.svelte`, `move-routes.ts` | `screens/Move.tsx`, `runtime/financial/move.ts`, `components/WithdrawSheet.tsx` | Complete |
| Pending batch preview / clear / broadcast | `PendingBatchNotice.svelte` | `components/PendingBatch.tsx`, `components/BatchFeeWarning.tsx` | Complete |
| Lending (pool/term/borrow/repay/policy) | `LendingPanel.svelte` | `screens/Lending.tsx`, `components/Lending*.tsx`, `components/LoanSheet.tsx` | Complete |
| Debts & enforcement | `DebtPanel.svelte` | `screens/Assets.tsx`, `runtime/financial/debts.ts` | Complete |
| Accounts: Open / Configure / Credit / Collateral / Dispute / Settlement | `account/ui/*`, `SettlementPanel.svelte`, `FormationPanel.svelte` | `screens/Manage.tsx`, `screens/AccountDetail.tsx`, `components/account/*` | Complete |
| Account Load Testing (hub, testnet) | `LoadTestingPanel.svelte` | `components/account/load-testing/Panel.tsx` | Pro-Only |
| Ownership / Board / Shares / Takeover / Charter | `OwnershipPanel.svelte` | `screens/Ownership.tsx`, `components/ownership/*` | Complete |
| Security / Recovery / Watchtower / Backup / Push | `PushWakePanel.svelte` | `screens/Sovereignty.tsx`, `components/Watchtower.tsx`, `components/PushNotifications.tsx` | Complete |
| Activity / Search / Pagination / CSV / Proofs | `ActivityHistoryPanel.svelte` | `screens/Activity.tsx`, `components/history/*` | Complete |
| Clause Lab | `workspace/*` | `screens/ClauseLab.tsx`, `components/clauses/ArgumentFields.tsx` | Complete |
| Command Palette (`⌘K`) | `CommandPalette.svelte` | `components/Palette.tsx` | Complete |
| Settings: Profile / Appearance / Vault / Skins / Consensus / Stack Manager | `EntityPanelTabs.svelte`, `StackManager.svelte` | `screens/Settings.tsx`, `components/settings/*` | Complete |
| Network Topology Graph & RCPAN Inspector | `Graph3DViewport.svelte`, `Graph3DPanel.svelte`, `RcpanAccountPanel.svelte` | `screens/Inspector.tsx`, `components/inspector/GraphInspector.tsx` | Pro-Only (2D SVG) |
| IndexedDB / LevelDB Binary Inspector & Runtime Diagnostics | `IndexedDbInspector.svelte`, `RuntimeDiagnosticsPanel.svelte` | `components/inspector/DatabaseInspector.tsx`, `storage-decoder.ts` | Pro-Only |
| J-Machine Bytecode / Replica / Solvency / Gossip Inspector | `JMachineInspectorPanel.svelte`, `SolvencyPanel.svelte`, `GossipPanel.svelte` | `components/inspector/ReplicaInspector.tsx` | Pro-Only |
| TimeMachine / Multi-Runtime Replay | `TimeMachine.svelte`, `NetworkMachineTimeline.svelte` | Deferred | Missing |
| 3D WebGL / WebXR VR Observer | `Graph3DViewport.svelte`, `VRControlsHUD.svelte` | Deferred (2D SVG ships in `/inspector`) | Missing |
| Console / Log Viewer & REPL | `ConsolePanel.svelte` | Deferred | Missing |
| Architect (Scenarios / Banker Demo / +100 Entities) | `ArchitectPanel.svelte` | Deferred | Missing |
| Runtime Storage Limits & Performance Budgets | `RuntimeStorageLimits.svelte`, `RuntimePerformanceBudgets.svelte` | Deferred (read-only display in `/inspector`) | Partial |
| Account bar style picker & Tab style picker | `AccountAppearancePanel.svelte`, `TabStylePicker.svelte` | Deferred | Missing |
| Localization (`i18n`, 10 locales) | `lib/i18n/*` | English-only | Missing |

## 2. Prioritized Remaining Long-Tail (Non-Blocking for Launch)

1. `TimeMachine` & `NetworkMachineTimeline` (multi-runtime frame scrubbing & replay).
2. `RuntimeIOPanel` & `ConsolePanel` (structured R->E->A frame log viewer + whitelisted REPL).
3. `RuntimeStorageLimits` & `RuntimePerformanceBudgets` (editable WAL rollover GiB & perf alarm thresholds).
4. `RemoteRuntimeManager` bulk attach & `AddJMachine` custom Jurisdiction deployment form.
5. `ArchitectPanel` sandbox scenario launcher, 3D WebGL observer wrapper, and shared `i18n` dictionaries.
