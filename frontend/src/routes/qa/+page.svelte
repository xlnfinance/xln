<script lang="ts">
  import { onMount } from 'svelte';
  import { FLOW_GROUPS, FLOWS, WALLETS, type Flow, type Wallet } from '@xln/core/qa/flow/catalog';
  import { decodeFlowIndex, decodeFlowRun, newestRun, type FlowRun, type FlowSummary } from '@xln/core/qa/flow/evidence';
  import FlowTimeline, { duration } from '#lib/components/QA/FlowTimeline.svelte';

  /** Only `bun run qa` on loopback can start tests. A published build shows what was recorded. */
  const local = import.meta.env.DEV && import.meta.env['VITE_QA_CONTROL'] === '1';
  const WALLET_NAMES: Readonly<Record<Wallet, string>> = { react: 'React', svelte: 'Svelte' };
  const STATUS_NAMES = {
    failed: 'Failed', running: 'Running', waiting: 'Waiting', never: 'Never run', passed: 'Passed', uncovered: 'No test yet',
  } as const;
  type Status = keyof typeof STATUS_NAMES;

  let runs = $state.raw<readonly FlowSummary[]>([]);
  let run = $state.raw<FlowRun | null>(null);
  let loaded = $state(false);
  let problem = $state('');
  let now = $state(Date.now());
  let hash = $state('');
  let first = $state(FLOWS[0]?.id ?? '');

  const statusOf = (flow: Flow, wallet: Wallet): Status =>
    flow[wallet].length === 0 ? 'uncovered' : newestRun(runs, flow.id, wallet)?.status ?? 'never';
  const failed = (flow: Flow): boolean => WALLETS.some(wallet => statusOf(flow, wallet) === 'failed');
  const age = (startedAt: number): string => {
    const minutes = Math.floor((now - startedAt) / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    return minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1_440)} days ago`;
  };
  const covered = (flows: readonly Flow[]) => flows.flatMap(flow =>
    WALLETS.filter(wallet => flow[wallet].length > 0).map(wallet => ({ flow: flow.id, wallet })));

  const groups = $derived(FLOW_GROUPS.map(group => ({
    ...group, flows: [...group.flows].sort((left, right) => Number(failed(right)) - Number(failed(left))),
  })));
  const totals = $derived.by(() => {
    const all = FLOWS.flatMap(flow => WALLETS.map(wallet => statusOf(flow, wallet)));
    return (['failed', 'passed', 'never', 'uncovered'] as const)
      .map(status => ({ status, count: all.filter(item => item === status).length })).filter(item => item.count > 0);
  });
  const active = $derived(runs.find(item => item.status === 'running'));
  const waiting = $derived(runs.filter(item => item.status === 'waiting').length);

  const named = $derived(FLOWS.some(flow => flow.id === hash.slice(1).split('/')[0]));
  const chosen = $derived.by(() => {
    const [id, name] = hash.slice(1).split('/');
    const flow = FLOWS.find(item => item.id === id) ?? FLOWS.find(item => item.id === first);
    if (!flow) return null;
    const wallet = WALLETS.find(item => item === name)
      ?? WALLETS.find(item => statusOf(flow, item) === 'failed') ?? WALLETS.find(item => flow[item].length > 0) ?? 'react';
    return { flow, wallet, status: statusOf(flow, wallet), summary: newestRun(runs, flow.id, wallet) };
  });

  async function read<T>(path: string, decode: (value: unknown) => T): Promise<T | null> {
    const response = await fetch(`/qa-evidence/${path}`, { cache: 'no-store', credentials: 'omit' });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`QA_EVIDENCE_HTTP_${response.status}`);
    return decode(await response.json());
  }

  async function refresh() {
    try {
      const next = await read('index.json', decodeFlowIndex) ?? [];
      if (JSON.stringify(next) !== JSON.stringify(runs)) runs = next;
      now = Date.now();
      if (!loaded) first = next.find(item => item.status === 'failed')?.flow ?? next[0]?.flow ?? first;
      loaded = true;
      if (problem.startsWith('Evidence')) problem = '';
    } catch (error) {
      problem = `Evidence cannot be read: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  async function order(action: 'run' | 'stop', body: unknown = {}) {
    problem = '';
    const response = await fetch(`/__qa/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) problem = `The QA server refused: ${await response.text()}`;
    await refresh();
  }

  // Changes every second while the chosen run is going on, and never after that.
  const recording = $derived(chosen?.summary ? `${chosen.summary.id}/run.json?${chosen.summary.status}-${chosen.summary.durationMs}` : '');
  $effect(() => {
    if (!recording) { run = null; return; }
    let stale = false;
    read(`runs/${recording.split('?')[0]}`, decodeFlowRun)
      .then(next => { if (!stale) run = next; })
      .catch((error: unknown) => { if (!stale) problem = `Evidence cannot be read: ${String(error)}`; });
    return () => { stale = true; };
  });

  function readHash() {
    hash = location.hash;
    // The title of the chosen flow is at the top. On a desktop the list keeps its own scroll.
    scrollTo(0, 0);
  }

  onMount(() => {
    readHash();
    let stopped = false;
    void (async () => {
      do {
        await refresh();
        if (local) await new Promise(done => setTimeout(done, 1_000));
      } while (local && !stopped);
    })();
    return () => { stopped = true; };
  });
</script>

<svelte:head><title>Tests · xln</title></svelte:head>
<svelte:window onhashchange={readHash} />

<div class="qa" class:chosen={named} data-testid="qa-panel">
  <header>
    <h1>Tests</h1>
    <p data-testid="qa-totals">
      {#each totals as { status, count } (status)}<span class={status}>{count} {STATUS_NAMES[status].toLowerCase()}</span>{/each}
    </p>
    <a href="/qa/load">Load tests</a>
    {#if local}
      <button onclick={() => order('run', { orders: covered(FLOWS), watch: false })}>Run all</button>
    {/if}
  </header>

  {#if active || waiting > 0}
    <div class="progress" role="status">
      <p>
        {#if active}<b>{FLOWS.find(flow => flow.id === active.flow)?.name}</b> · {WALLET_NAMES[active.wallet]} · {active.step} · {duration(active.durationMs)}{/if}
        {#if waiting > 0}<small>{waiting} waiting</small>{/if}
      </p>
      {#if local}<button onclick={() => order('stop')}>Stop</button>{/if}
    </div>
  {/if}
  {#if problem}<p class="problem" role="alert">{problem}</p>{/if}

  <div class="columns">
    <nav id="flows" aria-label="User flows">
      {#each groups as group (group.id)}
        <section data-group={group.id}>
          <div class="heading">
            <h2>{group.name}</h2>
            {#if local}<button aria-label={`Run group: ${group.name}`} onclick={() => order('run', { orders: covered(group.flows), watch: false })}>Run</button>{/if}
          </div>
          {#each group.flows as flow (flow.id)}
            <div class="flow" data-flow={flow.id} class:selected={chosen?.flow === flow}>
              <a href={`#${flow.id}`} aria-current={chosen?.flow === flow}>{flow.name}</a>
              {#each WALLETS as wallet (wallet)}
                {@const status = statusOf(flow, wallet)}
                {@const last = newestRun(runs, flow.id, wallet)}
                <a class="mark" href={`#${flow.id}/${wallet}`} data-wallet={wallet} data-status={status}>
                  <small>{WALLET_NAMES[wallet]}</small>
                  <span class={status}>{STATUS_NAMES[status]}</span>
                  {#if last && status !== 'waiting'}<small>{duration(last.durationMs)}, {age(last.startedAt)}</small>{/if}
                </a>
              {/each}
            </div>
          {/each}
        </section>
      {/each}
    </nav>

    {#if chosen}
      {@const { flow, wallet, status, summary } = chosen}
      <article data-testid="qa-flow">
        <a class="back" href="#flows">All flows</a>
        <h2>{flow.name}</h2>
        <div class="bar">
          <div class="wallets">
            {#each WALLETS as item (item)}<a href={`#${flow.id}/${item}`} aria-current={item === wallet}>{WALLET_NAMES[item]}</a>{/each}
          </div>
          {#if local && flow[wallet].length > 0}
            <button class="primary" onclick={() => order('run', { orders: [{ flow: flow.id, wallet }], watch: false })}>Run</button>
            <button onclick={() => order('run', { orders: [{ flow: flow.id, wallet }], watch: true })}>Run and watch</button>
          {/if}
        </div>
        <p data-testid="qa-status">
          <span class={status}>{STATUS_NAMES[status]}</span>
          {#if summary && status !== 'waiting'}
            · {duration(summary.durationMs)} · <time title={new Date(summary.startedAt).toLocaleString('en-GB')}>{age(summary.startedAt)}</time>
            · commit {summary.commit.slice(0, 9)}{summary.dirty ? ' with local changes' : ''}
          {/if}
        </p>
        {#if summary?.step && status === 'failed'}<p class="failed">{summary.step}</p>{/if}
        <h3>What happens</h3>
        <ol data-testid="qa-story">{#each flow.story as sentence (sentence)}<li>{sentence}</li>{/each}</ol>
        {#if flow[wallet].length === 0}
          <p>No browser test covers this flow in the {WALLET_NAMES[wallet]} wallet yet.</p>
        {:else}
          {#if run && run.id === summary?.id}{#key run.id}<FlowTimeline {run} />{/key}
          {:else if status === 'never'}<p>{loaded ? 'There is no recording of this flow yet.' : 'Reading…'}</p>{/if}
          <details>
            <summary>Tests behind this flow</summary>
            <pre>{flow[wallet].join('\n')}
bun run qa:flow {flow.id} --wallet={wallet}</pre>
          </details>
        {/if}
      </article>
    {/if}
  </div>
</div>

<style>
  .qa {
    --text: #f4f3ef; --sub: #a1a1a8; --line: #26272c; --fill: #1a1b20;
    --ok: #32d074; --bad: #ff6b60; --busy: #ffb340;
    box-sizing: border-box; min-height: calc(100dvh - 56px); padding: 32px max(24px, (100vw - 1600px) / 2) 80px;
    background: #0d0e11; color: var(--text); font: 15px/1.45 -apple-system, system-ui, sans-serif;
    font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
  }
  h1, h2, p { margin: 0; }
  h1 { font-size: 28px; letter-spacing: -.02em; }
  a { color: inherit; text-decoration: none; }
  p, small { color: var(--sub); }
  small { font-size: 12px; }
  header, .bar, .progress, .heading { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  header { margin-bottom: 24px; }
  header p { flex: 1; display: flex; flex-wrap: wrap; gap: 4px 16px; }
  header > a { color: var(--sub); padding: 8px; }
  button { border: 0; border-radius: 8px; padding: 8px 16px; background: var(--fill); color: var(--text); font: inherit; font-weight: 500; cursor: pointer; }
  button:hover, .wallets a:hover { background: #26272d; }
  .primary, .primary:hover { background: var(--text); color: #111; }
  :is(a, button, summary):focus-visible { outline: 2px solid var(--text); outline-offset: 2px; border-radius: 6px; }
  .passed { color: var(--ok); }
  .failed, .problem { color: var(--bad); }
  .running, .waiting { color: var(--busy); }
  .never, .uncovered { color: var(--sub); }
  .progress { justify-content: space-between; padding: 12px 0; border-block: 1px solid var(--line); margin-bottom: 24px; }
  .progress p { flex: 1; }
  .progress b { color: var(--text); font-weight: 600; }
  .problem { margin-bottom: 24px; }
  .columns { display: grid; grid-template-columns: 440px minmax(0, 1fr); gap: 48px; align-items: start; }
  nav { position: sticky; top: 72px; max-height: calc(100dvh - 88px); overflow-y: auto; scrollbar-width: thin; }
  section { margin-bottom: 28px; }
  .heading { justify-content: space-between; min-height: 32px; }
  .heading h2 { font-size: 13px; font-weight: 600; color: var(--sub); }
  .heading button { background: none; color: var(--sub); font-size: 13px; padding: 4px 10px; }
  .flow { display: grid; grid-template-columns: minmax(0, 1fr) 92px 92px; gap: 8px; border-top: 1px solid var(--line); }
  .flow > a { padding: 10px 0 10px 8px; }
  .flow.selected { background: var(--fill); }
  .flow.selected > a:first-child { font-weight: 600; }
  .mark { display: flex; flex-direction: column; font-size: 13px; }
  .mark small { font-size: 11px; }
  article { min-width: 0; }
  article h2 { font-size: 24px; letter-spacing: -.015em; margin-bottom: 14px; }
  article > p { margin: 12px 0; }
  h3 { margin: 20px 0 6px; font-size: 15px; font-weight: 600; }
  ol { max-width: 70ch; margin: 0 0 24px; padding-left: 22px; }
  li { padding: 3px 0; }
  article > details { margin-top: 28px; font-size: 14px; color: var(--sub); }
  summary { cursor: pointer; }
  pre { font: 12px/1.6 ui-monospace, monospace; white-space: pre-wrap; }
  .wallets { display: flex; padding: 2px; border-radius: 9px; background: var(--fill); margin-right: auto; }
  .wallets a { padding: 6px 14px; border-radius: 7px; color: var(--sub); }
  .wallets a[aria-current='true'] { background: #34353c; color: var(--text); }
  .back { display: none; }
  @media (max-width: 899px) {
    .qa { padding: 20px 16px 60px; }
    .columns { display: block; }
    nav { position: static; max-height: none; }
    article { display: none; }
    .chosen article { display: block; }
    .chosen nav, .chosen header { display: none; }
    .back { display: inline-block; padding: 8px 0 16px; color: var(--sub); }
    .flow { grid-template-columns: minmax(0, 1fr) 80px 80px; }
  }
</style>
