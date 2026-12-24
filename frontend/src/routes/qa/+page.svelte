<script lang="ts">
  import { onMount } from 'svelte';
  import { FLOW_GROUPS, FLOWS, type Flow } from '@xln/core/qa/flow/catalog';
  import { decodeFlowIndex, decodeFlowRun, newestRun, type FlowRun, type FlowSummary } from '@xln/core/qa/flow/evidence';
  import FlowTimeline, { duration } from '#lib/components/QA/FlowTimeline.svelte';

  /** Only `bun run qa` on loopback can start tests. A published build shows what was recorded. */
  const local = import.meta.env.DEV && import.meta.env['VITE_QA_CONTROL'] === '1';
  const STATUS_NAMES = {
    failed: 'Failed', running: 'Running', waiting: 'Waiting', never: 'Never run', passed: 'Passed',
  } as const;
  type Status = keyof typeof STATUS_NAMES;

  let runs = $state.raw<readonly FlowSummary[]>([]);
  let run = $state.raw<FlowRun | null>(null);
  let loaded = $state(false);
  let problem = $state('');
  let now = $state(Date.now());
  let hash = $state('');
  let first = $state(FLOWS[0]?.id ?? '');

  const statusOf = (flow: Flow): Status => newestRun(runs, flow.id)?.status ?? 'never';
  const age = (startedAt: number): string => {
    const minutes = Math.floor((now - startedAt) / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    return minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1_440)} days ago`;
  };
  const groups = $derived(FLOW_GROUPS.map(group => ({
    ...group, flows: [...group.flows].sort((left, right) => Number(statusOf(right) === 'failed') - Number(statusOf(left) === 'failed')),
  })));
  const totals = $derived((['failed', 'passed', 'never'] as const)
    .map(status => ({ status, count: FLOWS.filter(flow => statusOf(flow) === status).length })).filter(item => item.count > 0));
  const active = $derived(runs.find(item => item.status === 'running'));
  const waiting = $derived(runs.filter(item => item.status === 'waiting').length);

  const named = $derived(FLOWS.some(flow => flow.id === hash.slice(1)));
  const chosen = $derived.by(() => {
    const flow = FLOWS.find(item => item.id === hash.slice(1)) ?? FLOWS.find(item => item.id === first);
    return flow ? { flow, status: statusOf(flow), summary: newestRun(runs, flow.id) } : null;
  });

  async function read<T>(path: string, decode: (value: unknown) => T): Promise<T | null> {
    const response = await fetch(`/qa-evidence/${path}`, { cache: 'no-store', credentials: 'omit' });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`QA_EVIDENCE_HTTP_${response.status}`);
    return decode(await response.json());
  }

  async function refresh() {
    try {
      // The server keeps its own hourly walk apart from the uploaded runs.
      const walk = await read('walk.json', decodeFlowRun);
      const next = [...await read('index.json', decodeFlowIndex) ?? [], ...(walk ? [walk] : [])];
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
      <button onclick={() => order('run', { flows: FLOWS.map(flow => flow.id), watch: false })}>Run all</button>
    {/if}
  </header>

  {#if active || waiting > 0}
    <div class="progress" role="status">
      <p>
        {#if active}<b>{FLOWS.find(flow => flow.id === active.flow)?.name}</b> · {active.step} · {duration(active.durationMs)}{/if}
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
            {#if local}<button aria-label={`Run group: ${group.name}`} onclick={() => order('run', { flows: group.flows.map(flow => flow.id), watch: false })}>Run</button>{/if}
          </div>
          {#each group.flows as flow (flow.id)}
            {@const status = statusOf(flow)}
            {@const last = newestRun(runs, flow.id)}
            <a class="flow" href={`#${flow.id}`} data-flow={flow.id} data-status={status} aria-current={chosen?.flow === flow}>
              {flow.name}
              <span class="mark">
                <span class={status}>{STATUS_NAMES[status]}</span>
                {#if last && status !== 'waiting'}<small>{duration(last.durationMs)}, {age(last.startedAt)}</small>{/if}
              </span>
            </a>
          {/each}
        </section>
      {/each}
    </nav>

    {#if chosen}
      {@const { flow, status, summary } = chosen}
      <article data-testid="qa-flow">
        <a class="back" href="#flows">All flows</a>
        <h2>{flow.name}</h2>
        {#if local}
          <div class="bar">
            <button class="primary" onclick={() => order('run', { flows: [flow.id], watch: false })}>Run</button>
            <button onclick={() => order('run', { flows: [flow.id], watch: true })}>Run and watch</button>
          </div>
        {/if}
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
        {#if run && run.id === summary?.id}{#key run.id}<FlowTimeline {run} />{/key}
        {:else if status === 'never'}<p>{loaded ? 'There is no recording of this flow yet.' : 'Reading…'}</p>{/if}
        <details>
          <summary>Tests behind this flow</summary>
          <pre>{flow.tests.join('\n')}
bun run qa:flow {flow.id}</pre>
        </details>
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
  button:hover { background: #26272d; }
  .primary, .primary:hover { background: var(--text); color: #111; }
  :is(a, button, summary):focus-visible { outline: 2px solid var(--text); outline-offset: 2px; border-radius: 6px; }
  .passed { color: var(--ok); }
  .failed, .problem { color: var(--bad); }
  .running, .waiting { color: var(--busy); }
  .never { color: var(--sub); }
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
  .flow { display: grid; grid-template-columns: minmax(0, 1fr) 124px; gap: 8px; padding: 10px 8px; border-top: 1px solid var(--line); }
  .flow[aria-current='true'] { background: var(--fill); font-weight: 600; }
  .mark { display: flex; flex-direction: column; font-size: 13px; font-weight: 400; }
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
  .back { display: none; }
  @media (max-width: 899px) {
    .qa { padding: 20px 16px 60px; }
    .columns { display: block; }
    nav { position: static; max-height: none; }
    article { display: none; }
    .chosen article { display: block; }
    .chosen nav, .chosen header { display: none; }
    .back { display: inline-block; padding: 8px 0 16px; color: var(--sub); }
  }
</style>
