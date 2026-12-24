<script lang="ts">
  export let renderFps = 0;
  export let frameTime = 0;
  export let entityCount = 0;
  export let connectionCount = 0;
  export let particleCount = 0;
  export let barsMode: 'close' | 'spread' = 'close';
  export let onToggleBars: () => void = () => {};
</script>

<div class="fps-overlay">
  <div
    class="fps-stat"
    class:fps-bad={renderFps < 30}
  >
    <span class="fps-label">Render FPS</span>
    <span class="fps-value">{renderFps.toFixed(1)}</span>
  </div>
  <div class="fps-stat-secondary">
    <span>{frameTime.toFixed(2)}ms/frame</span>
  </div>

  <div class="stats-divider"></div>

  <div class="network-stat">
    <span class="stat-label">Entities</span>
    <span class="stat-value">{entityCount}</span>
  </div>

  <div class="network-stat">
    <span class="stat-label">Connections</span>
    <span class="stat-value">{connectionCount}</span>
  </div>

  <div class="network-stat" title="Pieces moving right now">
    <span class="stat-label">Particles</span>
    <span class="stat-value">{particleCount}</span>
  </div>

  <button
    class="bars-mode-toggle"
    on:click={onToggleBars}
    title="Toggle bars positioning: {barsMode === 'close' ? 'Center (close)' : 'Sides (spread)'}"
  >
    Bars: {barsMode === 'close' ? '⬌ Center' : '↔ Sides'}
  </button>
</div>

<style>
  .fps-overlay {
    position: absolute;
    top: 12px;
    right: 12px;
    z-index: 100;
    min-width: 150px;
    padding: 8px 12px;
    border: 1px solid var(--rail);
    border-radius: 6px;
    background: var(--model);
    color: var(--quiet);
    font-size: 13px;
    font-variant-numeric: tabular-nums;
    pointer-events: none;
  }

  .fps-stat, .network-stat { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
  .fps-value, .stat-value { color: var(--ink); font-weight: 600; }
  .fps-bad .fps-value { color: var(--debtText); }
  .fps-stat-secondary { text-align: right; }
  .stats-divider { height: 1px; margin: 8px 0; background: var(--rail); }
</style>
