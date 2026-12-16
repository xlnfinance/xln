<script lang="ts">
  import { onMount } from 'svelte';
  import { decodeHltProbe, PROBE_FILE_BYTES, type HltProbe } from '@xln/core/qa/hlt/probe';

  const local = import.meta.env.DEV && import.meta.env['VITE_QA_RECORDINGS'] === '1';
  const fmt = (n: number) => n.toLocaleString('en-US');
  const time = (n: number) => (n / 1_000).toFixed(3) + ' s';
  const stamp = (n: number) => new Date(n).toLocaleString('en-GB', {
    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const failure = {
    'window-full': 'Window full',
    'invalid-receipt': 'Invalid receipt',
    incomplete: 'Interrupted',
  };
  const status = (r: HltProbe) => r.result.kind === 'completed' ? 'Completed' : failure[r.result.reason];
  const maxRuns = 50;
  let rows = $state.raw<readonly HltProbe[]>([]);
  let selected = $state(0);
  let tick = $state(0);
  let playing = $state(false);
  let busy = $state(false);
  let error = $state('');
  let video = $state('');
  const run = $derived(rows[selected]);
  const sample = $derived(run?.samples[tick]);
  const last = $derived(run?.samples.at(-1));
  const complete = $derived(rows.filter(r => r.result.kind === 'completed').length);
  const trace = $derived(run && last ? run.samples.map(p =>
    [p.ms * 800 / Math.max(1, last.ms), 150 - p.matched * 140 / Math.max(1, last.matched)].join(',')).join(' ') : '');

  function select(index: number) {
    playing = false;
    selected = index;
    tick = Math.max(0, (rows[index]?.samples.length ?? 0) - 1);
  }

  function install(values: unknown) {
    if (!Array.isArray(values) || values.length > maxRuns) throw new Error('QA_RECORDINGS_SIZE');
    const next = values.map(decodeHltProbe).sort((a, b) => b.startedAt - a.startedAt);
    rows = next;
    select(0);
  }

  async function refresh() {
    busy = true;
    error = '';
    try {
      const response = await fetch('/__qa/probes', { cache: 'no-store', credentials: 'omit' });
      if (!response.ok) throw new Error('QA_HISTORY_UNAVAILABLE');
      install(await response.json());
      const skipped = Number(response.headers.get('X-QA-Skipped'));
      if (skipped > 0) error = `Skipped ${skipped} unreadable recording(s). Other results are shown below.`;
    } catch {
      error = 'Local history could not be read. Open individual JSON files to inspect them.';
    } finally {
      busy = false;
    }
  }

  async function openFiles(input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length) return;
    busy = true;
    error = '';
    try {
      if (files.length > maxRuns || files.some(f => f.size > PROBE_FILE_BYTES)) throw new Error('QA_RECORDING_LIMIT');
      install(await Promise.all(files.map(async f => JSON.parse(await f.text()))));
    } catch {
      error = 'Invalid probe recording. Choose up to 50 XLN JSON files of 32 KiB each.';
    } finally {
      busy = false;
    }
  }

  function play() {
    if (!run || run.samples.length < 2) return;
    if (tick >= run.samples.length - 1) tick = 0;
    playing = !playing;
  }

  $effect(() => {
    if (!playing || !run || !sample) return;
    const next = run.samples[tick + 1];
    if (!next) { playing = false; return; }
    const timer = setTimeout(() => { tick++; }, next.ms - sample.ms);
    return () => clearTimeout(timer);
  });

  function setVideo(file?: File) {
    if (video) URL.revokeObjectURL(video);
    video = file ? URL.createObjectURL(file) : '';
  }
  onMount(() => {
    if (local) void refresh();
    return () => setVideo();
  });
</script>

<main class="recordings" data-testid="qa-recordings">
  <header>
    <div>
      <div class="kicker">XLN / QUALITY ASSURANCE</div>
      <h1>Run recordings</h1>
    </div>
    <nav>
      <a href="/tools">All tools</a>
      {#if local}<button disabled={busy} onclick={refresh}>Refresh</button>{/if}
      <label class="action">Open JSON
        <input data-testid="qa-import" disabled={busy} type="file" accept=".json" multiple onchange={e => openFiles(e.currentTarget)} />
      </label>
    </nav>
  </header>
  {#if error}<p role="alert">{error}</p>{/if}
  <div class="intro"><span>Rust H1 · Same-J swaps</span><span>Short diagnostics only · Excluded from release TPS</span></div>
  {#if run}
    <div class="layout">
      <aside>
        <div class="spread"><strong>{rows.length} runs</strong><small>{complete} completed · {rows.length - complete} failed</small></div>
        <div class="history">
          {#each rows as item, i}
            <button data-testid="qa-recording" data-started-at={item.startedAt} data-status={item.result.kind}
              aria-pressed={i === selected} onclick={() => select(i)}>
              <span class="spread"><b class:fail={item.result.kind === 'failed'}>{status(item)}</b><span>{item.seconds} s</span></span>
              <span class="spread"><small>{stamp(item.startedAt)}</small><small>W{item.workers} · {item.batchMs} ms</small></span>
            </button>
          {/each}
        </div>
      </aside>
      <article data-testid="qa-detail">
        <div class="spread">
          <h2 class:fail={run.result.kind === 'failed'}>{status(run)}</h2>
          <small>{stamp(run.startedAt)} · {run.revision === 'unknown' ? 'Unversioned' : 'Base ' + run.revision.slice(0, 9)}</small>
        </div>
        <p>{fmt(run.users)} wallets · {run.workers} Rust workers · {run.seconds} s offered · {run.batchMs} ms batching</p>
        {#if run.result.kind === 'completed'}
          {@const result = run.result}
          <div class="stats">
            <div>Settled swaps<strong>{fmt(result.settled)}</strong></div>
            <div>Avg. swaps/s<strong>{fmt(Math.round(result.settled * 1000 / Math.max(run.seconds * 1000, result.settledMs)))}</strong></div>
            <div>Last match<strong>{time(result.matchedMs)}</strong></div>
            <div>Fully settled<strong>{time(result.settledMs)}</strong></div>
          </div>
          <p>{fmt(result.accounts)} account pairs verified. Average includes queue drain and bilateral readback.</p>
        {:else}
          <p class="warning">{run.result.reason === 'window-full' ? 'A wallet reached 32 outstanding offers. ' : ''}No verified settlement total or rate for this run.</p>
        {/if}
        {#if sample && last}
          {@const x = sample.ms * 800 / Math.max(1, last.ms)}
          {@const y = 150 - sample.matched * 140 / Math.max(1, last.matched)}
          <div class="chart">
            <div class="spread"><h3>Hub matches</h3><span>{time(sample.ms)}</span></div>
            <svg viewBox="0 0 800 160" role="img" aria-label="Cumulative hub matches by telemetry sample">
              <path d="M0 10H800 M0 80H800 M0 150H800" stroke="#38383d" />
              <polyline points={trace} stroke="#dbb369" fill="none" stroke-linejoin="round" stroke-width="3" />
              <path d={'M' + x + ' 0V160'} stroke="#faf5e8" stroke-dasharray="4 4"/>
              <circle cx={x} cy={y} r="6" fill="#faf5e8" />
            </svg>
            <div class="player">
              <button disabled={run.samples.length < 2} onclick={play}>{playing ? 'Pause' : 'Play'}</button>
              <input data-testid="qa-timeline" type="range" aria-label="Telemetry sample" min="0"
                max={run.samples.length - 1} step="1" bind:value={tick} oninput={() => { playing = false; }} />
              <span>{tick + 1} / {run.samples.length}</span>
            </div>
            <div class="spread"><strong>{fmt(sample.matched)} matches</strong><span>{fmt(sample.resolving)} offers resolving</span></div>
            <small>Elapsed from the first recorded sample. Matches alone do not establish bilateral settlement.</small>
          </div>
        {:else}
          <p>No hub samples available.</p>
        {/if}
      </article>
    </div>
  {:else}
    <section>
      <h2>{busy ? 'Reading recordings…' : 'Open a short HLT recording'}</h2>
      <p>Select JSON files from <code>.logs/qa/hlt/probes</code> to review matches and settlement. Files stay in this tab.</p>
    </section>
  {/if}
  <section>
    <div class="spread"><h2>E2E video</h2>
      <label class="action">Open video
        <input type="file" accept="video/webm,video/mp4" onchange={e => setVideo(e.currentTarget.files?.[0])} />
      </label>
    </div>
    {#if video}
      <video src={video} controls muted playsinline><track kind="captions" /></video>
      <button onclick={() => setVideo()}>Close video</button>
    {:else}
      <p>Review a local Playwright WebM or MP4 recording alongside the selected run.</p>
    {/if}
  </section>
</main>

<style>
  .recordings {
    --gold: #e8be78;
    --line: #303238;
    --sub: #a6a8b1;
    --mint: #7edcb4;
    color: #f4f3ef;
    background: #0d0e11;
    font: 15px/1.5 system-ui, sans-serif;
    font-variant-numeric: tabular-nums;
    padding: clamp(20px, 4vw, 60px) max(16px, (100vw - 1200px) / 2);
    min-height: 100vh;
    box-sizing: border-box;
    overflow-wrap: anywhere;
  }
  header, .spread, nav, .intro, .player { display:flex; align-items:center; gap: 12px; flex-wrap:wrap; }
  header, .spread, .intro { justify-content: space-between; }
  header { margin-bottom: 26px; }
  h1 { font-size: clamp(30px, 4vw, 42px); line-height:1.15; margin-top: 7px; letter-spacing: -.04em; }
  h2 { font-size: 23px; letter-spacing: -.025em; }
  h3, h2, p { margin: 0; }
  h3 { font-size: 16px; }
  small, p, .intro, .stats, a { color: var(--sub); }
  small { font-size: 13px; }
  p { margin-top: 8px; }
  a { font-size:14px; text-decoration:none; padding: 8px 2px; }
  a:hover { color: white; }
  .kicker { color:var(--gold); font-weight:650; letter-spacing:.16em; font-size:11px; }
  button, .action {
    border-radius: 8px;
    border: 1px solid #41434c;
    background: #24262b;
    color: inherit;
    padding: 9px 16px;
    font: 600 14px/1.4 system-ui;
    cursor:pointer;
  }
  .action { position:relative; background:var(--gold); border-color: transparent; color:#201912; }
  button:hover, .action:hover { filter: brightness(1.12); }
  .action:focus-within, button:focus-visible, a:focus-visible { outline:2px solid #faf5e8; outline-offset:3px; }
  .action input { position:absolute; inset:0; width:100%; height:100%; opacity:0; cursor:pointer; }
  .intro { font-size:14px; padding:14px 0; border-top:1px solid var(--line); }
  .intro span:first-child { color:#f4f3ef; font-weight:600; }
  .layout { display:grid; grid-template-columns: 304px minmax(0,1fr); gap:16px; align-items:start; }
  aside, article, section { background:#17181d; border:1px solid var(--line); border-radius:14px; min-width:0; padding:clamp(14px, 2.5vw, 28px); }
  section { margin-top:16px; }
  aside { padding:15px; }
  aside > .spread { padding: 4px 2px 14px; }
  .history { display:grid; gap:6px; max-height:480px; overflow-y:auto; }
  .history button { background:transparent; font-weight:400; padding:10px 12px; border-color:transparent; }
  .history button:hover { background:#22242b; }
  .history button[aria-pressed="true"] { background:#2e2922; border-color:#957443; }
  .history button .spread + .spread { margin-top:6px; }
  .history button:focus-visible { outline-offset:-3px; }
  b, article h2 { color:var(--mint); }
  [role="alert"], .warning { padding:15px; margin:18px 0; border-radius:8px; color:#ffb5a4; background:#392322; }
  .fail { color:#ff9a85; }
  .stats { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:12px; margin:24px 0 12px; font-size:14px; }
  .stats strong { display:block; font-weight:550; letter-spacing:-.04em; color:#fff; font-size:clamp(21px,2vw,29px); }
  .chart { border-top:1px solid var(--line); margin-top:22px; padding-top:18px; }
  .chart svg { display:block; overflow:visible; width:100%; margin:18px 0 8px; }
  .chart small { display:block; margin-top:6px; }
  .player { margin: 8px 0 18px; flex-wrap:nowrap; }
  .player button { width:78px; }
  .player input { flex:1; min-width:32px; accent-color:var(--gold); }
  .player span { font-size:13px; }
  video { display:block; width:100%; max-height:70vh; margin:14px 0; background:black; }
  @media (max-width:860px) {
    .layout { grid-template-columns:1fr; }
    .history { max-height:186px; }
    .stats { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .intro { gap:4px; }
    nav { gap:9px; }
  }
</style>
