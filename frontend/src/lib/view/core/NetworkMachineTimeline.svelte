<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { networkMachineDemo, networkMachinePresentation, type NetworkMachinePresentation } from '#lib/stores/network/networkMachineDemoStore.ts';
  import { Pause, Play, RefreshCw, SkipBack, SkipForward } from 'lucide-svelte';
  import { networkMachineConfig, networkMachineOperations } from '#lib/stores/network/networkMachineStore.ts';
  import {
    networkMachineRuntime,
    networkMachineRuntimeOperations,
  } from '#lib/stores/network/networkMachineRuntimeStore.ts';
  import type { NetworkMachineTimelineMode } from '#lib/network3d/networkMachine.ts';
  import { captionForStep } from '#lib/network3d/timeline/networkCaption.ts';
  import { xlnFunctions } from '#lib/stores/xlnStore.ts';
  import { runtimes } from '#lib/stores/runtimeStore.ts';
  import FrameSubtitle from '#lib/components/TimeMachine/FrameSubtitle.svelte';
  import PresentationNarration from './PresentationNarration.svelte';
  import { depositoryLedger, presentationLegendKeys, rcpanAccountsFromReplicas, type LegendKey } from '#lib/network3d/timeline/presentationStage.ts';
  import { deriveStepStateMachineBadge, deriveTimelineBeatMarkers } from '#lib/network3d/timeline/stateMachineExplainer.ts';
  import { deriveStepStateDiffs } from '../panels/graph3d/presentation/stepStateDiff';
  import { materializeRuntimeGraphReplicas } from '#lib/network3d/runtimeGraphRender.ts';
  import { framesAsSelected, mergeRuntimeGraphProjections, projectRuntimeGraphFrame, type MergedRuntimeGraph } from '#lib/network3d/runtimeGraphProjection.ts';

  let playing = false;
  let playbackInterval: number | null = null;
  let speed = 1;
  let localError = '';

  $: steps = $networkMachineRuntime.machine?.steps ?? [];
  $: selectedIndex = $networkMachineRuntime.selectedStepIndex;
  $: selected = $networkMachineRuntime.selectedStep;
  // Entity labels come from the frame we are already showing, so captions say "Alice → Hub"
  // instead of hex, without a second read.
  $: labelByEntityId = new Map<string, string>(
    Array.from($networkMachineRuntime.frames.values())
      .flatMap((frame) => frame.entities)
      .flatMap((entity): Array<[string, string]> => {
        const entityId = String(entity.summary.entityId || '').toLowerCase();
        const label = String(entity.summary.label || entity.core?.profile?.name || '').trim();
        return entityId && label ? [[entityId, label]] : [];
      }),
  );

  // Global caption for the step: derived from runtime activity, overridden by an authored cue.
  $: caption = selected
    ? captionForStep(
        { runtimeId: selected.activeRuntimeId, height: selected.event.height, cues: selected.cues },
        $networkMachineRuntime.activity,
        {
          labelFor: (entityId: string): string => labelByEntityId.get(entityId.toLowerCase()) ?? '',
          formatAmount: (tokenId, amountMinor) => $xlnFunctions.isReady
            ? $xlnFunctions.formatTokenAmount(tokenId, BigInt(amountMinor))
            : '',
          motion: $networkMachineRuntime.motion,
        },
      )
    : null;
  $: progress = steps.length > 1 && selectedIndex >= 0 ? (selectedIndex / (steps.length - 1)) * 100 : 0;
  $: beatMarkers = deriveTimelineBeatMarkers(steps);
  const networkOf = (frames: typeof $networkMachineRuntime.frames, lens: NetworkMachinePresentation['lens']): MergedRuntimeGraph => mergeRuntimeGraphProjections(
    Array.from(frames, ([runtimeId, frame]) => projectRuntimeGraphFrame(frame, { runtimeId, adapterKind: 'browser' })), lens,
  );
  // The model shows one copy of every account; whatever Details says is read from the same copies.
  $: lens = $networkMachinePresentation?.lens;
  $: network = lens ? networkOf($networkMachineRuntime.frames, lens) : null;
  $: frames = network ? framesAsSelected($networkMachineRuntime.frames, network) : $networkMachineRuntime.frames;
  $: previousFrames = lens ? framesAsSelected($networkMachineRuntime.previousFrames, networkOf($networkMachineRuntime.previousFrames, lens)) : $networkMachineRuntime.previousFrames;
  $: ledger = selected ? depositoryLedger(frames, previousFrames) : null;
  $: legendKeys = network && selected && $xlnFunctions.isReady
    ? presentationLegendKeys(frames, (delta, isLeft) => $xlnFunctions.deriveDelta(delta, isLeft))
    : new Set<LegendKey>();
  $: rcpanAccounts = network && selected && $xlnFunctions.isReady
    ? rcpanAccountsFromReplicas(
        materializeRuntimeGraphReplicas(network),
        (delta, isLeft) => $xlnFunctions.deriveDelta(delta, isLeft),
        (entityId) => labelByEntityId.get(entityId) ?? entityId.slice(0, 8),
      )
    : [];
  // Accounts whose two copies differ: one bank has signed what the other has not confirmed yet.
  $: unconfirmedAccounts = network?.accounts.filter((account) => account.desynchronized).length ?? 0;
  // "Local test chain · Depository" is a Depository on the local test chain.
  $: chains = [...new Set((network?.jMachines ?? []).map(({ selected }) => selected.name.split(' · ')[0] ?? selected.name))];
  $: stateMachineBadge = deriveStepStateMachineBadge({
    step: selected ?? null,
    motion: $networkMachineRuntime.motion,
    ledger,
    sourceCount: $networkMachineRuntime.indexes.length,
    labelFor: (entityId: string): string => labelByEntityId.get(entityId.toLowerCase()) ?? '',
  });
  const tokenOf = (tokenId: number) => {
    const info = $xlnFunctions.getTokenInfo(tokenId);
    return { symbol: info.symbol, decimals: info.decimals };
  };
  $: stepDiffs = network && selected && $xlnFunctions.isReady
    ? deriveStepStateDiffs(frames, previousFrames, tokenOf, (delta, isLeft) => $xlnFunctions.deriveDelta(delta, isLeft))
    : [];

  const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error || 'NetworkMachine failed');

  async function refresh(): Promise<void> {
    localError = '';
    try {
      networkMachineOperations.load();
      await networkMachineRuntimeOperations.refresh();
    } catch (error) {
      localError = errorMessage(error);
    }
  }

  async function selectStep(index: number): Promise<void> {
    localError = '';
    try {
      await networkMachineRuntimeOperations.selectStep(index);
    } catch (error) {
      localError = errorMessage(error);
      stopPlayback();
    }
  }

  function goLive(): void {
    stopPlayback();
    networkMachineRuntimeOperations.goLive();
  }

  function stopPlayback(): void {
    playing = false;
    if (playbackInterval === null) return;
    window.clearInterval(playbackInterval);
    playbackInterval = null;
  }

  function togglePlayback(): void {
    if (playing) {
      stopPlayback();
      return;
    }
    if (steps.length === 0) return;
    playing = true;
    if (selectedIndex < 0 || selectedIndex >= steps.length - 1) void selectStep(0);
    playbackInterval = window.setInterval(() => {
      if ($networkMachineRuntime.loading) return;
      const current = $networkMachineRuntime.selectedStepIndex;
      if (current >= steps.length - 1) {
        stopPlayback();
        return;
      }
      void selectStep(Math.max(0, current + 1));
    }, 1_000 / speed);
  }

  function updateTimelineMode(mode: NetworkMachineTimelineMode): void {
    stopPlayback();
    networkMachineOperations.setTimelineMode(mode);
    networkMachineRuntimeOperations.goLive();
    networkMachineRuntimeOperations.recompile();
  }

  function cycleSpeed(): void {
    const speeds = [0.5, 1, 2];
    const next = speeds[(speeds.indexOf(speed) + 1) % speeds.length] ?? 1;
    speed = next;
    networkMachineDemo.set({ ...get(networkMachineDemo), speed });
    if (playing) {
      stopPlayback();
      togglePlayback();
    }
  }

  function present(change: Partial<NetworkMachinePresentation>): void {
    networkMachinePresentation.update((current) => current && { ...current, ...change });
  }

  function togglePresentationRawFrames(): void {
    const current = get(networkMachinePresentation);
    if (!current) return;
    stopPlayback();
    const activeHeight = selected?.event.height ?? null;
    present({ rawFrames: !current.rawFrames });
    const recompiled = networkMachineRuntimeOperations.recompile();
    if (recompiled.steps.length === 0) return;
    const matchIdx = activeHeight !== null
      ? recompiled.steps.findIndex((candidate) => candidate.event.height >= activeHeight)
      : 0;
    void selectStep(matchIdx >= 0 ? matchIdx : recompiled.steps.length - 1);
  }

  function updateSpeed(event: Event): void {
    speed = Number((event.currentTarget as HTMLSelectElement).value);
    // The graph times its motion to the playback speed, so it reads the same value.
    networkMachineDemo.set({ ...get(networkMachineDemo), speed });
    if (playing) {
      stopPlayback();
      togglePlayback();
    }
  }

  // An embedded demo asks for playback through the URL. The machine is loaded by the route,
  // so wait for its steps to exist and then start once, from the first frame.
  $: if (steps.length > 0 && !playing && networkMachineDemo.consumeAutoplay()) {
    speed = get(networkMachineDemo).speed;
    void selectStep(0).then(() => togglePlayback());
  }

  const compactRuntimeId = (id: string): string => (id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-5)}` : id);
  const formatEventTime = (ts: number): string => {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    return ts < 1_000_000_000_000 ? `t+${ts}ms` : new Date(ts).toISOString();
  };

  // A recorded demo/presentation opens on its first populated network state so Studio never
  // greets the user with an empty pre-deployment canvas (earlier frames remain scrubbable).
  let autoOpenedMachine: unknown = null;
  $: if (
    $networkMachineRuntime.machine &&
    $networkMachineRuntime.machine !== autoOpenedMachine &&
    steps.length > 0 &&
    selectedIndex < 0 &&
    !playing &&
    ($networkMachinePresentation !== null || $runtimes.size === 0)
  ) {
    autoOpenedMachine = $networkMachineRuntime.machine;
    const condenseIdx = $networkMachinePresentation
      ? 0
      : steps.findIndex((candidate) => candidate.cues.some((cue) => cue.condensePrior === true));
    void selectStep(condenseIdx >= 0 ? condenseIdx : 0);
  }

  function stepBy(offset: number): void {
    if (steps.length === 0 || $networkMachineRuntime.loading) return;
    // A presenter's clicker only has →: past a chapter's last step it opens the next chapter.
    const next = $networkMachinePresentation?.chapter?.next;
    if (offset > 0 && next && selectedIndex === steps.length - 1) {
      window.location.assign(next.href);
      return;
    }
    stopPlayback();
    const from = selectedIndex < 0 ? (offset > 0 ? -1 : 0) : selectedIndex;
    void selectStep(Math.min(steps.length - 1, Math.max(0, from + offset)));
  }

  function isTypingTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return target.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName);
  }

  /** Presenter keys: ←/→ step, Space plays or pauses, Home/End jump to either end, D opens Details. */
  function handlePresentationKey(event: KeyboardEvent): void {
    if (!$networkMachinePresentation || event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
    const actions: Record<string, () => void> = {
      ArrowRight: () => stepBy(1),
      ArrowLeft: () => stepBy(-1),
      ' ': togglePlayback,
      Home: () => { stopPlayback(); if (steps.length > 0) void selectStep(0); },
      End: () => { stopPlayback(); if (steps.length > 0) void selectStep(steps.length - 1); },
      d: () => present({ detailsOpen: !$networkMachinePresentation?.detailsOpen }),
      Escape: () => present({ detailsOpen: false }),
    };
    const action = actions[event.key.length === 1 ? event.key.toLowerCase() : event.key];
    if (!action) return;
    event.preventDefault();
    action();
  }

  onMount(() => {
    // A route that loaded a scenario owns the machine; refreshing would replace it with
    // whatever runtimes happen to be connected.
    if (get(networkMachineRuntime).machine) return;
    void refresh();
  });
  onDestroy(() => {
    stopPlayback();
    networkMachineRuntimeOperations.dispose();
  });
</script>

<svelte:window on:keydown={handlePresentationKey} />

<div class="network-machine" class:present={$networkMachinePresentation !== null} data-testid="network-machine-timeline">
  <div class="navigation">
    <button title="First network frame" disabled={steps.length === 0 || $networkMachineRuntime.loading} on:click={() => void selectStep(0)}><SkipBack size={13} /></button>
    <button class="play" title="Play NetworkMachine" disabled={steps.length === 0} on:click={togglePlayback}>{#if playing}<Pause size={15} />{:else}<Play size={15} />{/if}</button>
    <button title="Live network" on:click={goLive}><SkipForward size={13} /></button>
  </div>

  <div class="identity">
    <strong>{$networkMachineConfig.title}</strong>
    <span data-testid="network-machine-frame-badge">{selected ? `${selectedIndex + 1}/${steps.length}` : `LIVE/${steps.length}`}</span>
  </div>

  <div class="studio-scrubber-wrap">
    <div class="studio-beats" aria-hidden="true">
      {#each beatMarkers as marker (marker.stepIndex)}
        <button
          type="button"
          class={`s-beat ${marker.category}`}
          style={`left:${marker.pct}%`}
          tabindex="-1"
          title={`Frame ${marker.stepIndex + 1}: ${marker.title}`}
          on:click={() => { stopPlayback(); void selectStep(marker.stepIndex); }}
        ></button>
      {/each}
    </div>
    <input
      data-testid="network-machine-scrubber"
      type="range"
      min="0"
      max={Math.max(0, steps.length - 1)}
      value={Math.max(0, selectedIndex)}
      disabled={steps.length === 0 || $networkMachineRuntime.loading}
      style={`--xln-slider-progress:${progress}%`}
      on:input={(event) => void selectStep(Number(event.currentTarget.value))}
    />
  </div>

  {#if stateMachineBadge}
    <div class="sm-inline" data-testid="network-machine-selected-event">
      <span class="sm-chip" class:onchain={stateMachineBadge.chainMode === 'onchain'}>{stateMachineBadge.chainLabel}</span>
      <span class="sm-desc">{stateMachineBadge.transitionLabel}</span>
      {#if $networkMachineRuntime.indexes.length > 1 && selected}
        <strong style={`color:${selected.activeRuntimeColor}`} title={selected.activeRuntimeId}>{compactRuntimeId(selected.activeRuntimeId)}</strong>
      {/if}
      {#if selected && formatEventTime(selected.event.timestamp) && $runtimes.size > 0}
        <time>{formatEventTime(selected.event.timestamp)}</time>
      {/if}
    </div>
  {/if}

  {#if caption && caption.source !== 'cue'}
    <div class="cue" data-testid="network-machine-cue" data-caption-source={caption.source}>
      <strong>
        {caption.title}
        {#if caption.extraCount > 0}<em>+{caption.extraCount}</em>{/if}
      </strong>
      {#if caption.subtitle}<span>{caption.subtitle}</span>{/if}
      {#if caption.mechanic}<span class="mechanic" title={caption.mechanic}>{caption.mechanic}</span>{/if}
    </div>
  {/if}

  <select aria-label="NetworkMachine timeline density" value={$networkMachineConfig.timelineMode} on:change={(event) => updateTimelineMode(event.currentTarget.value as NetworkMachineTimelineMode)}>
    <option value="all-frames">All R-frames</option>
    <option value="graph-changes">Graph changes</option>
  </select>
  <select aria-label="NetworkMachine playback speed" value={String(speed)} on:change={updateSpeed}><option value="0.5">0.5×</option><option value="1">1×</option><option value="2">2×</option><option value="5">5×</option></select>
  <button class="refresh" data-testid="network-machine-refresh" title="Reload runtime indexes" disabled={$networkMachineRuntime.loading} on:click={() => void refresh()}><RefreshCw size={13} /></button>
  <button class="dock" data-testid="network-machine-mode-toggle" on:click={() => window.location.assign('/ui/')}>Wallet</button>
</div>
{#if $networkMachinePresentation}
  <PresentationNarration
    presentation={$networkMachinePresentation}
    {caption}
    stepIndex={selectedIndex}
    stepCount={steps.length}
    {playing}
    {speed}
    {legendKeys}
    {rcpanAccounts}
    {ledger}
    {beatMarkers}
    {stateMachineBadge}
    {stepDiffs}
    {unconfirmedAccounts}
    {chains}
    sourceCount={$networkMachineRuntime.indexes.length}
    tokenOf={$xlnFunctions.isReady ? tokenOf : null}
    seek={(index) => { stopPlayback(); void selectStep(index); }}
    onPrev={() => stepBy(-1)}
    onNext={() => stepBy(1)}
    onTogglePlay={togglePlayback}
    onCycleSpeed={cycleSpeed}
    onToggleRawFrames={togglePresentationRawFrames}
    {present}
  />
{:else}
  <FrameSubtitle subtitle={caption?.source === 'cue' ? caption : undefined} visible={selected !== null} />
{/if}
{#if localError || $networkMachineRuntime.error}<div class="network-error" role="alert">{localError || $networkMachineRuntime.error}</div>{/if}

<style>
  .network-machine {
    height: 54px;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 14px;
    background: linear-gradient(180deg, rgba(16, 23, 38, 0.86) 0%, rgba(7, 11, 20, 0.94) 100%);
    color: #e4edf7;
    border-top: 1px solid rgba(255, 255, 255, 0.12);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
    backdrop-filter: blur(28px) saturate(175%);
    font: 600 11px/1.2 Inter, 'Helvetica Neue', Arial, sans-serif;
  }
  .navigation { display: flex; gap: 4px; }
  .navigation button, .refresh, .dock {
    display: grid;
    place-items: center;
    min-width: 30px;
    height: 30px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
    color: #dce7f4;
    cursor: pointer;
  }
  .navigation button:hover:not(:disabled), .refresh:hover:not(:disabled), .dock:hover {
    background: rgba(255, 255, 255, 0.12);
    border-color: rgba(255, 255, 255, 0.28);
    color: #ffffff;
  }
  .navigation .play {
    min-width: 36px;
    border-color: rgba(52, 211, 153, 0.6);
    background: rgba(52, 211, 153, 0.2);
    color: #ffffff;
  }
  .identity { display: grid; gap: 2px; min-width: 104px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .identity strong { font-size: 10.5px; color: #94a9c4; text-transform: uppercase; letter-spacing: 0.05em; }
  .identity span { color: #34d399; font-size: 11.5px; font-weight: 700; }
  .studio-scrubber-wrap { position: relative; flex: 1; min-width: 140px; height: 18px; display: flex; align-items: center; }
  .studio-beats { position: absolute; left: 6px; right: 6px; top: 0; bottom: 0; pointer-events: none; }
  .s-beat {
    position: absolute; top: 50%; width: 6px; height: 6px; padding: 0; transform: translate(-50%, -50%);
    border-radius: 50%; border: 1px solid rgba(3, 5, 10, 0.85); pointer-events: auto; cursor: pointer; z-index: 3;
  }
  .s-beat.collateral { background: #4ade80; }
  .s-beat.payment { background: #38bdf8; }
  .s-beat.dispute { background: #fbbf24; }
  .s-beat.debt { background: #f87171; }
  .s-beat.setup { background: #cbd5e1; }
  input[type=range] {
    position: relative; z-index: 2; width: 100%; height: 16px; margin: 0; appearance: none; cursor: pointer;
    background: linear-gradient(90deg, #34d399 var(--xln-slider-progress), rgba(255, 255, 255, 0.16) var(--xln-slider-progress)) center / 100% 4px no-repeat;
  }
  input[type=range]::-webkit-slider-thumb {
    appearance: none; width: 13px; height: 13px; border-radius: 50%; background: #ffffff; border: 2px solid #34d399;
    box-shadow: 0 0 10px rgba(52, 211, 153, 0.65);
  }
  .sm-inline { display: flex; align-items: center; gap: 7px; white-space: nowrap; }
  .sm-chip {
    padding: 3px 8px; border-radius: 999px; font: 700 10px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    background: rgba(56, 189, 248, 0.14); border: 1px solid rgba(56, 189, 248, 0.32); color: #7dd3fc;
  }
  .sm-chip.onchain { background: rgba(34, 197, 94, 0.18); border-color: rgba(74, 222, 128, 0.45); color: #86efac; }
  .sm-desc { color: #cbd9e8; font-size: 11.5px; }
  .sm-inline time { color: #7d93ad; font-family: ui-monospace, monospace; font-size: 10.5px; }
  .cue { display: grid; max-width: 280px; overflow: hidden; }
  .cue .mechanic { color: #7d93ad; font-style: italic; font-size: 10.5px; }
  .cue strong, .cue span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cue span { color: #94a9c4; }
  .cue em { margin-left: 5px; font-style: normal; color: #34d399; }
  select {
    appearance: none; -webkit-appearance: none;
    height: 30px; padding: 0 24px 0 10px; border: 1px solid rgba(255, 255, 255, 0.14); border-radius: 999px;
    background: rgba(255, 255, 255, 0.06) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath fill='none' stroke='%2394a9c4' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round' d='M1 1l4 4 4-4'/%3E%3C/svg%3E") right 8px center no-repeat;
    color: #e4edf7; font: inherit; line-height: 28px; cursor: pointer;
  }
  .dock { padding: 0 12px; color: #dbe7f4; }
  .network-error {
    position: absolute; left: 12px; right: 12px; bottom: 60px; z-index: 40; padding: 8px 12px;
    border-radius: 12px; border: 1px solid rgba(248, 113, 113, 0.45); background: rgba(40, 10, 16, 0.92);
    color: #fecaca; font: 11px/1.3 ui-monospace, monospace;
  }
  .present { height: 0; padding: 0; border: 0; gap: 0; }
  .present > * { display: none; }
  @media (max-width: 900px) { .cue, .sm-inline, .identity strong { display: none; } .identity { min-width: auto; } }
</style>
