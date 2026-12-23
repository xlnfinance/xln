<script module lang="ts">
  export const duration = (ms: number): string => {
    if (ms < 10_000) return `${(ms / 1_000).toFixed(1)} s`;
    const seconds = Math.round(ms / 1_000);
    return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  };
  const clock = (ms: number): string => {
    const seconds = Math.floor(ms / 1_000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  };
  const MOVES: Readonly<Record<string, number>> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
</script>

<script lang="ts">
  import { tick } from 'svelte';
  import type { FlowRun } from '@xln/core/qa/flow/evidence';

  let { run }: { run: FlowRun } = $props();

  const rows = $derived(run.tests.flatMap(test => test.steps.map((step, index) => ({ test, step, index }))));
  /** Until the reader picks a step, the one that failed or runs now is open. */
  const interesting = $derived(Math.max(0, rows.findIndex(row => row.step.status !== 'passed')));
  let picked = $state<number | null>(null);
  const open = $derived(picked ?? interesting);
  const current = $derived(rows[open]);

  let list = $state<HTMLElement>();
  let player = $state<HTMLVideoElement>();
  let clip = $state(0);
  let source = $state('');
  let videoError = $state('');
  const videos = $derived((current ?? rows[0])?.test.videos ?? []);
  const video = $derived(videos[clip] ?? videos[0]);
  const videoFile = $derived(video?.file ?? '');
  const videoAt = $derived(current && video ? Math.max(0, current.step.startMs - video.startMs) / 1_000 : 0);
  // Derived, because a running flow delivers a new `run` every second and its video must not be read again.
  const id = $derived(run.id);
  const url = (file: string): string => `/qa-evidence/runs/${id}/${file}`;

  // A whole file in memory lets the player jump to any step without a range-capable server.
  $effect(() => {
    if (!videoFile) return;
    const controller = new AbortController();
    let blob = '';
    videoError = '';
    fetch(url(videoFile), { signal: controller.signal, credentials: 'omit' })
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        blob = URL.createObjectURL(await response.blob());
        if (controller.signal.aborted) URL.revokeObjectURL(blob);
        else source = blob;
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) videoError = `The video cannot be read: ${String(error)}`;
      });
    return () => {
      controller.abort();
      source = '';
      if (blob) URL.revokeObjectURL(blob);
    };
  });
  $effect(() => { if (player && source) player.currentTime = videoAt; });

  async function onkeydown(event: KeyboardEvent) {
    const move = MOVES[event.key];
    if (!move || event.altKey || event.ctrlKey || event.metaKey || rows.length === 0) return;
    if (event.target instanceof Element && event.target.closest('video, input, select, textarea')) return;
    event.preventDefault();
    picked = Math.min(rows.length - 1, Math.max(0, open + move));
    await tick();
    const button = list?.querySelectorAll<HTMLElement>('.step')[picked];
    button?.focus({ preventScroll: true });
    button?.parentElement?.scrollIntoView({ block: 'nearest' });
  }
</script>

<svelte:window {onkeydown} />

<div class="timeline" class:with-video={videos.length > 0}>
  {#if videos.length > 0}
    <div class="film" data-testid="qa-video">
      {#if source}
        <video bind:this={player} src={source} controls muted playsinline><track kind="captions" /></video>
      {:else}<p>{videoError || 'Reading the video…'}</p>{/if}
      {#if videos.length > 1}
        <div class="clips">
          {#each videos as item, index (item.file)}
            <button aria-pressed={item === video} onclick={() => { clip = index; }}>Window {index + 1}</button>
          {/each}
        </div>
      {/if}
    </div>
  {/if}

  <ol bind:this={list} data-testid="qa-steps">
    {#each rows as { test, step, index: inTest }, index (`${test.startedAt}-${inTest}`)}
      {#if inTest === 0 && (run.tests.length > 1 || test.hidden)}
        <li class="title">
          <h3>{test.title}</h3>
          {#if test.hidden}<p>There are no pictures, video or console text, because this test switches recording off: it may show credentials.</p>{/if}
        </li>
      {/if}
      <li>
        <button class="step" data-status={step.status} aria-expanded={index === open}
          onclick={() => { picked = index === open ? -1 : index; }}>
          <i class={step.status} role="img" aria-label={step.status}></i>
          <span>{step.title}</span>
          <small>{clock(step.startMs)}</small>
          <small>{duration(step.durationMs)}</small>
        </button>
        {#if index === open}
          <div class="facts" data-testid="qa-step">
            {#if step.error}<pre class="error" role="alert">{step.error}</pre>{/if}
            {#if step.pictures.length > 0}
              <div class="pictures">
                {#each step.pictures as file (file)}
                  <a href={url(file)} target="_blank" rel="noopener"><img src={url(file)} alt={`The screen at the end of: ${step.title}`} /></a>
                {/each}
              </div>
            {/if}
            {#if step.consoleErrors.length > 0}
              <h4>Browser console</h4>
              <pre>{step.consoleErrors.join('\n')}</pre>
            {/if}
            {#if step.machines.length > 0}
              <h4>What the machines did</h4>
              <ul>
                {#each step.machines as line, position (position)}
                  <li>
                    {#if line.details.length > 0}
                      <details><summary><b>{line.machine}</b> {line.text}</summary><pre>{line.details.join('\n')}</pre></details>
                    {:else}<b>{line.machine}</b> {line.text}{/if}
                  </li>
                {/each}
              </ul>
            {/if}
            {#each step.gaps as gap, position (position)}<p>{gap}</p>{/each}
          </div>
        {/if}
      </li>
    {/each}
  </ol>
</div>

{#if run.log}
  <details class="log" open={run.status === 'failed' && !rows.some(row => row.step.status === 'failed')}>
    <summary>Log of the test network</summary>
    <pre>{run.log}</pre>
  </details>
{/if}

<style>
  .timeline.with-video { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 32px; align-items: start; }
  .film { grid-column: 2; position: sticky; top: 76px; }
  .timeline.with-video ol { grid-column: 1; grid-row: 1; }
  video { display: block; width: 100%; max-height: calc(100vh - 160px); border-radius: 10px; background: #000; }
  .clips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 8px; }
  .clips button { border: 0; border-radius: 7px; padding: 6px 12px; background: none; color: var(--sub); font: inherit; font-size: 13px; cursor: pointer; }
  .clips button[aria-pressed='true'] { background: var(--fill); color: inherit; }
  ol, ul { list-style: none; margin: 0; padding: 0; }
  ol > li { scroll-margin-top: 72px; border-bottom: 1px solid var(--line); }
  ol > .title { border: 0; }
  h3 { font-size: 13px; font-weight: 500; color: var(--sub); margin: 28px 0 6px; }
  h4 { font-size: 13px; font-weight: 600; margin: 18px 0 6px; }
  .step { display: flex; align-items: baseline; gap: 12px; width: 100%; padding: 12px 4px; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .step span { flex: 1; min-width: 0; }
  .step small { min-width: 44px; text-align: right; white-space: nowrap; }
  .step[aria-expanded='true'] span { font-weight: 600; }
  .step:hover { background: var(--fill); }
  :is(.step, .clips button, summary, a):focus-visible { outline: 2px solid var(--text); outline-offset: -2px; border-radius: 6px; }
  small, p { color: var(--sub); font-size: 13px; }
  i { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--ok); }
  i.failed { background: var(--bad); }
  i.running { background: var(--busy); }
  .facts { padding: 0 4px 20px 24px; }
  .pictures { display: flex; flex-wrap: wrap; gap: 12px; }
  .pictures a { flex: 1 1 240px; max-width: 760px; }
  img { display: block; width: 100%; border-radius: 10px; border: 1px solid var(--line); box-sizing: border-box; }
  li li { padding: 4px 0; font-size: 14px; }
  b { display: inline-block; min-width: 64px; font-weight: 500; color: var(--sub); }
  summary { cursor: pointer; }
  pre { margin: 6px 0; padding: 12px; max-height: 320px; overflow: auto; border-radius: 8px; background: var(--fill); font: 12px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
  .error { margin-bottom: 16px; color: var(--bad); }
  .log { margin-top: 28px; font-size: 14px; }
  @media (max-width: 1199px) {
    .timeline.with-video { display: block; }
    .film { position: static; margin-bottom: 20px; }
  }
</style>
