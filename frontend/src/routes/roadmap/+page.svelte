<script lang="ts">
  type RoadmapItem = {
    title: string;
    detail: string;
    done: boolean;
    proof?: string;
  };

  type RoadmapLayer = {
    id: string;
    name: string;
    subtitle: string;
    items: RoadmapItem[];
  };

  const layers: RoadmapLayer[] = [
    {
      id: 'layer-1',
      name: 'Layer 1 · Cryptographic Trust & Safety',
      subtitle: 'Deterministic RJEA engine, FinTS safety, real-clock disputes, and formal verification.',
      items: [
        { title: 'Deterministic RJEA Engine (TS canonical)', detail: 'W1 vs W4 check:determinism 20/20 PASS, WAL tokenRegistry determinism, localeCompare removed.', done: true, proof: '69c518d15' },
        { title: '43/43 Release Integration Gate', detail: 'Clean single-SHA gate:release pass across React /ui/ and Svelte /app.', done: true, proof: 'eac56ef79' },
        { title: 'Genuine Native TRON (TVM) Proof', detail: '7/7 native phases verified on pinned java-tron 4.8.2.1.', done: true, proof: 'java-tron 4.8.2.1' },
        { title: '100k-Account Hub Scale Benchmark', detail: '7.2s pass, 386 MiB RSS, 1.2 ms cold disk read, 7-12 ms durable writes.', done: true, proof: 'radapter 100k' },
        { title: 'Upgraded Production Node & Live /status', detail: 'xln.finance on 4 dedicated vCPU / 8 GB RAM / 150 GB NVMe with live telemetry.', done: true, proof: '2267a34cb' },
        { title: 'Repo Hygiene & Anti-Bloat Gate', detail: '23 dead files (-8,796 LOC) removed; check:repo-bloat blocks >2 MiB binary artifacts.', done: true, proof: '4c7a0323d' },
        { title: 'Full 160/160 Isolated E2E + 1h Soak (gate:mainnet)', detail: '31/31 heavy MM shards green; completing full 160/160 sweep and uninterrupted 60-min soak.', done: false },
        { title: 'EntityProvider.sol P0 Governance Hardening', detail: 'EIP-7201 checkpointed CONTROL voting (anti-flash-loan), single-snapshot same-tier cancel, DGCL §160(c)/Irish CA s.109 treasury & own-reserve exclusion, anti-dilution releaseControlSharesByControl, Entity #1 Foundation apex + monotonic sovereign ratchet.', done: true, proof: '10/10 Foundry' },
        { title: '10M-Step Foundry Invariant Fuzzing', detail: 'Conservation-of-value and non-inflation invariants across Depository, Account, HankoVerifier, EntityProvider.', done: false },
        { title: 'Sepolia 3-Dispute Real-Clock Drill & Bounty Launch', detail: 'On-chain collateral, debt-row, and Watchtower counter-dispute proofs + Attack-the-Hub bounty.', done: false },
      ],
    },
    {
      id: 'layer-2',
      name: 'Layer 2 · MML & Revenue Engine',
      subtitle: 'Zero-gas cross-network clearing, developer SDKs, and turnkey independent hubs.',
      items: [
        { title: '4 Core Financial Flows (EVM + TVM)', detail: 'Pay, Same-J Swap, Cross-Swap (USDT-TRC20 <-> USDC/WETH-ERC20), and Lending on one Runtime.', done: true },
        { title: 'Multi-Shell Flagship Wallet (/ui/ + /app)', detail: 'Obsidian+Sage React /ui/ with Protocol X-Ray (RCPAN) + Svelte /app Observer + web security notice.', done: true, proof: '2267a34cb' },
        { title: 'Universal @xln/sdk Foundation', detail: 'Zero-dependency TS client + canonical #pay/ and xln:// invoice builders (packages/sdk/).', done: true, proof: '2267a34cb' },
        { title: 'Public Attack-the-Hub Bounty Brief', detail: 'Scope, severity tiers, and deterministic Foundry/Bun reproduction rules (docs/security-bounty.md).', done: true, proof: '2267a34cb' },
        { title: 'AI-Agent HTTP 402 Micropayment Middleware', detail: '5-line Fetch/Bun/MCP middleware (packages/sdk/http402.ts) for sub-cent zero-gas M2M settlement.', done: true, proof: '@xln/sdk' },
        { title: 'Hub-in-a-Box (docker compose up)', detail: '5-minute turnkey independent Hub + Watchtower operator deployment kit (ops/deploy/hub-in-a-box/).', done: true, proof: 'docker-compose' },
        { title: 'External Market Maker Bot SDK', detail: 'Exact BigInt inventory-skew two-sided quoting engine in @xln/sdk (packages/sdk/mm-bot.ts).', done: true, proof: '@xln/sdk' },
        { title: 'Mainnet v1 Launch & Live Unaffiliated MML', detail: 'Open Ethereum + TRON launch with real-time unaffiliated commercial edge MML tracking.', done: false },
      ],
    },
    {
      id: 'layer-3',
      name: 'Layer 3 · Civilization Scale',
      subtitle: 'Native self-custodial apps, borderless corporate entities, and programmable finance.',
      items: [
        { title: 'Native Desktop App (Electron · macOS/Win/Linux)', detail: 'Sandboxed local wallet with /ui/ + /app + /status, OS Keychain (safeStorage), xln://, live proxy.', done: true, proof: '2267a34cb' },
        { title: 'Recursive HankoVerifier.sol Corporate DAG', detail: 'Zero-transfer-agent multi-tier entity signing (Holding -> Subsidiary -> SPV).', done: true },
        { title: 'B/C/D Corporate-Law Parity Audit', detail: 'Full soundness and Delaware DGCL / Irish Companies Act 2014 parity & superiority blueprint.', done: true },
        { title: 'Signed Desktop Installers (.dmg / .exe / .AppImage)', detail: 'Notarized macOS, signed Windows, and Linux release packages.', done: false },
        { title: 'Native Mobile Apps (Android APK + iOS)', detail: 'Capacitor builds tested on physical hardware (Android & iPhone).', done: false },
        { title: 'B/C/D Corporate Stack v1.1', detail: 'T+0 record-date declareDividend payouts, >=75% Special Resolutions, charter amendments & anti-dilution.', done: false },
        { title: 'Rust H1 High-TPS Accelerator (rscore/)', detail: 'Post-launch >5,000 live committed ops/s per hub node with WAL/fsync.', done: false },
        { title: 'Delta Transformers v1.1', detail: 'Programmable escrow, subscriptions, B2B factoring, and decentralized hub insurance pools.', done: false },
      ],
    },
  ];

  let filter = $state<'all' | 'done' | 'open'>('all');

  const totalCount = layers.reduce((acc, layer) => acc + layer.items.length, 0);
  const doneCount = layers.reduce((acc, layer) => acc + layer.items.filter(i => i.done).length, 0);
  const totalPct = Math.round((doneCount / totalCount) * 100);

  const visibleItems = (items: RoadmapItem[]) =>
    filter === 'all' ? items : items.filter(item => (filter === 'done' ? item.done : !item.done));
</script>

<svelte:head>
  <title>xln finance · Public Roadmap &amp; Progress</title>
</svelte:head>

<div class="rm-shell">
  <header class="rm-top">
    <div class="brand">
      <a href="/" class="logo">xln</a>
      <span class="badge">Roadmap · {doneCount}/{totalCount} ({totalPct}%)</span>
    </div>
    <nav class="nav-links">
      <a href="/ui/" class="btn primary">Open Wallet</a>
      <a href="/status" class="btn">Live Status</a>
      <a href="https://github.com/xlnfinance/xln/blob/main/docs/roadmap.md" target="_blank" rel="noreferrer" class="btn">Markdown on GitHub ↗</a>
    </nav>
  </header>

  <main class="rm-main">
    <section class="hero">
      <h1>XLN Public Roadmap &amp; Execution Tracker</h1>
      <p class="sub">
        Transparent milestone progress from deterministic TypeScript clearing on EVM &amp; TRON to borderless corporate finance.
        Synced with <a href="https://github.com/xlnfinance/xln/blob/main/todo.md" target="_blank" rel="noreferrer">todo.md</a> and
        <a href="https://github.com/xlnfinance/xln/blob/main/docs/roadmap.md" target="_blank" rel="noreferrer">docs/roadmap.md</a>.
      </p>

      <div class="overall-bar">
        <div class="overall-meta">
          <strong>Overall Completion</strong>
          <span>{doneCount} of {totalCount} milestones ({totalPct}%)</span>
        </div>
        <div class="track"><div class="fill" style={`width:${totalPct}%`}></div></div>
      </div>

      <div class="filters" role="group" aria-label="Filter milestones">
        <button type="button" class:active={filter === 'all'} onclick={() => (filter = 'all')}>All ({totalCount})</button>
        <button type="button" class:active={filter === 'done'} onclick={() => (filter = 'done')}>Completed ({doneCount})</button>
        <button type="button" class:active={filter === 'open'} onclick={() => (filter = 'open')}>Remaining ({totalCount - doneCount})</button>
      </div>
    </section>

    {#each layers as layer}
      {@const lDone = layer.items.filter(i => i.done).length}
      {@const lPct = Math.round((lDone / layer.items.length) * 100)}
      {@const shown = visibleItems(layer.items)}
      <section class="layer-card" id={layer.id}>
        <div class="layer-head">
          <div>
            <h2>{layer.name}</h2>
            <p class="sub">{layer.subtitle}</p>
          </div>
          <div class="layer-stat">
            <strong>{lDone}/{layer.items.length}</strong>
            <span>{lPct}%</span>
          </div>
        </div>
        <div class="track sm"><div class="fill" style={`width:${lPct}%`}></div></div>
        <ul class="items">
          {#each shown as item}
            <li class:done={item.done}>
              <span class="check" aria-hidden="true">{item.done ? '✓' : '○'}</span>
              <div class="body">
                <div class="title-row">
                  <strong>{item.title}</strong>
                  {#if item.proof}
                    <code>{item.proof}</code>
                  {/if}
                </div>
                <p>{item.detail}</p>
              </div>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
  </main>
</div>

<style>
  :global(body) {
    margin: 0;
    background: #0a0c10;
    color: #eef2f6;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }
  .rm-shell { min-height: 100vh; padding: 24px clamp(16px, 4vw, 48px) 64px; max-width: 1080px; margin: 0 auto; }
  .rm-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 20px; border-bottom: 1px solid #1d232d; }
  .brand { display: flex; align-items: center; gap: 12px; }
  .logo { font-size: 22px; font-weight: 700; letter-spacing: -0.04em; color: #f8fafc; text-decoration: none; }
  .badge { font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px; background: rgba(110, 231, 183, 0.14); color: #6ee7b7; border: 1px solid rgba(110, 231, 183, 0.35); }
  .nav-links { display: flex; flex-wrap: wrap; gap: 8px; }
  .btn { padding: 8px 14px; border-radius: 10px; border: 1px solid #262f3d; background: #12161f; color: #e2e8f0; text-decoration: none; font-size: 13px; font-weight: 600; }
  .btn.primary { background: #6ee7b7; color: #062118; border-color: #6ee7b7; }
  .hero { margin: 28px 0 24px; }
  .hero h1 { margin: 0 0 8px; font-size: clamp(24px, 3vw, 34px); letter-spacing: -0.03em; }
  .sub { margin: 0; color: #94a3b8; font-size: 14px; line-height: 1.5; }
  .sub a { color: #6ee7b7; text-decoration: underline; }
  .overall-bar { margin: 18px 0; padding: 16px 18px; border-radius: 14px; background: #11151d; border: 1px solid #1f2733; }
  .overall-meta { display: flex; justify-content: space-between; font-size: 13px; margin-bottom: 10px; color: #cbd5e1; }
  .track { width: 100%; height: 10px; border-radius: 999px; background: #1b222e; overflow: hidden; }
  .track.sm { height: 6px; margin: 14px 0 16px; }
  .fill { height: 100%; background: linear-gradient(90deg, #34d399, #6ee7b7); border-radius: 999px; transition: width 0.25s ease; }
  .filters { display: flex; gap: 8px; margin-top: 14px; }
  .filters button { padding: 7px 14px; border-radius: 999px; border: 1px solid #262f3d; background: #11151d; color: #cbd5e1; font-size: 12px; font-weight: 600; cursor: pointer; }
  .filters button.active { background: rgba(110, 231, 183, 0.16); color: #6ee7b7; border-color: rgba(110, 231, 183, 0.45); }
  .layer-card { background: #11151d; border: 1px solid #1f2733; border-radius: 16px; padding: 20px; margin-bottom: 18px; }
  .layer-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
  .layer-head h2 { margin: 0 0 4px; font-size: 18px; color: #f8fafc; }
  .layer-stat { text-align: right; flex-shrink: 0; }
  .layer-stat strong { display: block; font-size: 18px; color: #6ee7b7; }
  .layer-stat span { font-size: 12px; color: #94a3b8; }
  .items { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
  .items li { display: flex; align-items: flex-start; gap: 12px; padding: 12px 14px; border-radius: 12px; background: #0d1017; border: 1px solid #1a212d; }
  .items li.done { border-color: rgba(110, 231, 183, 0.24); }
  .check { width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; font-size: 12px; font-weight: 700; flex-shrink: 0; background: #1b222e; color: #64748b; }
  .items li.done .check { background: rgba(110, 231, 183, 0.16); color: #6ee7b7; }
  .body { min-width: 0; flex: 1; }
  .title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 4px; }
  .title-row strong { font-size: 14px; color: #f1f5f9; }
  .title-row code { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 11px; padding: 2px 7px; border-radius: 6px; background: #151c27; color: #a7f3d0; }
  .body p { margin: 0; font-size: 13px; color: #94a3b8; line-height: 1.45; }
</style>
