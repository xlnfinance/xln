<script lang="ts">
  /** A signature of one of the two sides, drawn by hand. */
  let { of }: { of: 'you' | 'hub' } = $props();
  const STROKES = {
    you: 'M6 30C10 12 20 3 22 9C24 17 9 41 13 41C20 41 29 18 34 18C39 18 29 33 35 33C41 33 45 18 49 19C53 21 45 34 52 32C60 29 63 13 71 7C76 4 68 27 72 32C76 37 92 24 114 27',
    hub: 'M10 7C12 17 10 29 6 38M7 25C14 21 21 20 27 20M30 5C30 17 26 29 25 37M27 29C31 25 36 22 38 24C40 28 34 36 40 36C46 35 50 28 53 24C52 30 51 36 56 35C63 32 71 15 71 6C70 0 65 12 63 34C66 26 74 22 77 26C79 32 71 38 64 34C73 40 88 29 112 31',
  } as const;
</script>

<svg viewBox="0 0 120 44" aria-hidden="true"><path d={STROKES[of]} /></svg>

<style>
  svg {
    display: block;
    width: 100%;
    overflow: visible;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
</style>
