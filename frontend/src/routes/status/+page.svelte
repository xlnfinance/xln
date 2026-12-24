<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import LastWalk from '#lib/components/QA/LastWalk.svelte';

  type HealthResponse = {
    systemOk?: boolean;
    timestamp?: number;
    bootstrapReserves?: {
      ok?: boolean;
      entityCount?: number;
      requiredTokenCount?: number;
      entities?: Array<{
        entityId: string;
        role: string;
        ready: boolean;
        tokens: Array<{ symbol: string; current: string; decimals: number; ready: boolean }>;
      }>;
    };
    process?: {
      cpuCount?: number;
      uptimeSec?: number;
      rssBytes?: number;
      childCount?: number;
      memory?: { freeBytes: number; freePct: number; totalBytes: number };
      children?: Array<{ name: string; role: string; online: boolean; pid: number | null; restartCount: number }>;
    };
    disk?: {
      ok?: boolean;
      freeGiB?: number;
      usedPct?: number;
    };
    storage?: {
      ok?: boolean;
      disk?: { freeBytes: number; totalBytes: number; usedBytes: number };
    };
    hubs?: Array<{
      name: string;
      online: boolean;
      selfRelayPresence?: boolean;
      refusals?: Array<{ what: 'payment' | 'swap'; why: string; count: number }>;
    }>;
    source?: {
      gitHead?: string;
      gitBranch?: string;
      dirty?: boolean;
      height?: number;
    };
    relay?: { clientCount?: number };
    marketMaker?: { ok?: boolean; phase?: string; startupPhase?: string };
  };

  type TowerHealth = { ok?: boolean; status?: string; monitoredAccounts?: number; sweeps?: number };
  type PublicHub = {
    name?: string;
    entityId?: string;
    runtimeId?: string;
    online?: boolean;
    wsUrl?: string;
    metadata?: { jurisdiction?: { name?: string; chainId?: number } };
  };

  let health = $state<HealthResponse | null>(null);
  let tower = $state<TowerHealth | null>(null);
  let towerChecked = $state<boolean>(false);
  let hubs = $state<PublicHub[]>([]);
  let lastUpdated = $state<string>('—');
  let loadError = $state<string>('');
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;

  const shortHex = (value?: string): string =>
    value && value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value ?? '—';

  const fmtGiB = (bytes?: number): string =>
    typeof bytes === 'number' && Number.isFinite(bytes) ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : '—';

  const fmtMiB = (bytes?: number): string =>
    typeof bytes === 'number' && Number.isFinite(bytes) ? `${Math.round(bytes / 1024 ** 2)} MB` : '—';

  const fmtDisk = (h: HealthResponse | null): string => {
    if (typeof h?.disk?.freeGiB === 'number' && Number.isFinite(h.disk.freeGiB)) {
      const pct = typeof h.disk.usedPct === 'number' ? ` (${h.disk.usedPct.toFixed(0)}% used)` : '';
      return `${h.disk.freeGiB.toFixed(1)} GiB free${pct}`;
    }
    return fmtGiB(h?.storage?.disk?.freeBytes);
  };

  const fmtMemory = (h: HealthResponse | null): string => {
    if (h?.process?.memory) {
      return `RAM free ${fmtGiB(h.process.memory.freeBytes)} / ${fmtGiB(h.process.memory.totalBytes)}`;
    }
    if (typeof h?.process?.rssBytes === 'number') {
      return `Node RSS ${fmtMiB(h.process.rssBytes)}`;
    }
    return 'RAM —';
  };

  const fmtUptime = (sec?: number): string => {
    if (typeof sec !== 'number' || !Number.isFinite(sec)) return '—';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m ${Math.floor(sec % 60)}s`;
  };

  const refused = $derived((health?.hubs ?? []).flatMap(({ name, refusals }) =>
    refusals ? ([['payment', 'Payments'], ['swap', 'Swap orders']] as const).map(([what, label]) => {
      const rows = refusals.filter(row => row.what === what);
      return {
        name,
        label,
        count: rows.reduce((sum, row) => sum + row.count, 0),
        why: rows.map(row => `${row.why} (${row.count})`).join(', ') || '—',
      };
    }) : []));

  async function refresh(): Promise<void> {
    if (inFlight) return;
    inFlight = true;
    try {
      // A server that accepts a request and never answers it is as unreachable as one that is gone.
      const request: RequestInit = { cache: 'no-store', signal: AbortSignal.timeout(10_000) };
      const [hRes, tRes, hubsRes] = await Promise.all([
        fetch('/api/health', request),
        fetch('/api/tower/healthz', request).catch(() => null),
        fetch('/api/hubs', request).catch(() => null),
      ]);
      if (!hRes.ok) throw new Error(`HTTP ${hRes.status}`);
      health = (await hRes.json()) as HealthResponse;
      tower = tRes && tRes.ok ? ((await tRes.json()) as TowerHealth) : null;
      towerChecked = true;
      if (hubsRes && hubsRes.ok) {
        const body = (await hubsRes.json()) as { hubs?: PublicHub[] };
        hubs = Array.isArray(body.hubs) ? body.hubs : [];
      }
      loadError = '';
      lastUpdated = new Date().toLocaleTimeString();
    } catch (err) {
      loadError = err instanceof Error ? err.message : String(err);
    } finally {
      inFlight = false;
    }
  }

  onMount(() => {
    void refresh();
    timer = setInterval(() => void refresh(), 5000);
  });

  onDestroy(() => {
    if (timer) clearInterval(timer);
  });
</script>

<svelte:head>
  <title>xln finance · Live Network Status</title>
</svelte:head>

<div class="status-shell">
  <header class="status-top">
    <div class="brand">
      <a href="/" class="logo">xln</a>
      <span class="pill" class:ok={!loadError && health?.systemOk} class:err={Boolean(loadError) || Boolean(health && !health.systemOk)}>
        {loadError ? 'Unreachable' : health?.systemOk ? 'Operational' : health ? 'Degraded' : 'Connecting…'}
      </span>
    </div>
    <nav class="nav-links">
      <a href="/ui/" class="btn primary">Open Flagship Wallet</a>
      <a href="/app?observer=1" class="btn">Observer</a>
      <a href="/roadmap" class="btn">Roadmap</a>
      <a href="#desktop" class="btn">Desktop App</a>
    </nav>
  </header>

  <main class="status-main" class:stale={Boolean(loadError)}>
    <section class="hero">
      <h1>Live Network Telemetry &amp; Proof Surface</h1>
      <p class="sub">
        Real-time operational heartbeat for XLN instant credit-collateral clearing across EVM &amp; TRON.
        Refreshes every 5s · Last answer: <strong>{lastUpdated}</strong>
      </p>
      {#if loadError}
        <p class="alert" role="alert">
          The server gives no valid answer, so its state is unknown. {health ? 'The grey values below are from its last answer. ' : ''}Your wallet keeps its signed Accounts. This page asks again every 5 seconds. ({loadError})
        </p>
      {/if}
    </section>
    <LastWalk />

    <section class="grid">
      <article class="card">
        <span class="k">Committed Runtime Frame</span>
        <strong class="v">#{health?.source?.height ?? '—'}</strong>
        <span class="meta">
          SHA <code>{health?.source?.gitHead?.slice(0, 9) ?? '—'}</code> ·
          {health?.source?.dirty === false ? 'clean tree' : 'local build'}
        </span>
      </article>

      <article class="card">
        <span class="k">Host Capacity &amp; Uptime</span>
        <strong class="v">{health?.process?.cpuCount ?? '—'} vCPU · {fmtUptime(health?.process?.uptimeSec)}</strong>
        <span class="meta">
          {fmtMemory(health)} · Disk {fmtDisk(health)}
        </span>
      </article>

      <article class="card">
        <span class="k">Watchtower Defense</span>
        <strong class="v">{tower?.ok ? 'Online · Active' : towerChecked ? 'Unavailable' : 'Checking…'}</strong>
        <span class="meta">
          Offline dispute counter-defense · MML counts unaffiliated commercial edges only
        </span>
      </article>

      <article class="card">
        <span class="k">Hub Mesh &amp; Orderbooks</span>
        <strong class="v">
          {health?.bootstrapReserves?.entityCount ?? '—'} Hub Entities · {health?.relay?.clientCount ?? '—'} Relay Peers
        </strong>
        <span class="meta">
          Bootstrap reserves: {health?.bootstrapReserves?.ok ? '100% funded' : 'syncing'} ·
          Tokens: {health?.bootstrapReserves?.requiredTokenCount ?? '—'}
        </span>
      </article>
    </section>

    {#if hubs.length}
      <section class="panel">
        <h2>Live Hub Mesh ({hubs.length} Entities · EVM &amp; TRON)</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Hub</th><th>Jurisdiction</th><th>Entity ID</th><th>Status</th><th>Endpoint</th></tr>
            </thead>
            <tbody>
              {#each hubs as hub}
                <tr>
                  <td><strong>{hub.name ?? 'Hub'}</strong></td>
                  <td>{hub.metadata?.jurisdiction?.name ?? '—'} (chain {hub.metadata?.jurisdiction?.chainId ?? '—'})</td>
                  <td><code>{shortHex(hub.entityId)}</code></td>
                  <td><span class="dot" class:on={hub.online !== false}></span>{hub.online !== false ? 'Online' : 'Offline'}</td>
                  <td><code>{hub.wsUrl ?? 'relay'}</code></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}

    {#if refused.length}
      <section class="panel">
        <h2>Refused in the last 24 hours</h2>
        <p class="sub">
          A refused payment or order moves no money. Each hub counts for itself since it last started, so a payment
          over two hubs can appear at both. Swaps between networks are not counted here.
        </p>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Hub</th><th>What</th><th>Refused</th><th>Why</th></tr>
            </thead>
            <tbody>
              {#each refused as row}
                <tr>
                  <td><strong>{row.name}</strong></td>
                  <td>{row.label}</td>
                  <td>{row.count}</td>
                  <td>{row.why}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}

    {#if health?.process?.children?.length}
      <section class="panel">
        <h2>Live Mesh Nodes</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Node</th><th>Role</th><th>Status</th><th>Restarts</th></tr>
            </thead>
            <tbody>
              {#each health.process.children as node}
                <tr>
                  <td><strong>{node.name}</strong></td>
                  <td>{node.role}</td>
                  <td><span class="dot" class:on={node.online}></span>{node.online ? 'Online' : 'Offline'}</td>
                  <td>{node.restartCount}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}

    <section class="panel desktop-panel" id="desktop">
      <h2>xln Finance Desktop App (macOS · Windows · Linux)</h2>
      <p>
        Web wallets are convenient for testing and small balances, but browser extensions and remote origins
        enlarge your attack surface. For serious funds and treasury management, run the native sandboxed
        <strong>xln Finance Desktop</strong> Electron app with isolated local runtime storage, OS Keychain
        (`safeStorage`), `xln://` deep links, and instant switching between `xln.finance` and local nodes.
      </p>
      <p><a href="/install" class="btn">Install the desktop app</a></p>
      <p class="sub">
        Shortcuts inside Desktop: <code>Cmd/Ctrl+1</code> Flagship Wallet · <code>Cmd/Ctrl+2</code> Network Observer · <code>Cmd/Ctrl+3</code> Live Status.
      </p>
    </section>
  </main>
</div>

<style>
  :global(body) {
    margin: 0;
    background: #0a0c10;
    color: #eef2f6;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }
  .status-shell { min-height: 100vh; padding: 24px clamp(16px, 4vw, 48px) 64px; max-width: 1120px; margin: 0 auto; }
  .status-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 20px; border-bottom: 1px solid #1d232d; }
  .brand { display: flex; align-items: center; gap: 12px; }
  .logo { font-size: 22px; font-weight: 700; letter-spacing: -0.04em; color: #f8fafc; text-decoration: none; }
  .pill { font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px; background: #1e242f; color: #94a3b8; }
  .pill.ok { background: rgba(110, 231, 183, 0.14); color: #6ee7b7; border: 1px solid rgba(110, 231, 183, 0.35); }
  .pill.err { background: rgba(248, 113, 113, 0.14); color: #fca5a5; }
  .nav-links { display: flex; flex-wrap: wrap; gap: 8px; }
  .btn { padding: 8px 14px; border-radius: 10px; border: 1px solid #262f3d; background: #12161f; color: #e2e8f0; text-decoration: none; font-size: 13px; font-weight: 600; }
  .btn.primary { background: #6ee7b7; color: #062118; border-color: #6ee7b7; }
  .hero { margin: 28px 0 24px; }
  .hero h1 { margin: 0 0 8px; font-size: clamp(24px, 3vw, 34px); letter-spacing: -0.03em; }
  .sub { margin: 0; color: #94a3b8; font-size: 14px; line-height: 1.5; }
  .alert { margin-top: 12px; padding: 10px 14px; border-radius: 10px; background: rgba(248, 113, 113, 0.12); color: #fca5a5; font-size: 13px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; margin-bottom: 24px; }
  .card, .panel { background: #11151d; border: 1px solid #1f2733; border-radius: 14px; padding: 18px; }
  .card { display: flex; flex-direction: column; gap: 6px; }
  .k { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: #8c99ad; }
  .v { font-size: 20px; font-weight: 700; color: #f8fafc; letter-spacing: -0.02em; }
  .meta { font-size: 12px; color: #94a3b8; }
  .panel { margin-bottom: 20px; }
  .panel h2 { margin: 0 0 12px; font-size: 17px; color: #f1f5f9; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #1c222d; }
  th { color: #8c99ad; font-weight: 600; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #f87171; margin-right: 8px; }
  .dot.on { background: #6ee7b7; }
  /* The last answer says nothing about the server now, so nothing in it stays green. */
  .status-main.stale > section:not(.hero):not(.desktop-panel) { filter: grayscale(1); opacity: 0.55; }
  code { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 0.92em; color: #a7f3d0; }
</style>
