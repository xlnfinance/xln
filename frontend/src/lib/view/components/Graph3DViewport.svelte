<script lang="ts">
  import Graph3DFpsOverlay from './Graph3DFpsOverlay.svelte';
  import VRControlsHUD from './VRControlsHUD.svelte';
  import RcpanAccountPanel from '../core/RcpanAccountPanel.svelte';
  import { PAPER_STYLE } from '#lib/network3d/model/graphPalette.ts';
  import type { RuntimeGraphCanonicity } from '#lib/network3d/runtimeGraphProjection.ts';
  import type { RcpanAccountView, TokenLookup } from '#lib/network3d/timeline/presentationStage.ts';
  import type { StageScaleRuler } from '../panels/graph3d/presentation/graph3d-tween';

  export let container: HTMLDivElement;
  export let showFpsOverlay = false;
  export let renderFps = 0;
  export let frameTime = 0;
  export let entityCount = 0;
  export let connectionCount = 0;
  export let particleCount = 0;
  export let barsMode: 'close' | 'spread' = 'close';
  export let isVRActive = false;
  export let tooltip: { visible: boolean; x: number; y: number; content: string } = {
    visible: false, x: 0, y: 0, content: '',
  };
  export let dualTooltip: {
    visible: boolean; x: number; y: number;
    leftContent: string; rightContent: string; leftEntity: string; rightEntity: string;
  } = { visible: false, x: 0, y: 0, leftContent: '', rightContent: '', leftEntity: '', rightEntity: '' };
  export let scaleRuler: StageScaleRuler | null = null;
  /** Lower edge of the part of a presentation that no words cover; the ruler stands on it. */
  export let stageBottom: number | null = null;
  export let runtimeScope = 'merged';
  export let runtimeScopeOptions: Array<{ value: string; label: string }> = [];
  export let canonicity: RuntimeGraphCanonicity = 'timestamp';
  export let sourceCount = 0;
  export let desyncCount = 0;
  export let projectionError = '';
  export let timelineRuntimeId = '';
  export let timelineRuntimeColor = '';
  export let timelineHeight = 0;
  export let timelineTimestamp = 0;
  export let runtimeNodeLabels: string[] = [];
  /** A presentation has its own controls; projection errors still surface here. */
  export let presentMode = false;
  /** The presenter opened Details: the scale of the model belongs to them. */
  export let detailsOpen = false;
  export let inspectorOpen = false;
  export let inspectorTitle = '';
  export let inspectorReserves = '';
  export let inspectorAccounts: readonly RcpanAccountView[] = [];
  export let totalRcpanCount = 0;
  export let inspectorTokenOf: TokenLookup | null = null;
  export let canOpenSelectedWallet = false;
  export let activeDemoTrail = '';
  export let demoTrailOptions: Array<{ value: string; label: string }> = [];
  export let onRuntimeScopeChange: (scope: string) => void = () => {};
  export let onCanonicityChange: (policy: RuntimeGraphCanonicity) => void = () => {};
  export let onOpenSelectedWallet: () => void = () => {};
  export let onCloseInspector: () => void = () => {};
  export let onToggleAllRcpan: () => void = () => {};
  export let onFitCamera: () => void = () => {};
  export let onLoadDemoTrail: (slug: string) => void = () => {};
  export let onOpenPresentMode: () => void = () => {};
  export let toggleBarsMode: () => void = () => {};
  export let handleVrPaymentClick: () => void = () => {};
  export let handleVrAutoRotateClick: () => void = () => {};
  export let exitVR: () => void = () => {};

  const formatTimelineTime = (ts: number): string => {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    return ts < 1_000_000_000_000 ? `t+${ts}ms` : new Date(ts).toISOString();
  };
  const clampLeft = (x: number, width: number): number => {
    if (typeof window === 'undefined') return x;
    return Math.max(12, Math.min(x + 14, window.innerWidth - width - 16));
  };
  const clampTop = (y: number, height: number): number => {
    if (typeof window === 'undefined') return y;
    return Math.max(12, Math.min(y + 14, window.innerHeight - height - 16));
  };
</script>

<div class="graph3d-wrapper" class:present-mode={presentMode} style={PAPER_STYLE}>
  <div bind:this={container} class="graph3d-panel"></div>

  <div class="top-left-hud">
    {#if !presentMode}
      <div class="controls" data-testid="graph-runtime-projection-controls">
        <a class="brand" href="/demo" data-sveltekit-reload title="All protocol demos">xln</a>
        <label>
          Episode
          <select
            value={activeDemoTrail}
            aria-label="Load recorded protocol demo"
            on:change={(event) => onLoadDemoTrail(event.currentTarget.value)}
          >
            <option value="">Live Runtime</option>
            {#each demoTrailOptions as demo}
              <option value={demo.value}>{demo.label}</option>
            {/each}
          </select>
        </label>
        <label>
          Scope
          <select
            value={runtimeScope}
            aria-label="Graph runtime view"
            on:change={(event) => onRuntimeScopeChange(event.currentTarget.value)}
          >
            {#each runtimeScopeOptions as option}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
        <label>
          Lens
          <select
            value={canonicity}
            aria-label="Merged graph reference policy"
            on:change={(event) => onCanonicityChange(event.currentTarget.value as RuntimeGraphCanonicity)}
          >
            <option value="timestamp">Latest</option>
            <option value="height">Height</option>
            <option value="left">Left</option>
            <option value="right">Right</option>
            <option value="hub">Hub</option>
          </select>
        </label>
        <button type="button" on:click={toggleBarsMode} title="Toggle bilateral account bar layout">
          {barsMode === 'close' ? 'Δ Centered' : 'Spread'}
        </button>
        <button type="button" class:active={inspectorOpen} on:click={onToggleAllRcpan} title="Inspect all RCPAN account fields">
          RCPAN{totalRcpanCount > 0 ? ` (${totalRcpanCount})` : ''}
        </button>
        <button type="button" on:click={onFitCamera} title="Fit camera to graph">Fit</button>
        <button type="button" on:click={onOpenPresentMode} title="Switch to narrated Story mode">Story ↗</button>
        {#if timelineRuntimeId}
          <span
            class="runtime"
            data-testid="network-machine-runtime-highlight"
            title={`${timelineRuntimeId} · h${timelineHeight}${formatTimelineTime(timelineTimestamp) ? ` · ${formatTimelineTime(timelineTimestamp)}` : ''}`}
          >
            <i style={`background:${timelineRuntimeColor}`}></i>
            R#{timelineHeight}{desyncCount > 0 ? ` · ${desyncCount} desync` : ''}
          </span>
        {:else}
          <span class="runtime" title="Different runtime states are expected network desynchronization">
            {sourceCount} src · {desyncCount} desync
          </span>
        {/if}
        <span class="sr-only" data-testid="graph-runtime-node-summary">{runtimeNodeLabels.join(' · ')}</span>
      </div>
    {/if}
    {#if projectionError}<div class="projection-error" role="alert" data-testid="graph-projection-error">{projectionError}</div>{/if}
  </div>

  {#if inspectorOpen}
    <aside class="inspector" data-testid="graph-rcpan-inspector">
      <header>
        <strong>{inspectorTitle}</strong>
        {#if canOpenSelectedWallet}<button type="button" on:click={onOpenSelectedWallet}>Wallet ↗</button>{/if}
        <button type="button" on:click={onCloseInspector} aria-label="Close inspector">×</button>
      </header>
      {#if inspectorReserves}
        <p>On-chain reserves</p>
        <pre>{inspectorReserves}</pre>
      {/if}
      {#if inspectorTokenOf && inspectorAccounts.length > 0}
        <RcpanAccountPanel accounts={inspectorAccounts} tokenOf={inspectorTokenOf} compactTabs={false} />
      {:else if !inspectorReserves}
        <p>Click an account or a bank to see every field of it.</p>
      {/if}
    </aside>
  {/if}

  {#if tooltip.visible}
    <div
      class="graph-tooltip"
      data-testid="graph-entity-tooltip"
      style={`left:${clampLeft(tooltip.x, 300)}px; top:${clampTop(tooltip.y, 120)}px`}
    >{tooltip.content}</div>
  {/if}

  {#if dualTooltip.visible}
    <div
      class="graph-tooltip dual"
      data-testid="graph-account-tooltip"
      style={`left:${clampLeft(dualTooltip.x, 460)}px; top:${clampTop(dualTooltip.y, 160)}px`}
    >
      <div><strong>{dualTooltip.leftEntity}</strong><pre>{dualTooltip.leftContent}</pre></div>
      <div><strong>{dualTooltip.rightEntity}</strong><pre>{dualTooltip.rightContent}</pre></div>
    </div>
  {/if}

  {#if scaleRuler && !isVRActive && (!presentMode || detailsOpen)}
    <div
      class="scale-ruler" class:beside-inspector={inspectorOpen} style={stageBottom === null ? '' : `top:${stageBottom - 42}px`}
      data-testid="graph-dollar-scale-ruler" aria-label={`Bar scale: ${scaleRuler.label}`}
    >
      {scaleRuler.label}<span style={`width:${scaleRuler.widthPx}px`}></span>
    </div>
  {/if}

  {#if showFpsOverlay}
    <Graph3DFpsOverlay {renderFps} {frameTime} {entityCount} {connectionCount} {particleCount} {barsMode} onToggleBars={toggleBarsMode} />
  {/if}

  <VRControlsHUD
    {isVRActive}
    {entityCount}
    currentFPS={renderFps}
    onPaymentClick={handleVrPaymentClick}
    onAutoRotateClick={handleVrAutoRotateClick}
    onExitVR={exitVR}
  />
</div>

<style>
  .graph3d-wrapper {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--paper);
    color: var(--ink);
    font: 500 13px/1.35 Inter, 'Helvetica Neue', Arial, sans-serif;
  }
  .graph3d-panel { position: absolute; inset: 0; }
  :global(.graph3d-panel canvas) { display: block; width: 100%; height: 100%; }

  .top-left-hud { position: absolute; z-index: 13; top: 10px; left: 12px; right: 12px; display: grid; justify-items: start; gap: 6px; pointer-events: none; }
  .controls {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 10px;
    border: 1px solid var(--rail); border-radius: 8px; background: var(--model); pointer-events: auto;
  }
  .brand { color: inherit; font-size: 16px; font-weight: 750; text-decoration: none; }
  label { display: inline-flex; align-items: center; gap: 5px; color: var(--quiet); }
  select, button { height: 28px; padding: 0 8px; border: 1px solid var(--rail); border-radius: 6px; background: var(--model); color: var(--ink); font: inherit; cursor: pointer; }
  select { max-width: 196px; }
  button:hover, select:hover { border-color: var(--ink); }
  button.active { border-color: var(--ink); background: var(--ink); color: var(--model); }
  .runtime { display: inline-flex; align-items: center; gap: 6px; color: var(--quiet); white-space: nowrap; }
  .runtime i { width: 9px; height: 9px; border-radius: 50%; }
  .projection-error {
    max-width: min(560px, 100%); padding: 9px 11px; border: 1px solid var(--debt); border-radius: 6px; background: var(--model);
    color: var(--debtText); overflow-wrap: anywhere; pointer-events: auto;
  }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

  .inspector {
    position: absolute; z-index: 26; top: 64px; right: 12px; box-sizing: border-box; width: min(380px, calc(100% - 24px)); max-height: calc(100% - 78px);
    padding: 14px 16px; overflow-y: auto; border: 1px solid var(--rail); border-radius: 8px; background: var(--model);
  }
  .present-mode .inspector { max-height: calc(100% - 250px); }
  .inspector header { display: flex; align-items: center; gap: 6px; margin-bottom: 10px; font-size: 16px; }
  .inspector header strong { margin-right: auto; }
  .inspector p { margin: 0 0 4px; }
  .inspector pre { margin: 0 0 14px; font: inherit; font-variant-numeric: tabular-nums; white-space: pre-wrap; }

  .graph-tooltip {
    position: fixed; z-index: 40; max-width: 300px; padding: 8px 10px; border-radius: 6px; background: var(--ink); color: var(--model);
    font-variant-numeric: tabular-nums; white-space: pre; pointer-events: none;
  }
  .graph-tooltip.dual { display: flex; gap: 14px; max-width: min(460px, calc(100vw - 24px)); }
  .graph-tooltip pre { margin: 0; font: inherit; }

  .scale-ruler { position: absolute; z-index: 12; right: 16px; bottom: 14px; display: grid; justify-items: end; gap: 5px; pointer-events: none; }
  .scale-ruler.beside-inspector { right: 404px; }
  .present-mode .scale-ruler { right: auto; bottom: auto; left: 28px; justify-items: start; }
  .scale-ruler span { height: 6px; border: solid var(--ink); border-width: 0 1px 1px; }

  @media (max-width: 700px) {
    .present-mode .scale-ruler { left: 16px; }
    .inspector { top: 52px; }
  }
</style>
