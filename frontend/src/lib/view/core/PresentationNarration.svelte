<script lang="ts">
  /**
   * Apple Liquid Glass explainer card + YouTube-grade state-machine timeline dock.
   *
   * Renders every economic step as an explicit R → E → A / J state-machine transition:
   * left glass card explains the active beat and live RCPAN balance bounds; bottom glass dock
   * provides a chapter-segmented YouTube scrubber with colored beat ticks and transport.
   */
  import type { NetworkCaption } from '#lib/network3d/timeline/networkCaption.ts';
  import type { NetworkMachinePresentation } from '#lib/stores/network/networkMachineDemoStore.ts';
  import type { LegendKey, RcpanAccountView, TokenLookup } from '#lib/network3d/timeline/presentationStage.ts';
  import {
    adjacentBeatStep,
    type StateMachineStepBadge,
    type TimelineBeatMarker,
  } from '#lib/network3d/timeline/stateMachineExplainer.ts';
  import { DEMO_STORY, demoChapterHref } from '#lib/network3d/timeline/demoStory.ts';
  import { BAR_COLORS, DELTA_MARKER_COLOR, DISPUTE_SLEEVE_COLOR, ONCHAIN_DEBT_COLOR } from '#lib/network3d/AccountBarRenderer.ts';
  import type { StepStateDiffChip } from '../panels/graph3d/presentation/stepStateDiff';
  import RcpanAccountPanel from './RcpanAccountPanel.svelte';

  export let caption: NetworkCaption | null;
  export let demoTitle: string;
  export let chapter: NetworkMachinePresentation['chapter'] | null = null;
  export let stepIndex: number;
  export let stepCount: number;
  export let playing = false;
  export let speed = 1;
  export let legendKeys: ReadonlySet<LegendKey> = new Set();
  export let rcpanAccounts: readonly RcpanAccountView[] = [];
  export let beatMarkers: readonly TimelineBeatMarker[] = [];
  export let stateMachineBadge: StateMachineStepBadge | null = null;
  export let stepDiffs: readonly StepStateDiffChip[] = [];
  export let collapsed = false;
  export let rawFrames = false;
  export let tokenOf: TokenLookup | null = null;
  export let seek: (index: number) => void = () => {};
  export let onPrev: () => void = () => {};
  export let onNext: () => void = () => {};
  export let onTogglePlay: () => void = () => {};
  export let onCycleSpeed: () => void = () => {};
  export let onToggleCollapse: () => void = () => {};
  export let onToggleRawFrames: () => void = () => {};

  let hoveredBeat: TimelineBeatMarker | null = null;

  $: what = caption ? (caption.what || caption.subtitle) : '';
  $: lead = caption?.source === 'cue' && caption.subtitle && caption.subtitle !== what ? caption.subtitle : '';
  $: why = caption ? (caption.why || caption.mechanic) : '';
  $: atEnd = stepCount > 0 && stepIndex === stepCount - 1;
  $: metrics = (caption?.keyMetrics ?? []).slice(0, 3).map(splitMetric);
  $: prevBeat = adjacentBeatStep(beatMarkers, stepIndex, -1);
  $: nextBeat = adjacentBeatStep(beatMarkers, stepIndex, 1);
  $: activeBeatOrdinal = beatMarkers.filter((b) => b.stepIndex <= stepIndex).length;

  function splitMetric(metric: string): { label: string; value: string } {
    const separator = metric.indexOf(': ');
    return separator > 0 ? { label: metric.slice(0, separator), value: metric.slice(separator + 2) } : { label: '', value: metric };
  }

  const hex = (color: number): string => `#${color.toString(16).padStart(6, '0')}`;
  const LEGEND: ReadonlyArray<{ key: LegendKey; label: string; color: string; kind: string }> = [
    { key: 'collateral', label: 'Collateral (on-chain)', color: hex(BAR_COLORS.secured), kind: 'solid' },
    { key: 'creditInUse', label: 'Unsecured credit', color: hex(BAR_COLORS.unsecured), kind: 'solid' },
    { key: 'onchainDebt', label: 'Queued L1 debt', color: hex(ONCHAIN_DEBT_COLOR), kind: 'debt' },
    { key: 'creditRoom', label: 'Credit room', color: hex(BAR_COLORS.availableCredit), kind: 'room' },
    { key: 'netPosition', label: 'Net Δ', color: hex(DELTA_MARKER_COLOR), kind: 'delta' },
    { key: 'dispute', label: 'Open dispute', color: hex(DISPUTE_SLEEVE_COLOR), kind: 'sleeve' },
  ];
  $: legend = LEGEND.filter((entry) => legendKeys.has(entry.key));
  const TONE_MARK: Record<string, string> = { done: '✓', bounded: '≤', outside: '§' };
</script>

{#if collapsed}
  <div class="collapsed-pill" data-testid="presentation-collapsed-pill">
    <a class="brand" href="/demo" data-sveltekit-reload title="All demos">xln</a>
    <button type="button" class="mode-link expand" on:click={onToggleCollapse} title="Expand narration explainer card">
      Explain ›
    </button>
    <span class="collapsed-step">{stepIndex >= 0 ? `Step ${stepIndex + 1}/${stepCount}` : `${stepCount} steps`}</span>
    {#if caption}<span class="collapsed-title">{caption.title}</span>{/if}
  </div>
{/if}

<aside
  class="narration"
  class:collapsed
  data-testid="presentation-narration"
  data-caption-source={caption?.source ?? 'none'}
  style={caption?.accent ? `--accent:${caption.accent}` : ''}
>
  <header class="top-row">
    <a class="brand" href="/demo" data-sveltekit-reload title="All demos">xln</a>
    <span class="demo">{demoTitle}</span>
    <button type="button" class="mode-link" on:click={onToggleCollapse} title="Collapse narration card for full-screen 3D stage">Hide ‹</button>
  </header>

  {#if chapter}
    <div class="chapter-strip">
      <nav class="chapters-nav" aria-label="Story chapters">
        {#each DEMO_STORY as item, idx}
          <a
            class="chapter-pill"
            class:active={idx === chapter.index}
            href={demoChapterHref(item.trail)}
            data-sveltekit-reload
            title={`${idx + 1}. ${item.title}`}
          >{idx + 1}</a>
        {/each}
      </nav>
      <span class="part" data-testid="presentation-part">Part {chapter.index + 1} of {chapter.count}</span>
    </div>
  {/if}

  <div class="step-line">
    <span class="step" data-testid="presentation-step">
      {stepIndex >= 0 ? `Step ${stepIndex + 1} of ${stepCount}` : `${stepCount} steps`}
    </span>
    {#if beatMarkers.length > 0 && activeBeatOrdinal > 0}
      <span class="beat-count">Scene {activeBeatOrdinal}/{beatMarkers.length}</span>
    {/if}
  </div>

  {#if stateMachineBadge}
    <div class="sm-strip" class:onchain={stateMachineBadge.chainMode === 'onchain'} data-testid="presentation-state-machine">
      <span class="sm-pill mono">{stateMachineBadge.runtimeTag}</span>
      <span class="sm-pill chain" class:onchain={stateMachineBadge.chainMode === 'onchain'}>
        {stateMachineBadge.chainLabel}
      </span>
      <span class="sm-transition">
        {stateMachineBadge.transitionLabel}{#if stateMachineBadge.actorsLabel} · <em>{stateMachineBadge.actorsLabel}</em>{/if}
      </span>
    </div>
  {/if}

  {#if stepDiffs.length > 0}
    {#key stepIndex}
      <ul class="diff-strip" data-testid="presentation-step-diffs" aria-label="Per-step state changes">
        {#each stepDiffs as chip (chip.key)}
          <li class={`diff-chip ${chip.tone}`} data-diff-layer={chip.layer}>
            <span class="diff-layer">{chip.layer}</span>
            <span class="diff-target">{chip.target}</span>
            <strong class="diff-val">{chip.deltaText}</strong>
          </li>
        {/each}
      </ul>
    {/key}
  {/if}

  <div class="scroll-body">
    {#if caption}
      {#key `${stepIndex}:${caption.title}`}
        <div class="body">
          <h1>{caption.title}{#if caption.extraCount > 0}<em>+{caption.extraCount} more</em>{/if}</h1>
          {#if lead}<p class="lead">{lead}</p>{/if}
          {#if what}<p class="what">{what}</p>{/if}
          {#if caption.badges && caption.badges.length > 0}
            <ol class="ladder" data-testid="presentation-badges" aria-label="Finality">
              {#each caption.badges as badge}
                <li class={`rung ${badge.tone}`}>
                  <span class="rung-head"><i aria-hidden="true">{TONE_MARK[badge.tone]}</i>{badge.label}</span>
                  <span class="rung-detail">{badge.detail}</span>
                </li>
              {/each}
            </ol>
          {/if}
          {#if metrics.length > 0}
            <ul class="metrics" aria-label="Key metrics" data-testid="presentation-metrics">
              {#each metrics as metric}
                <li><strong>{metric.value}</strong>{#if metric.label}<span>{metric.label}</span>{/if}</li>
              {/each}
            </ul>
          {/if}
          {#if why}
            <section class="glass-note">
              <h2>State-Machine Mechanic</h2>
              <p>{why}</p>
            </section>
          {/if}
          {#if caption.tradfiParallel}
            <section class="glass-note tradfi">
              <h2>In Banking Terms</h2>
              <p>{caption.tradfiParallel}</p>
            </section>
          {/if}
          {#if tokenOf && rcpanAccounts.length > 0}
            <RcpanAccountPanel accounts={rcpanAccounts} {tokenOf} compactTabs={true} />
          {/if}
        </div>
      {/key}
    {:else}
      <div class="body">
        <h1>Ready</h1>
        <p class="what">Press <kbd>→</kbd> to step through the state machine, or <kbd>Space</kbd> to play.</p>
      </div>
    {/if}
  </div>
</aside>

<div class="yt-dock" aria-label="State machine timeline controls">
  <div class="yt-top">
    {#if legend.length > 0}
      <ul class="legend" data-testid="presentation-legend" aria-label="Account bar legend">
        {#each legend as entry}
          <li data-legend={entry.key}><i class={`swatch ${entry.kind}`} style={`--swatch:${entry.color}`}></i>{entry.label}</li>
        {/each}
      </ul>
    {:else}
      <span class="legend-placeholder">XLNomics · Deterministic R → E → A State Machine</span>
    {/if}

    {#if hoveredBeat}
      <div class="beat-preview">
        <span class={`beat-dot ${hoveredBeat.category}`}></span>
        <strong>Step {hoveredBeat.stepIndex + 1}</strong> · {hoveredBeat.title}
      </div>
    {:else if collapsed && stepDiffs.length > 0}
      <ul class="diff-strip inline" aria-label="Active frame state diffs">
        {#each stepDiffs.slice(0, 3) as chip (chip.key)}
          <li class={`diff-chip ${chip.tone}`}>
            <span class="diff-layer">{chip.layer}</span>
            <span class="diff-target">{chip.target}</span>
            <strong class="diff-val">{chip.deltaText}</strong>
          </li>
        {/each}
      </ul>
    {/if}
  </div>

  <div class="scrubber-track-wrap">
    <div class="beat-markers" aria-hidden="true">
      {#each beatMarkers as marker (marker.stepIndex)}
        <button
          type="button"
          class={`beat-tick ${marker.category}`}
          class:passed={marker.stepIndex <= stepIndex}
          style={`left:${marker.pct}%`}
          tabindex="-1"
          title={`Step ${marker.stepIndex + 1}: ${marker.title}`}
          on:mouseenter={() => { hoveredBeat = marker; }}
          on:mouseleave={() => { if (hoveredBeat === marker) hoveredBeat = null; }}
          on:click={() => seek(marker.stepIndex)}
        ></button>
      {/each}
    </div>
    <input
      class="progress"
      type="range"
      min="0"
      max={Math.max(0, stepCount - 1)}
      value={Math.max(0, stepIndex)}
      aria-label="Presentation step"
      data-testid="presentation-scrubber"
      style={`--progress:${stepCount > 1 && stepIndex >= 0 ? (stepIndex / (stepCount - 1)) * 100 : 0}%`}
      on:input={(event) => seek(Number(event.currentTarget.value))}
    />
  </div>

  <div class="yt-controls">
    <div class="transport">
      <button
        type="button"
        class="tbtn icon-pill"
        on:click={() => { if (prevBeat !== null) seek(prevBeat); }}
        disabled={prevBeat === null}
        title="Previous scene beat"
      >⏮ Scene</button>
      <button type="button" class="tbtn" on:click={onPrev} disabled={stepIndex <= 0} aria-label="Previous step">‹ Frame</button>
      <button type="button" class="tbtn primary" on:click={onTogglePlay} disabled={stepCount === 0} aria-label={playing ? 'Pause' : 'Play'}>
        {playing ? '❚❚ Pause' : '▶ Play'}
      </button>
      <button type="button" class="tbtn" on:click={onNext} disabled={stepCount === 0} aria-label="Next step">Frame ›</button>
      <button
        type="button"
        class="tbtn icon-pill"
        on:click={() => { if (nextBeat !== null) seek(nextBeat); }}
        disabled={nextBeat === null}
        title="Next scene beat"
      >Scene ⏭</button>
      <button type="button" class="tbtn speed" on:click={onCycleSpeed} aria-label="Playback speed">{speed}×</button>
      <button
        type="button"
        class="tbtn density-pill"
        class:raw={rawFrames}
        on:click={onToggleRawFrames}
        data-testid="presentation-density-toggle"
        title={rawFrames ? 'Showing every raw R-frame — click for condensed Story scenes' : 'Showing Story scenes — click to inspect every raw R-frame'}
      >{rawFrames ? 'All R-Frames' : 'Story'}</button>
    </div>

    <div class="yt-right">
      {#if atEnd && chapter?.next}
        <a class="up-next-pill" href={chapter.next.href} data-sveltekit-reload data-testid="presentation-next">
          <span>Up next: {chapter.next.title}</span> <span aria-hidden="true">→</span>
        </a>
      {:else if atEnd && chapter}
        <a class="up-next-pill" href="/demo" data-sveltekit-reload data-testid="presentation-next">
          <span>All episodes</span> <span aria-hidden="true">→</span>
        </a>
      {:else}
        <div class="keys"><kbd>←</kbd><kbd>→</kbd> frame <span class="sep">·</span> <kbd>Space</kbd> {playing ? 'pause' : 'play'}</div>
      {/if}
    </div>
  </div>
</div>

<style>
  .narration {
    --accent: #34d399;
    position: fixed;
    top: 14px;
    left: 14px;
    bottom: 14px;
    width: var(--xln-present-narration-width, 400px);
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 18px 20px 16px;
    border-radius: 22px;
    overflow: hidden;
    z-index: 25;
    background: linear-gradient(165deg, rgba(20, 28, 46, 0.72) 0%, rgba(7, 11, 20, 0.8) 100%);
    border: 1px solid rgba(255, 255, 255, 0.15);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.24),
      inset 0 0 0 0.5px rgba(255, 255, 255, 0.08),
      0 24px 64px rgba(0, 0, 0, 0.62);
    backdrop-filter: blur(32px) saturate(180%);
    -webkit-backdrop-filter: blur(32px) saturate(180%);
    color: #ecf2fa;
    font-family: Inter, 'Helvetica Neue', Arial, sans-serif;
  }

  .narration.collapsed {
    display: none;
  }

  .collapsed-pill {
    position: fixed;
    top: 14px;
    left: 16px;
    z-index: 26;
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: min(520px, calc(100vw - 420px));
    padding: 6px 12px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: linear-gradient(160deg, rgba(20, 28, 46, 0.74) 0%, rgba(7, 11, 20, 0.84) 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 14px 36px rgba(0, 0, 0, 0.5);
    backdrop-filter: blur(28px) saturate(180%);
    -webkit-backdrop-filter: blur(28px) saturate(180%);
    color: #ecf2fa;
    font-family: Inter, 'Helvetica Neue', Arial, sans-serif;
  }

  .collapsed-step {
    color: #34d399;
    font: 700 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    white-space: nowrap;
  }

  .collapsed-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #d6e2f0;
    font-size: 12.5px;
    font-weight: 600;
  }

  .top-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .brand {
    font: 800 20px/1 Inter, 'Helvetica Neue', Arial, sans-serif;
    letter-spacing: -0.025em;
    color: #ffffff;
    text-decoration: none;
  }

  .demo {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #93a8c2;
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .mode-link {
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: rgba(255, 255, 255, 0.07);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18);
    color: #d8e6f5;
    font: 600 11px/1.1 ui-monospace, SFMono-Regular, Menlo, monospace;
    text-decoration: none;
    white-space: nowrap;
    cursor: pointer;
  }

  .mode-link.expand {
    border-color: rgba(52, 211, 153, 0.5);
    background: rgba(52, 211, 153, 0.16);
    color: #ffffff;
  }

  .mode-link:hover {
    border-color: rgba(74, 222, 128, 0.5);
    color: #ffffff;
  }

  .chapter-strip {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .chapters-nav {
    flex: 1;
    display: flex;
    gap: 4px;
  }

  .chapter-pill {
    flex: 1;
    display: grid;
    place-items: center;
    height: 24px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.11);
    background: rgba(255, 255, 255, 0.04);
    color: #93a8c2;
    font: 700 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    text-decoration: none;
    transition: all 140ms ease;
  }

  .chapter-pill:hover {
    border-color: rgba(255, 255, 255, 0.28);
    color: #ffffff;
  }

  .chapter-pill.active {
    border-color: rgba(52, 211, 153, 0.65);
    background: rgba(52, 211, 153, 0.2);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.25);
    color: #ffffff;
  }

  .part {
    color: #889eb8;
    font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    white-space: nowrap;
  }

  .step-line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .step {
    color: var(--accent);
    font: 700 12px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .beat-count {
    color: #7d93ad;
    font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .sm-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    padding: 7px 9px;
    border-radius: 12px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.04);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
  }

  .sm-strip.onchain {
    border-color: rgba(52, 211, 153, 0.34);
    background: rgba(16, 185, 129, 0.09);
  }

  .sm-pill {
    padding: 2px 7px;
    border-radius: 999px;
    font: 700 10px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.04em;
    white-space: nowrap;
  }

  .sm-pill.mono {
    background: rgba(255, 255, 255, 0.08);
    color: #dbe7f4;
  }

  .sm-pill.chain {
    background: rgba(56, 189, 248, 0.15);
    border: 1px solid rgba(56, 189, 248, 0.32);
    color: #7dd3fc;
  }

  .sm-pill.chain.onchain {
    background: rgba(34, 197, 94, 0.2);
    border-color: rgba(74, 222, 128, 0.45);
    color: #86efac;
  }

  .sm-transition {
    font-size: 11.5px;
    font-weight: 600;
    color: #dce7f5;
  }

  .sm-transition em {
    font-style: normal;
    color: #93a8c2;
  }

  .diff-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    margin: 0;
    padding: 0;
    list-style: none;
    animation: narration-in 220ms ease-out;
  }

  .diff-strip.inline {
    flex-wrap: nowrap;
    overflow: hidden;
  }

  .diff-chip {
    --chip: #38bdf8;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 100%;
    padding: 3px 8px 3px 6px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--chip) 46%, rgba(255, 255, 255, 0.12));
    background: color-mix(in srgb, var(--chip) 13%, rgba(12, 18, 32, 0.58));
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16);
    font: 600 10.5px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #e6eff9;
    white-space: nowrap;
  }

  .diff-chip.collateral { --chip: #34d399; }
  .diff-chip.payment { --chip: #38bdf8; }
  .diff-chip.risk { --chip: #fb7185; }
  .diff-chip.dispute { --chip: #fbbf24; }
  .diff-chip.debt { --chip: #f87171; }
  .diff-chip.policy { --chip: #94a3b8; }

  .diff-layer {
    padding: 1px 5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--chip) 26%, transparent);
    color: var(--chip);
    font-size: 9.5px;
    font-weight: 800;
    letter-spacing: 0.03em;
  }

  .diff-target {
    overflow: hidden;
    text-overflow: ellipsis;
    color: #c8d7e8;
  }

  .diff-val {
    color: #ffffff;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
  }

  .scroll-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-right: 2px;
  }

  .body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    animation: narration-in 280ms ease-out;
  }

  h1 {
    margin: 0;
    font-size: clamp(19px, 1.68vw, 24px);
    line-height: 1.18;
    font-weight: 740;
    letter-spacing: -0.018em;
    color: #ffffff;
  }

  h1 em {
    margin-left: 8px;
    font-size: 0.55em;
    font-style: normal;
    font-weight: 600;
    color: #8ca2bc;
    vertical-align: middle;
  }

  .lead {
    margin: 0;
    color: var(--accent);
    font-size: 14px;
    line-height: 1.38;
    font-weight: 600;
  }

  .what {
    margin: 0;
    color: #d6e1ee;
    font-size: 14px;
    line-height: 1.48;
  }

  .glass-note {
    padding: 9px 12px;
    border-radius: 13px;
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(255, 255, 255, 0.1);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
  }

  .glass-note.tradfi {
    background: rgba(251, 191, 36, 0.06);
    border-color: rgba(251, 191, 36, 0.18);
  }

  h2 {
    margin: 0 0 3px;
    color: #8cb0d4;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.11em;
    text-transform: uppercase;
  }

  .glass-note.tradfi h2 {
    color: #f6c453;
  }

  .glass-note p {
    margin: 0;
    color: #dce6f2;
    font-size: 13px;
    line-height: 1.44;
  }

  .metrics {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(104px, 1fr));
    gap: 7px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .metrics li {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 8px 10px;
    border-radius: 12px;
    background: rgba(52, 211, 153, 0.08);
    border: 1px solid rgba(52, 211, 153, 0.22);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12);
  }

  .metrics strong {
    color: #ffffff;
    font-size: clamp(14px, 1.1vw, 17px);
    line-height: 1.15;
    font-weight: 740;
    font-variant-numeric: tabular-nums;
  }

  .metrics span {
    color: #9cb5cc;
    font-size: 10.5px;
    line-height: 1.25;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .ladder {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 7px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .rung {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 9px 10px;
    border-radius: 12px;
    border: 1px solid color-mix(in srgb, var(--rung) 55%, transparent);
    background: color-mix(in srgb, var(--rung) 11%, transparent);
  }

  .rung.done { --rung: #34d399; }
  .rung.bounded { --rung: #f5b942; }
  .rung.outside { --rung: #94a3b8; }

  .rung-head {
    display: flex;
    align-items: center;
    gap: 6px;
    color: #ffffff;
    font-size: 13px;
    font-weight: 700;
  }

  .rung-head i {
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: var(--rung);
    color: #041018;
    font-style: normal;
    font-size: 11px;
    font-weight: 800;
  }

  .rung-detail {
    color: #d3dde9;
    font-size: 11.5px;
    line-height: 1.35;
  }

  /* Floating YouTube Explainer Scrubber Dock */
  .yt-dock {
    --accent: #34d399;
    position: fixed;
    left: calc(var(--xln-present-narration-width, 400px) + 28px);
    right: 16px;
    bottom: 14px;
    z-index: 25;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 11px 16px 12px;
    border-radius: 20px;
    background: linear-gradient(165deg, rgba(20, 28, 46, 0.7) 0%, rgba(7, 11, 20, 0.8) 100%);
    border: 1px solid rgba(255, 255, 255, 0.15);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.22),
      0 20px 50px rgba(0, 0, 0, 0.58);
    backdrop-filter: blur(30px) saturate(180%);
    -webkit-backdrop-filter: blur(30px) saturate(180%);
    color: #e8eef6;
    font-family: Inter, 'Helvetica Neue', Arial, sans-serif;
  }

  .yt-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-height: 18px;
  }

  .legend-placeholder {
    color: #7d93ad;
    font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.04em;
  }

  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 5px 14px;
    margin: 0;
    padding: 0;
    list-style: none;
    color: #cdd9e7;
    font-size: 12px;
    font-weight: 500;
  }

  .legend li {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .swatch {
    display: inline-block;
    width: 16px;
    height: 6px;
    border-radius: 999px;
    background: var(--swatch);
  }

  .swatch.debt {
    background: repeating-linear-gradient(90deg, var(--swatch) 0 4px, #fca5a5 4px 6px);
  }

  .swatch.sleeve {
    background: color-mix(in srgb, var(--swatch) 28%, transparent);
    border: 1.5px solid var(--swatch);
    box-sizing: border-box;
  }

  .swatch.room {
    background: color-mix(in srgb, var(--swatch) 38%, transparent);
  }

  .swatch.delta {
    width: 2.5px;
    height: 12px;
    border-radius: 1px;
    box-shadow: 0 0 6px var(--swatch);
  }

  .beat-preview {
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: 52%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 2px 9px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.14);
    font-size: 11.5px;
    color: #e8eef6;
  }

  .scrubber-track-wrap {
    position: relative;
    height: 18px;
    display: flex;
    align-items: center;
  }

  .beat-markers {
    position: absolute;
    left: 6px;
    right: 6px;
    top: 0;
    bottom: 0;
    pointer-events: none;
  }

  .beat-tick {
    position: absolute;
    top: 50%;
    width: 7px;
    height: 7px;
    padding: 0;
    transform: translate(-50%, -50%);
    border-radius: 50%;
    border: 1px solid rgba(3, 5, 10, 0.85);
    background: #94a3b8;
    cursor: pointer;
    pointer-events: auto;
    z-index: 3;
    transition: transform 120ms ease, box-shadow 120ms ease;
  }

  .beat-tick:hover {
    transform: translate(-50%, -50%) scale(1.65);
  }

  .beat-tick.collateral, .beat-dot.collateral { background: #4ade80; }
  .beat-tick.payment, .beat-dot.payment { background: #38bdf8; }
  .beat-tick.dispute, .beat-dot.dispute { background: #fbbf24; }
  .beat-tick.debt, .beat-dot.debt { background: #f87171; }
  .beat-tick.setup, .beat-dot.setup { background: #cbd5e1; }

  .beat-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .progress {
    position: relative;
    z-index: 2;
    width: 100%;
    height: 16px;
    margin: 0;
    appearance: none;
    background: linear-gradient(90deg, #34d399 var(--progress), rgba(255, 255, 255, 0.16) var(--progress)) center / 100% 5px no-repeat;
    border-radius: 999px;
    cursor: pointer;
  }

  .progress::-webkit-slider-thumb {
    appearance: none;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #ffffff;
    border: 2px solid #34d399;
    box-shadow: 0 0 12px rgba(52, 211, 153, 0.7);
  }

  .progress::-moz-range-thumb {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #ffffff;
    border: 2px solid #34d399;
  }

  .yt-controls {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .transport {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .tbtn {
    height: 30px;
    padding: 0 11px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.13);
    background: rgba(255, 255, 255, 0.055);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
    color: #e4edf7;
    font: 600 12px/1 Inter, 'Helvetica Neue', Arial, sans-serif;
    cursor: pointer;
    white-space: nowrap;
    transition: all 140ms ease;
  }

  .tbtn.icon-pill {
    color: #a9bdd4;
    font-size: 11.5px;
  }

  .tbtn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.12);
    border-color: rgba(255, 255, 255, 0.28);
    color: #ffffff;
  }

  .tbtn:disabled {
    opacity: 0.32;
    cursor: default;
  }

  .tbtn.primary {
    padding: 0 16px;
    border-color: rgba(52, 211, 153, 0.65);
    background: linear-gradient(180deg, rgba(52, 211, 153, 0.3) 0%, rgba(16, 185, 129, 0.22) 100%);
    color: #ffffff;
    font-weight: 700;
  }

  .tbtn.speed {
    min-width: 44px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .tbtn.density-pill {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    color: #b8cbe0;
  }

  .tbtn.density-pill.raw {
    border-color: rgba(56, 189, 248, 0.55);
    background: rgba(56, 189, 248, 0.18);
    color: #e0f2fe;
  }

  .yt-right {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .up-next-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 14px;
    border-radius: 999px;
    background: linear-gradient(180deg, #34d399 0%, #10b981 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.4), 0 8px 24px rgba(16, 185, 129, 0.32);
    color: #02180e;
    font-size: 12.5px;
    font-weight: 750;
    text-decoration: none;
    white-space: nowrap;
    cursor: pointer;
  }

  .up-next-pill:hover {
    filter: brightness(1.07);
  }

  .keys {
    color: #849bb5;
    font-size: 12px;
    white-space: nowrap;
  }

  .sep {
    margin: 0 4px;
  }

  kbd {
    display: inline-block;
    min-width: 17px;
    margin: 0 2px;
    padding: 2px 5px;
    border: 1px solid rgba(255, 255, 255, 0.2);
    border-bottom-width: 2px;
    border-radius: 5px;
    background: rgba(255, 255, 255, 0.07);
    color: #d8e4f2;
    font: 600 11px/1.1 ui-monospace, SFMono-Regular, Menlo, monospace;
    text-align: center;
  }

  @keyframes narration-in {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: none; }
  }

  @media (max-width: 900px) {
    .narration {
      top: auto;
      left: 8px;
      right: 8px;
      bottom: 106px;
      width: auto;
      height: 36dvh;
      padding: 12px 14px;
      border-radius: 18px;
    }

    .yt-dock {
      left: 8px;
      right: 8px;
      bottom: 8px;
      padding: 9px 12px;
      border-radius: 16px;
    }

    .tbtn.icon-pill, .keys {
      display: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .body { animation: none; }
  }
</style>
