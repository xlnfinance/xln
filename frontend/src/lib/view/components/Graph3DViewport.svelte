<script lang="ts">
  import Graph3DFpsOverlay from './Graph3DFpsOverlay.svelte';
  import VRControlsHUD from './VRControlsHUD.svelte';
  import RcpanAccountPanel from '../core/RcpanAccountPanel.svelte';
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
      <a class="studio-brand" href="/demo" data-sveltekit-reload title="All protocol demos">xln</a>
      <label class="inline-field">
        <span>Episode</span>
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
      <label class="inline-field">
        <span>Scope</span>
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
      <label class="inline-field">
        <span>Lens</span>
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
      <div class="graph-quick-actions">
        <button type="button" class="qbtn" on:click={toggleBarsMode} title="Toggle bilateral account bar layout">
          {barsMode === 'close' ? 'Δ Centered' : 'Spread'}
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
        <button type="button" class="qbtn accent" on:click={onOpenPresentMode} title="Switch to narrated Story mode">Story ↗</button>
      </div>
      {#if timelineRuntimeId && !presentMode}
        <span
          class="inline-runtime-pill"
          data-testid="network-machine-runtime-highlight"
          style={`--runtime-color:${timelineRuntimeColor || '#34d399'}`}
          title={`${timelineRuntimeId} · h${timelineHeight}${formatTimelineTime(timelineTimestamp) ? ` · ${formatTimelineTime(timelineTimestamp)}` : ''}`}
        >
          <span class="runtime-dot"></span>
          <strong>R#{timelineHeight}</strong>
          {#if desyncCount > 0}<em>{desyncCount} desync</em>{/if}
        </span>
      {:else}
        <span class="projection-status" title="Different runtime states are expected network desynchronization">
          {sourceCount} src · {desyncCount} desync
        </span>
      {/if}
      <span class="sr-only" data-testid="graph-runtime-node-summary">{runtimeNodeLabels.join(' · ')}</span>
    </div>

    {#if projectionError}
      <div class="runtime-status-stack">
        <div class="projection-error" role="alert" data-testid="graph-projection-error">
          {projectionError}
        </div>
      </div>
    {/if}
  </div>

  {#if inspectorOpen}
    <aside class="rcpan-inspector" class:present-inspector={presentMode} data-testid="graph-rcpan-inspector">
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


  {#if scaleRuler && !isVRActive}
    <div class="top-right-glass-cluster" class:shift-left={inspectorOpen && !presentMode}>
      {#if presentMode}
        <div class="observer-lens-pill" data-testid="graph-observer-lens" aria-label="Sovereign observer reference">
          <span class="lens-scope">
            <i class="sync-dot" class:desync={desyncCount > 0}></i>
            {sourceCount > 1 ? `${sourceCount} Runtimes` : 'Merged Net'}{#if desyncCount > 0} · <em>{desyncCount} desync</em>{/if}
          </span>
          <div class="lens-chips" role="group" aria-label="Observer perspective">
            {#each [
              { id: 'timestamp', label: 'Latest' },
              { id: 'hub', label: 'Hub' },
              { id: 'left', label: 'Left' },
              { id: 'right', label: 'Right' },
            ] as lens}
              <button
                type="button"
                class="lens-chip"
                class:active={canonicity === lens.id}
                on:click={() => onCanonicityChange(lens.id as RuntimeGraphCanonicity)}
                title={`View state from ${lens.label} perspective`}
              >{lens.label}</button>
            {/each}
          </div>
        </div>
      {/if}

      <div class="stage-scale-ruler" data-testid="graph-dollar-scale-ruler" aria-label={`Bar scale: ${scaleRuler.label}`}>
        <span class="ruler-caption">{scaleRuler.label}</span>
        <span class="ruler-bar" style={`width:${scaleRuler.widthPx}px`}></span>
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
    top: 12px;
    left: 14px;
    right: 14px;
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
    align-items: center;
    gap: 8px;
    width: fit-content;
    max-width: 100%;
    padding: 7px 12px;
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 18px;
    background: linear-gradient(160deg, rgba(20, 28, 46, 0.72) 0%, rgba(7, 11, 20, 0.82) 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 14px 36px rgba(0, 0, 0, 0.45);
    color: #d6e3f2;
    font: 11px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    backdrop-filter: blur(28px) saturate(175%);
    -webkit-backdrop-filter: blur(28px) saturate(175%);
  }

  .studio-brand {
    padding-right: 4px;
    font: 800 16px/1 Inter, 'Helvetica Neue', Arial, sans-serif;
    letter-spacing: -0.025em;
    color: #ffffff;
    text-decoration: none;
  }

  .inline-field {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .inline-field > span {
    color: #7d93ad;
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .inline-field select {
    appearance: none;
    -webkit-appearance: none;
    height: 26px;
    max-width: 196px;
    border: 1px solid rgba(255, 255, 255, 0.13);
    border-radius: 999px;
    padding: 0 24px 0 10px;
    background: rgba(255, 255, 255, 0.055) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath fill='none' stroke='%2394a9c4' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round' d='M1 1l4 4 4-4'/%3E%3C/svg%3E") right 8px center no-repeat;
    color: #edf4fc;
    font: 600 11px/24px Inter, 'Helvetica Neue', Arial, sans-serif;
    cursor: pointer;
  }

  .inline-runtime-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #dbe7f4;
    white-space: nowrap;
  }

  .inline-runtime-pill strong {
    color: var(--runtime-color);
  }

  .inline-runtime-pill em {
    font-style: normal;
    color: #fbbf24;
  }

  .graph-quick-actions {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
  }

  .qbtn {
    height: 26px;
    padding: 0 10px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.055);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
    color: #e4edf7;
    font: 600 11px/1 Inter, 'Helvetica Neue', Arial, sans-serif;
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
    top: 66px;
    right: 14px;
    bottom: 14px;
    width: min(364px, calc(100% - 28px));
    z-index: 22;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px;
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 20px;
    background: linear-gradient(165deg, rgba(20, 28, 46, 0.74) 0%, rgba(7, 11, 20, 0.84) 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 20px 48px rgba(0, 0, 0, 0.62);
    backdrop-filter: blur(30px) saturate(175%);
    -webkit-backdrop-filter: blur(30px) saturate(175%);
    overflow-y: auto;
    color: #e8eef6;
  }

  .rcpan-inspector.present-inspector {
    top: 58px;
    bottom: 106px;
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

  .projection-status {
    padding: 4px 6px;
    color: #8ba3bd;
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

  .runtime-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--runtime-color); box-shadow: 0 0 10px var(--runtime-color); }

  .top-right-glass-cluster {
    position: absolute;
    top: 14px;
    right: 16px;
    z-index: 24;
    display: flex;
    align-items: center;
    gap: 10px;
    transition: right 180ms ease;
  }

  .graph3d-wrapper:not(.present-mode) .top-right-glass-cluster {
    top: auto;
    bottom: 14px;
    right: 16px;
  }

  .graph3d-wrapper:not(.present-mode) .top-right-glass-cluster.shift-left {
    right: 390px;
  }

  .observer-lens-pill {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px 6px 12px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.15);
    background: linear-gradient(160deg, rgba(20, 28, 46, 0.7) 0%, rgba(7, 11, 20, 0.78) 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2), 0 12px 32px rgba(0, 0, 0, 0.45);
    backdrop-filter: blur(26px) saturate(175%);
    -webkit-backdrop-filter: blur(26px) saturate(175%);
    font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #dbe7f4;
  }

  .lens-scope {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }

  .lens-scope em {
    font-style: normal;
    color: #fbbf24;
  }

  .sync-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #34d399;
    box-shadow: 0 0 8px rgba(52, 211, 153, 0.8);
  }

  .sync-dot.desync {
    background: #fbbf24;
    box-shadow: 0 0 8px rgba(251, 191, 36, 0.85);
  }

  .lens-chips {
    display: flex;
    align-items: center;
    gap: 3px;
    padding: 2px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.05);
  }

  .lens-chip {
    padding: 4px 8px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: #93a8c2;
    font: 600 10.5px/1 Inter, 'Helvetica Neue', Arial, sans-serif;
    cursor: pointer;
    transition: all 130ms ease;
  }

  .lens-chip:hover {
    color: #ffffff;
  }

  .lens-chip.active {
    background: rgba(52, 211, 153, 0.24);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
    color: #ffffff;
  }

  .stage-scale-ruler {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
    padding: 7px 12px 8px;
    border-radius: 14px;
    border: 1px solid rgba(255, 255, 255, 0.15);
    background: linear-gradient(160deg, rgba(20, 28, 46, 0.7) 0%, rgba(7, 11, 20, 0.78) 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2), 0 12px 32px rgba(0, 0, 0, 0.45);
    backdrop-filter: blur(26px) saturate(175%);
    -webkit-backdrop-filter: blur(26px) saturate(175%);
    pointer-events: none;
  }

  .ruler-caption {
    color: #e4eef8;
    font: 700 10.5px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.06em;
    font-variant-numeric: tabular-nums;
  }

  .ruler-bar {
    position: relative;
    display: block;
    height: 1.5px;
    background: #34d399;
    box-shadow: 0 0 8px rgba(52, 211, 153, 0.5);
  }

  .ruler-bar::before,
  .ruler-bar::after {
    content: '';
    position: absolute;
    top: -3px;
    width: 1.5px;
    height: 7px;
    background: #34d399;
  }

  .ruler-bar::before { left: 0; }
  .ruler-bar::after { right: 0; }

  @media (max-width: 640px) {
    .top-left-hud {
      right: 10px;
      left: 10px;
    }

    .runtime-projection-controls {
      border-radius: 16px;
      padding: 8px 10px;
    }

    .runtime-status-stack {
      max-width: none;
    }
  }

  :global(.graph3d-panel canvas) {
    display: block;
    width: 100%;
    height: 100%;
  }
</style>
