<script lang="ts">
  /**
   * The words around the model. On the paper: one title, one sentence and the transport.
   * Behind the Details switch: everything else a presenter may be asked about.
   */
  import { onMount } from 'svelte';
  import { ChevronLeft, ChevronRight, Pause, Play, SkipBack, SkipForward } from 'lucide-svelte';
  import { leadSentence, type NetworkCaption } from '#lib/network3d/timeline/networkCaption.ts';
  import { presentationWindow, type NetworkMachinePresentation } from '#lib/stores/network/networkMachineDemoStore.ts';
  import type { DepositoryLedger as Ledger, LegendKey, RcpanAccountView, TokenLookup } from '#lib/network3d/timeline/presentationStage.ts';
  import { adjacentBeatStep, type StateMachineStepBadge, type TimelineBeatMarker } from '#lib/network3d/timeline/stateMachineExplainer.ts';
  import { DEMO_STORY, demoChapterHref } from '#lib/network3d/timeline/demoStory.ts';
  import type { RuntimeGraphCanonicity } from '#lib/network3d/runtimeGraphProjection.ts';
  import { FLAT_MONEY, PAPER_STYLE } from '#lib/network3d/model/graphPalette.ts';
  import type { StepStateDiffChip } from '../panels/graph3d/presentation/stepStateDiff';
  import DepositoryLedger from './DepositoryLedger.svelte';
  import RcpanAccountPanel from './RcpanAccountPanel.svelte';

  export let presentation: NetworkMachinePresentation;
  export let caption: NetworkCaption | null;
  export let stepIndex: number;
  export let stepCount: number;
  export let playing: boolean;
  export let speed: number;
  export let legendKeys: ReadonlySet<LegendKey>;
  export let rcpanAccounts: readonly RcpanAccountView[];
  export let ledger: Ledger | null;
  export let beatMarkers: readonly TimelineBeatMarker[];
  export let stateMachineBadge: StateMachineStepBadge | null;
  export let stepDiffs: readonly StepStateDiffChip[];
  /** Runtimes on stage, and accounts whose two copies differ at this step. */
  export let sourceCount: number;
  export let unconfirmedAccounts: number;
  /** Names of the networks the recording was made on. */
  export let chains: readonly string[];
  export let tokenOf: TokenLookup | null;
  export let seek: (index: number) => void;
  export let onPrev: () => void;
  export let onNext: () => void;
  export let onTogglePlay: () => void;
  export let onCycleSpeed: () => void;
  export let onToggleRawFrames: () => void;
  export let present: (change: Partial<NetworkMachinePresentation>) => void;

  const LEGEND: ReadonlyArray<{ key: LegendKey; label: string }> = [
    { key: 'collateral', label: 'Collateral: money locked in the Depository for this account' },
    { key: 'creditInUse', label: 'Credit in use: owed, with no collateral behind it' },
    { key: 'creditRoom', label: 'Unused credit: how much more may be owed' },
    { key: 'onHold', label: 'Raised: on hold until the payment completes or fails' },
    { key: 'netPosition', label: 'Δ, the marker: each bank owns what is on its side' },
    { key: 'dispute', label: 'Account in dispute' },
    { key: 'onchainDebt', label: 'Unpaid debt, queued in the Depository' },
  ];
  const LENSES: ReadonlyArray<{ id: RuntimeGraphCanonicity; label: string }> = [
    { id: 'height', label: 'Newest signed' }, { id: 'timestamp', label: 'Last to act' },
    { id: 'hub', label: 'Hub' }, { id: 'left', label: 'Left bank' }, { id: 'right', label: 'Right bank' },
  ];

  let stage: HTMLDivElement;
  let hoveredBeat: TimelineBeatMarker | null = null;

  $: what = caption ? caption.what || caption.subtitle : '';
  $: sentence = caption ? leadSentence(caption.subtitle || what) : 'Press → to step, Space to play.';
  $: more = what.startsWith(sentence) ? what.slice(sentence.length).trim() : what;
  $: why = caption ? caption.why || caption.mechanic : '';
  $: recordedOn = chains.length > 0 ? `Recorded on: ${chains.join(', ')}` : '';
  $: chapter = presentation.chapter;
  $: atEnd = stepCount > 0 && stepIndex === stepCount - 1;
  $: scene = beatMarkers.filter((beat) => beat.stepIndex <= stepIndex).length;
  $: previousScene = adjacentBeatStep(beatMarkers, stepIndex, -1);
  $: nextScene = adjacentBeatStep(beatMarkers, stepIndex, 1);
  $: legend = LEGEND.filter((entry) => legendKeys.has(entry.key));

  const splitMetric = (metric: string): { label: string; value: string } => {
    const separator = metric.indexOf(': ');
    return separator > 0 ? { label: metric.slice(0, separator), value: metric.slice(separator + 2) } : { label: '', value: metric };
  };

  // The free part of the stage, which the camera frames and the labels stay inside.
  onMount(() => {
    const measure = (): void => {
      const { left, top, right, bottom } = stage.getBoundingClientRect();
      presentationWindow.set({ left, top, right, bottom });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => {
      observer.disconnect();
      presentationWindow.set(null);
    };
  });
</script>

<div
  class="presentation"
  class:compact={presentation.compact}
  style={PAPER_STYLE}
  data-testid="presentation-narration"
  data-caption-source={caption?.source ?? 'none'}
>
  <header>
    <a class="brand" href="/demo" data-sveltekit-reload title="All demos">xln</a>
    <span class="chapter">{presentation.title}</span>
    <span class="part">
      {#if chapter}<span data-testid="presentation-part">Part {chapter.index + 1} of {chapter.count}</span>{/if}
      {#if recordedOn}<span data-testid="presentation-chains">{recordedOn}</span>{/if}
    </span>
    <button
      type="button"
      class="plain"
      aria-expanded={presentation.detailsOpen === true}
      data-testid="presentation-details-toggle"
      on:click={() => present({ detailsOpen: !presentation.detailsOpen })}
    >Details</button>
  </header>

  <div class="stage" bind:this={stage}></div>

  <section class="caption" aria-live="polite">
    <h1>{caption?.title ?? 'Ready'}</h1>
    <p>{presentation.compact ? recordedOn : sentence}</p>
  </section>

  <nav aria-label="Playback">
    <button type="button" class="step-back" on:click={onPrev} disabled={stepIndex <= 0} aria-label="Previous step"><ChevronLeft size={20} /></button>
    <button type="button" class="play" on:click={onTogglePlay} disabled={stepCount === 0} aria-label={playing ? 'Pause' : 'Play'}>
      {#if playing}<Pause size={18} fill="currentColor" strokeWidth={0} />{:else}<Play size={18} fill="currentColor" strokeWidth={0} />{/if}
    </button>
    <button type="button" class="step-on" on:click={onNext} disabled={stepCount === 0} aria-label="Next step"><ChevronRight size={20} /></button>
    <div class="track" style={`--at:${stepCount > 1 && stepIndex > 0 ? stepIndex / (stepCount - 1) : 0}`}>
      {#each beatMarkers as beat (beat.stepIndex)}
        <button
          type="button"
          class={`beat ${beat.category}`}
          class:passed={beat.stepIndex < stepIndex}
          class:current={beat.stepIndex === stepIndex}
          style={`--at:${beat.pct / 100}`}
          tabindex="-1"
          aria-label={`Step ${beat.stepIndex + 1}: ${beat.title}`}
          on:mouseenter={() => { hoveredBeat = beat; }}
          on:mouseleave={() => { hoveredBeat = null; }}
          on:click={() => seek(beat.stepIndex)}
        ></button>
      {/each}
      {#if hoveredBeat}<span class="beat-title" style={`--at:${hoveredBeat.pct / 100}`}>{hoveredBeat.title}</span>{/if}
      <input
        type="range"
        min="0"
        max={Math.max(0, stepCount - 1)}
        value={Math.max(0, stepIndex)}
        aria-label="Presentation step"
        data-testid="presentation-scrubber"
        on:input={(event) => seek(Number(event.currentTarget.value))}
      />
    </div>
    <span class="step" data-testid="presentation-step">{stepIndex >= 0 ? `Step ${stepIndex + 1} of ${stepCount}` : `${stepCount} steps`}</span>
    {#if atEnd && chapter}
      <a class="next" href={chapter.next?.href ?? '/demo'} data-sveltekit-reload data-testid="presentation-next">
        {chapter.next ? `Next: ${chapter.next.title}` : 'All chapters'}
      </a>
    {/if}
  </nav>

  {#if presentation.detailsOpen}
    <aside data-testid="presentation-details" aria-label="Details">
      {#if caption}
        <section>
          <h2>This step</h2>
          {#if more}<p>{more}</p>{/if}
          {#if caption.extraCount > 0}<p>{caption.extraCount} more {caption.extraCount === 1 ? 'event' : 'events'} in the same step.</p>{/if}
          {#if caption.badges && caption.badges.length > 0}
            <dl class="rows" data-testid="presentation-badges" aria-label="How final it is">
              {#each caption.badges as badge}<div class="finality"><dt>{badge.label}</dt><dd>{badge.detail}</dd></div>{/each}
            </dl>
          {/if}
          {#if caption.keyMetrics && caption.keyMetrics.length > 0}
            <dl class="rows" data-testid="presentation-metrics" aria-label="Key figures">
              {#each caption.keyMetrics.map(splitMetric) as metric}<div><dt>{metric.label}</dt><dd>{metric.value}</dd></div>{/each}
            </dl>
          {/if}
        </section>
        {#if why}<section><h2>Why it works</h2><p>{why}</p></section>{/if}
        {#if caption.tradfiParallel}<section><h2>In banking terms</h2><p>{caption.tradfiParallel}</p></section>{/if}
      {/if}

      <section>
        <h2>What changed</h2>
        {#if stateMachineBadge}
          <p data-testid="presentation-state-machine">
            {stateMachineBadge.transitionLabel}{stateMachineBadge.actorsLabel ? `: ${stateMachineBadge.actorsLabel}` : ''}.
            {stateMachineBadge.chainLabel}. {stateMachineBadge.runtimeTag}.
          </p>
        {/if}
        {#if stepDiffs.length > 0}
          <dl class="rows" data-testid="presentation-step-diffs">
            {#each stepDiffs as change (change.key)}
              <div data-change={change.kind}><dt>{change.target} <small>{change.kind}</small></dt><dd class:secured={change.tone === 'secured'} class:debt={change.tone === 'debt'}>{change.text}</dd></div>
            {/each}
          </dl>
        {/if}
      </section>

      {#if tokenOf && rcpanAccounts.length > 0}<RcpanAccountPanel accounts={rcpanAccounts} {tokenOf} compactTabs />{/if}
      {#if tokenOf && ledger}<DepositoryLedger {ledger} {tokenOf} />{/if}

      <section data-testid="graph-observer-lens">
        <h2>Whose copy is on the table</h2>
        <p>
          Every account is kept twice, once by each bank.
          {#if unconfirmedAccounts === 0}Both copies agree at this step.{:else}
            {unconfirmedAccounts === 1 ? 'One account differs' : `${unconfirmedAccounts} accounts differ`} at this step ({unconfirmedAccounts} desync):
            one bank has signed the next entry and the other has not confirmed it yet. That is normal while money is on its way.
          {/if}
          {#if sourceCount > 1}{sourceCount} runtimes are on stage.{/if}
        </p>
        <div class="choices" role="group" aria-label="Whose copy is shown">
          {#each LENSES as lens}
            <button type="button" class="plain" aria-pressed={presentation.lens === lens.id} on:click={() => present({ lens: lens.id })}>{lens.label}</button>
          {/each}
        </div>
      </section>

      {#if legend.length > 0}
        <section>
          <h2>How to read the model</h2>
          <ul class="legend" data-testid="presentation-legend">
            {#each legend as entry}<li data-legend={entry.key}><i class:marker={entry.key === 'netPosition'} style={FLAT_MONEY[entry.key]}></i>{entry.label}</li>{/each}
          </ul>
        </section>
      {/if}

      <section>
        <h2>Playback</h2>
        {#if scene > 0}<p>Scene {scene} of {beatMarkers.length}. Keys: ← → step, Space {playing ? 'pauses' : 'plays'}, Home and End jump, D opens Details.</p>{/if}
        <div class="choices">
          <button type="button" class="plain" disabled={previousScene === null} on:click={() => { if (previousScene !== null) seek(previousScene); }}><SkipBack size={14} /> Scene</button>
          <button type="button" class="plain" disabled={nextScene === null} on:click={() => { if (nextScene !== null) seek(nextScene); }}>Scene <SkipForward size={14} /></button>
          <button type="button" class="plain" aria-label="Playback speed" on:click={onCycleSpeed}>{speed}× speed</button>
          <button type="button" class="plain" aria-pressed={presentation.rawFrames === true} data-testid="presentation-density-toggle" on:click={onToggleRawFrames}>Every recorded frame</button>
        </div>
      </section>

      {#if chapter}
        <section>
          <h2>Chapters</h2>
          <ol class="chapters">
            {#each DEMO_STORY as item, index}
              <li><a href={demoChapterHref(item.trail)} data-sveltekit-reload aria-current={index === chapter.index ? 'page' : undefined}>{item.title}</a></li>
            {/each}
          </ol>
        </section>
      {/if}
    </aside>
  {/if}
</div>

<style>
  .presentation {
    position: fixed;
    inset: 0;
    z-index: 25;
    display: grid;
    grid-template: 'header details' auto 'stage details' minmax(0, 1fr) 'caption details' auto 'nav details' auto / minmax(0, 1fr) auto;
    color: var(--ink);
    font: 400 15px/1.5 Inter, 'Helvetica Neue', Arial, sans-serif;
    pointer-events: none;
  }
  header, nav, aside { pointer-events: auto; }
  /* The model may run out of the picture, never under the words. */
  header, .caption, nav { background: var(--paper); }
  header { grid-area: header; display: flex; align-items: baseline; gap: 14px; padding: 18px 28px 10px; }
  .brand { color: inherit; font-size: 20px; font-weight: 750; letter-spacing: -0.02em; text-decoration: none; }
  .chapter { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .part { display: flex; gap: 14px; color: var(--quiet); white-space: nowrap; }
  header button { margin-left: auto; }
  .stage { grid-area: stage; min-width: 0; min-height: 0; }

  /* Room for the longest caption is always kept, so the model never shifts between steps. */
  .caption { grid-area: caption; box-sizing: border-box; min-height: clamp(112px, 9.2vw, 180px); padding: 10px 28px 0; }
  h1 { margin: 0; font-size: clamp(24px, 2.05vw, 40px); font-weight: 650; line-height: 1.2; letter-spacing: -0.015em; text-wrap: balance; }
  .caption p { max-width: 74ch; margin: 6px 0 0; font-size: clamp(16px, 1.25vw, 24px); line-height: 1.42; text-wrap: pretty; }

  nav { grid-area: nav; display: flex; align-items: center; gap: 6px; padding: 0 28px 20px; }
  nav > button {
    display: grid; flex: none; width: 40px; height: 40px; place-items: center; padding: 0;
    border: 0; border-radius: 50%; background: none; color: inherit; cursor: pointer;
  }
  nav > button:hover:not(:disabled) { background: rgba(31, 33, 36, 0.08); }
  nav > .play, nav > .play:hover:not(:disabled) { background: var(--ink); color: var(--model); }
  button:disabled { opacity: 0.35; cursor: default; }
  .track { --thumb: 14px; position: relative; flex: 1; min-width: 40px; height: 40px; margin: 0 14px; }
  /* A thumb travels its own width less than the track; dots and the line follow its middle. */
  .track, .beat, .beat-title { --along: calc(var(--thumb) / 2 + (100% - var(--thumb)) * var(--at)); }
  .track input {
    --xln-slider-hit-height: 40px; --xln-slider-track-height: 2px; --xln-slider-thumb-size: var(--thumb); --xln-slider-progress: var(--along);
    --xln-slider-fill: var(--ink); --xln-slider-track: var(--rail);
    position: absolute;
  }
  .track input::-webkit-slider-thumb { border-radius: 50%; background: var(--ink); box-shadow: none; }
  .track input::-moz-range-thumb { border-radius: 50%; background: var(--ink); box-shadow: none; }
  .beat { position: absolute; z-index: 1; top: 16px; left: var(--along); width: 8px; height: 8px; margin-left: -4px; padding: 0; border: 2px solid var(--rail); border-radius: 50%; background: var(--paper); cursor: pointer; }
  .beat.passed { border-color: var(--ink); }
  .beat.dispute, .beat.debt { border-color: var(--debt); }
  .beat.current { visibility: hidden; }
  .beat-title { position: absolute; bottom: 34px; left: var(--along); transform: translateX(-50%); padding: 4px 8px; border-radius: 4px; background: var(--ink); color: var(--model); font-size: 14px; white-space: nowrap; }
  .step { color: var(--quiet); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .next { margin-left: 14px; color: inherit; font-weight: 600; text-underline-offset: 3px; }

  .plain {
    display: inline-flex; align-items: center; gap: 5px; min-height: 32px; padding: 0 12px;
    border: 1px solid var(--rail); border-radius: 6px; background: var(--model); color: inherit; font: inherit; cursor: pointer;
  }
  .plain:hover:not(:disabled) { border-color: var(--ink); }
  .plain[aria-pressed='true'], .plain[aria-expanded='true'] { border-color: var(--ink); background: var(--ink); color: var(--model); }

  aside {
    grid-area: details; position: relative; box-sizing: border-box; width: clamp(360px, 29vw, 460px); padding: 22px 24px 28px;
    overflow-y: auto; border-left: 1px solid var(--rail); background: var(--model);
  }
  aside > :global(* + *) { margin-top: 22px; }
  aside h2, aside :global(.sheet h2) { margin: 0 0 6px; font-size: 16px; font-weight: 650; }
  aside p { margin: 0 0 8px; }
  .rows { margin: 0; }
  .rows > div { display: flex; justify-content: space-between; gap: 14px; padding: 5px 0; border-top: 1px solid #e4e0d8; }
  .rows > .finality { display: block; }
  .finality dt { font-weight: 600; }
  .finality dd { margin: 0; text-align: left; }
  dt small { margin-left: 4px; color: var(--quiet); font-size: 13px; }
  dd { margin: 0; font-variant-numeric: tabular-nums; text-align: right; }
  dd.secured { color: var(--securedText); }
  dd.debt { color: var(--debtText); }
  .choices { display: flex; flex-wrap: wrap; gap: 6px; }
  .legend { margin: 0; padding: 0; list-style: none; }
  .legend li { display: grid; grid-template-columns: 34px 1fr; align-items: center; gap: 12px; padding: 4px 0; }
  .legend i { height: 14px; }
  .legend i.marker { width: 4px; height: 18px; justify-self: center; }
  .chapters { margin: 0; padding-left: 22px; }
  .chapters a { color: inherit; text-underline-offset: 3px; }
  .chapters a[aria-current] { font-weight: 650; text-decoration: none; }

  @media (max-width: 700px) {
    .presentation { grid-template: 'header' auto 'stage' minmax(0, 1fr) 'caption' auto 'details' auto 'nav' auto / minmax(0, 1fr); }
    header { display: grid; grid-template: 'brand chapter button' auto 'part part button' auto / auto minmax(0, 1fr) auto; align-items: center; gap: 0 9px; padding: 10px 16px 8px; font-size: 14px; }
    header button { grid-area: button; }
    .brand { font-size: 18px; }
    .part { grid-area: part; gap: 9px; font-size: 13px; }
    .caption { min-height: 134px; padding: 8px 16px 4px; }
    h1 { font-size: 21px; }
    .caption p { font-size: 16px; }
    nav { flex-wrap: wrap; gap: 2px; padding: 0 10px calc(8px + env(safe-area-inset-bottom)); }
    .track { order: -1; flex-basis: 100%; height: 28px; margin: 0 8px; }
    .track input { --xln-slider-hit-height: 28px; }
    .beat { top: 11px; width: 6px; height: 6px; margin-left: -3px; border-width: 1.5px; }
    .beat-title { bottom: 24px; }
    .step { margin-left: auto; padding-right: 6px; font-size: 14px; }
    aside { width: auto; height: 46dvh; border-top: 1px solid var(--rail); border-left: 0; padding: 14px 16px 20px; }
    .next { position: absolute; right: 16px; bottom: calc(52px + env(safe-area-inset-bottom)); padding: 2px 0; background: var(--paper); }
  }

  /* In a page of the docs: the scene, its title, where it was recorded and one button. */
  .compact { grid-template: 'stage stage' minmax(0, 1fr) 'nav caption' auto / auto minmax(0, 1fr); align-items: center; }
  .compact .stage { align-self: stretch; }
  .compact header, .compact .step-back, .compact .step-on, .compact .track, .compact .step, .compact .next, .compact aside { display: none; }
  .compact nav { padding: 0 0 5px 6px; }
  .compact nav > button { width: 26px; height: 26px; }
  .compact .caption { align-self: stretch; min-height: 0; padding: 2px 8px 4px 6px; }
  .compact h1 { overflow: hidden; font-size: 13px; letter-spacing: 0; text-overflow: ellipsis; white-space: nowrap; }
  .compact .caption p { margin: 0; color: var(--quiet); font-size: 12px; line-height: 1.25; }
</style>
