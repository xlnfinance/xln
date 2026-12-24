<script lang="ts">
  /** A hub is the middle of many Accounts. Yours comes from the left, where the drawing leaves the place free. */
  let { silent }: { silent: number } = $props();
  const OTHERS = Array.from({ length: 11 }, (_, index) => {
    const angle = Math.PI + ((index + 1) * 2 * Math.PI) / 12;
    return { x: Math.cos(angle), y: Math.sin(angle) };
  });
</script>

<svg viewBox="-36 -36 72 72" aria-hidden="true">
  <g opacity={1 - 0.55 * silent}>
    {#each OTHERS as other}
      <path d="M{other.x * 9} {other.y * 9}L{other.x * 28} {other.y * 28}" />
      <circle cx={other.x * 31} cy={other.y * 31} r="3" />
    {/each}
  </g>
  <path class="yours" d="M-36 0H-9" opacity={1 - 0.7 * silent} />
  <circle class="hub" r="9" />
  <circle class="lit" r="9" opacity={1 - silent} />
</svg>

<style>
  svg {
    display: block;
    width: 100%;
    fill: none;
    stroke: var(--ink-3);
  }

  .yours,
  .hub {
    stroke: var(--display);
    stroke-width: 1.5;
  }

  .hub {
    fill: var(--bg);
  }

  .lit {
    fill: var(--display);
    stroke: none;
  }
</style>
