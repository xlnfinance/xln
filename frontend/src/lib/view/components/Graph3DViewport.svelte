<script lang="ts">
  import Graph3DFpsOverlay from './Graph3DFpsOverlay.svelte';
  import VRControlsHUD from './VRControlsHUD.svelte';
  import RcpanAccountPanel from '../core/RcpanAccountPanel.svelte';
  import type { RuntimeGraphCanonicity } from '#lib/network3d/runtimeGraphProjection.ts';
  import type { RcpanAccountView, TokenLookup } from '#lib/network3d/timeline/presentationStage.ts';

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
  /** Presentation hides operator chrome; projection errors still surface. */
  export let presentMode = false;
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

  const compactId = (value: string): string => (value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-5)}` : value);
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

<div class="graph3d-wrapper" class:present-mode={presentMode}>
  <div bind:this={container} class="graph3d-panel"></div>

  <div class="top-left-hud">
  <div class="runtime-projection-controls" data-testid="graph-runtime-projection-controls">
    <label>
      <span>View</span>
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
      <span>Reference</span>
      <select
        value={canonicity}
        aria-label="Merged graph reference policy"
        on:change={(event) => onCanonicityChange(event.currentTarget.value as RuntimeGraphCanonicity)}
      >
        <option value="timestamp">Latest timestamp</option>
        <option value="height">Highest height</option>
        <option value="left">Left entity</option>
        <option value="right">Right entity</option>
        <option value="hub">Hub view</option>
      </select>
    </label>
    <label>
      <span>Demo</span>
      <select
        value={activeDemoTrail}
        aria-label="Load recorded protocol demo"
        on:change={(event) => onLoadDemoTrail(event.currentTarget.value)}
      >
        <option value="">Live / Architect</option>
        {#each demoTrailOptions as demo}
          <option value={demo.value}>{demo.label}</option>
        {/each}
      </select>
    </label>
    <div class="graph-quick-actions">
      <button type="button" class="qbtn" on:click={toggleBarsMode} title="Toggle bilateral account bar layout">
        Bars: {barsMode === 'close' ? 'Centered Δ' : 'Spread'}
      </button>
      <button
        type="button"
        class="qbtn"
        class:active={inspectorOpen}
        on:click={onToggleAllRcpan}
        title="Inspect all RCPAN account fields"
      >
        RCPAN{totalRcpanCount > 0 ? ` (${totalRcpanCount})` : ''}
      </button>
      <button type="button" class="qbtn" on:click={onFitCamera} title="Fit camera to graph">Fit</button>
      <button type="button" class="qbtn accent" on:click={onOpenPresentMode} title="Open fullscreen OLED presentation">Present ↗</button>
    </div>
    <span class="projection-status" title="Different runtime states are expected network desynchronization">
      {sourceCount} source{sourceCount === 1 ? '' : 's'} · {desyncCount} desync
    </span>
    <span class="sr-only" data-testid="graph-runtime-node-summary">{runtimeNodeLabels.join(' · ')}</span>
  </div>

  {#if projectionError || (timelineRuntimeId && !presentMode)}
    <div class="runtime-status-stack">
      {#if projectionError}
        <div class="projection-error" role="alert" data-testid="graph-projection-error">
          {projectionError}
        </div>
      {/if}
      {#if timelineRuntimeId && !presentMode}
        <div
          class="timeline-runtime-highlight"
          data-testid="network-machine-runtime-highlight"
          style={`--runtime-color:${timelineRuntimeColor}`}
        >
          <span class="runtime-dot"></span>
          <strong title={timelineRuntimeId}>{compactId(timelineRuntimeId)}</strong>
          <span>h{timelineHeight}</span>
          {#if formatTimelineTime(timelineTimestamp)}<time>{formatTimelineTime(timelineTimestamp)}</time>{/if}
        </div>
      {/if}
    </div>
  {/if}
  </div>

  {#if inspectorOpen && !presentMode}
    <aside class="rcpan-inspector" data-testid="graph-rcpan-inspector">
      <header class="inspector-head">
        <strong>{inspectorTitle}</strong>
        <div class="inspector-actions">
          {#if canOpenSelectedWallet}
            <button type="button" class="qbtn accent" on:click={onOpenSelectedWallet}>Wallet ↗</button>
          {/if}
          <button type="button" class="close-inspector" on:click={onCloseInspector} aria-label="Close inspector">×</button>
        </div>
      </header>
      {#if inspectorReserves}
        <div class="inspector-reserves">
          <span>On-chain reserves</span>
          <pre>{inspectorReserves}</pre>
        </div>
      {/if}
      {#if inspectorTokenOf && inspectorAccounts.length > 0}
        <RcpanAccountPanel accounts={inspectorAccounts} tokenOf={inspectorTokenOf} compactTabs={false} />
      {:else if !inspectorReserves}
        <p class="inspector-empty">Click any 3D account cylinder or bank sphere to inspect live RCPAN fields.</p>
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
      <div class="dual-side">
        <strong>{dualTooltip.leftEntity}</strong>
        <pre>{dualTooltip.leftContent}</pre>
      </div>
      <div class="dual-side">
        <strong>{dualTooltip.rightEntity}</strong>
        <pre>{dualTooltip.rightContent}</pre>
      </div>
    </div>
  {/if}


  {#if showFpsOverlay}
    <Graph3DFpsOverlay
      {renderFps}
      {frameTime}
      {entityCount}
      {connectionCount}
      {particleCount}
      {barsMode}
      onToggleBars={toggleBarsMode}
    />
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
  .graph3d-wrapper.present-mode .runtime-projection-controls {
    display: none;
  }

  .graph3d-wrapper {
    width: 100%;
    height: 100%;
    position: relative;
    overflow: hidden;
    background: #000;
  }

  .graph3d-panel {
    width: 100%;
    height: 100%;
    position: absolute;
    top: 0;
    left: 0;
  }

  .top-left-hud {
    position: absolute;
    top: 10px;
    left: 10px;
    right: 52px;
    z-index: 13;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    pointer-events: none;
  }

  .runtime-projection-controls {
    pointer-events: auto;
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: 8px;
    width: fit-content;
    max-width: 100%;
    padding: 7px 9px;
    border: 1px solid rgba(148, 196, 255, 0.16);
    border-radius: 9px;
    background: rgba(4, 8, 15, 0.9);
    color: #c9d7e5;
    font: 11px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    backdrop-filter: blur(12px);
  }

  .graph-quick-actions {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
  }

  .qbtn {
    height: 25px;
    padding: 0 8px;
    border: 1px solid rgba(148, 196, 255, 0.18);
    border-radius: 5px;
    background: rgba(15, 23, 38, 0.9);
    color: #dbe7f4;
    font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    cursor: pointer;
    white-space: nowrap;
  }

  .qbtn:hover {
    border-color: rgba(148, 196, 255, 0.42);
    color: #ffffff;
  }

  .qbtn.active,
  .qbtn.accent {
    border-color: rgba(56, 224, 184, 0.48);
    background: rgba(56, 224, 184, 0.14);
    color: #6ee7b7;
  }

  .rcpan-inspector {
    position: absolute;
    top: 64px;
    right: 12px;
    bottom: 12px;
    width: min(360px, calc(100% - 24px));
    z-index: 22;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border: 1px solid rgba(148, 196, 255, 0.18);
    border-radius: 10px;
    background: rgba(4, 8, 15, 0.94);
    box-shadow: 0 14px 40px rgba(0, 0, 0, 0.65);
    backdrop-filter: blur(14px);
    overflow-y: auto;
    color: #e8eef6;
  }

  .inspector-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-bottom: 8px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    font: 700 13px/1.2 Inter, 'Helvetica Neue', Arial, sans-serif;
  }

  .inspector-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .close-inspector {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.04);
    color: #9fb3c8;
    font-size: 15px;
    cursor: pointer;
  }

  .close-inspector:hover {
    color: #ffffff;
    border-color: rgba(255, 255, 255, 0.3);
  }

  .inspector-reserves {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.025);
    font: 600 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .inspector-reserves span {
    color: #7e95ad;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    font-size: 10px;
  }

  .inspector-reserves pre {
    margin: 0;
    color: #dbe7f4;
    font: inherit;
    white-space: pre-wrap;
  }

  .inspector-empty {
    margin: 4px 0;
    color: #8ba0b8;
    font: 12px/1.5 Inter, 'Helvetica Neue', Arial, sans-serif;
  }

  .runtime-projection-controls label {
    display: grid;
    gap: 4px;
  }

  .runtime-projection-controls label > span {
    color: #6f8498;
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .runtime-projection-controls select {
    min-width: 132px;
    border: 1px solid #23384a;
    border-radius: 5px;
    padding: 5px 24px 5px 7px;
    background: #09131d;
    color: #e2edf5;
    font: inherit;
  }

  .projection-status {
    padding: 6px 4px;
    color: #7da1ba;
    white-space: nowrap;
  }

  .runtime-status-stack {
    pointer-events: auto;
    display: grid;
    gap: 6px;
    max-width: min(560px, 100%);
  }

  .projection-error {
    padding: 9px 11px;
    border: 1px solid rgba(255, 91, 113, 0.55);
    border-radius: 7px;
    background: rgba(40, 8, 14, 0.94);
    box-shadow: 0 8px 30px rgba(0, 0, 0, 0.35);
    color: #ffb8c2;
    font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
    overflow-wrap: anywhere;
    backdrop-filter: blur(10px);
  }

  .sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }

  .graph-tooltip {
    position: fixed;
    z-index: 40;
    max-width: 300px;
    padding: 8px 10px;
    border: 1px solid rgba(105, 210, 255, 0.28);
    border-radius: 7px;
    background: rgba(4, 8, 15, 0.96);
    box-shadow: 0 10px 32px rgba(0, 0, 0, 0.55);
    color: #d7e7f3;
    font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
    white-space: pre;
    pointer-events: none;
    backdrop-filter: blur(10px);
  }

  .graph-tooltip.dual {
    display: flex;
    gap: 14px;
    max-width: min(460px, calc(100vw - 24px));
    white-space: normal;
  }

  .dual-side {
    display: grid;
    gap: 4px;
    min-width: 0;
  }

  .dual-side strong {
    color: #7dd3fc;
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .dual-side pre {
    margin: 0;
    font: inherit;
    white-space: pre;
  }

  .timeline-runtime-highlight {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 7px 9px;
    border: 1px solid color-mix(in srgb, var(--runtime-color) 65%, transparent);
    border-radius: 7px;
    background: rgba(5, 10, 16, 0.88);
    color: #c9d7e5;
    font: 11px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .timeline-runtime-highlight strong { color: var(--runtime-color); }
  .timeline-runtime-highlight time { color: #738b9f; }
  .runtime-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--runtime-color); box-shadow: 0 0 12px var(--runtime-color); }

  @media (max-width: 640px) {
    .top-left-hud {
      right: 10px;
      left: 10px;
    }

    .runtime-projection-controls {
      align-items: stretch;
      flex-wrap: wrap;
    }

    .runtime-projection-controls label {
      flex: 1 1 130px;
    }

    .runtime-projection-controls select {
      width: 100%;
      min-width: 0;
    }

    .runtime-status-stack {
      max-width: none;
    }

    .timeline-runtime-highlight time {
      display: none;
    }
  }

  :global(.graph3d-panel canvas) {
    display: block;
    width: 100%;
    height: 100%;
  }
</style>
