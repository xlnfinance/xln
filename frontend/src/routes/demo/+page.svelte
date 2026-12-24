<script lang="ts">
  /**
   * Presenter lobby: six short demonstrations recorded from the real protocol,
   * ordered from a first bilateral payment to an on-chain bank default and FIFO recovery.
   */
  import { onMount } from 'svelte';
  import { DEMO_STORY, demoChapterHref } from '#lib/network3d/timeline/demoStory.ts';
  import { stillHeights } from '#lib/network3d/timeline/moneyPicture.ts';
  import { fetchDemoNetworkTrail, type NetworkTrail } from '#lib/network3d/timeline/networkTimelineSource.ts';
  import { compileNetworkMachine, DEFAULT_NETWORK_MACHINE_CONFIG, presentationNetworkMachine } from '#lib/network3d/networkMachine.ts';

  const STEP_MS_AT_1X = 1_000;

  let stepCounts = $state<Record<string, number>>({});
  let loadErrors = $state<Record<string, string>>({});

  const presentationSteps = (trail: NetworkTrail): number =>
    presentationNetworkMachine(compileNetworkMachine([trail.index], { ...DEFAULT_NETWORK_MACHINE_CONFIG, cues: trail.cues ?? [] }), stillHeights(trail)).steps.length;

  const duration = (steps: number): string => {
    const seconds = Math.round((steps * STEP_MS_AT_1X) / 1_000);
    const minutes = Math.floor(seconds / 60);
    return minutes > 0 ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
  };

  onMount(() => {
    for (const chapter of DEMO_STORY) {
      void fetchDemoNetworkTrail(chapter.trail)
        .then((trail) => { stepCounts = { ...stepCounts, [chapter.trail]: presentationSteps(trail) }; })
        .catch((error: unknown) => {
          loadErrors = { ...loadErrors, [chapter.trail]: error instanceof Error ? error.message : String(error) };
        });
    }
  });
</script>

<svelte:head>
  <title>xln — demos</title>
</svelte:head>

<main class="lobby" data-testid="demo-lobby">
  <header>
    <div class="brand"><span class="logo">xln</span><span class="tag">Banking on a jurisdiction machine, step by step</span></div>
    <h1>Six short demonstrations, recorded from the real protocol.</h1>
    <p class="intro">
      Every frame you will see was produced by the xln runtime settling on an EVM Depository contract on a local test chain,
      with a USDC test token as the settlement asset. Banks hold bilateral accounts backed by collateral, credit limits or both;
      payments move net ownership inside the accounts, and only collateral moves, disputes and net settlements reach the chain.
    </p>
    <div class="hero-actions">
      <a class="start" href={demoChapterHref(DEMO_STORY[0]!.trail)} data-sveltekit-reload data-testid="demo-start-story">
        Start the full story <span aria-hidden="true">→</span>
      </a>
    </div>
  </header>

  <ol class="chapters">
    {#each DEMO_STORY as chapter, index}
      <li>
        <a class="card" href={demoChapterHref(chapter.trail)} data-sveltekit-reload data-testid="demo-card" data-trail={chapter.trail}>
          <span class="part">Part {index + 1}</span>
          <h2>{chapter.title}</h2>
          <p class="see">{chapter.see}</p>
          <span class="meta" data-testid="demo-card-meta">
            {#if loadErrors[chapter.trail]}
              <span class="error" role="alert">{loadErrors[chapter.trail]}</span>
            {:else if stepCounts[chapter.trail] !== undefined}
              {stepCounts[chapter.trail]} steps · {duration(stepCounts[chapter.trail]!)} at 1×
            {:else}
              Loading…
            {/if}
          </span>
          <span class="present">Present <span aria-hidden="true">→</span></span>
        </a>
      </li>
    {/each}
  </ol>

  <footer>
    <span><kbd>→</kbd> next step</span>
    <span><kbd>←</kbd> previous step</span>
    <span><kbd>Space</kbd> play / pause</span>
    <span>At the last step, <kbd>→</kbd> opens the next part</span>
  </footer>
</main>

<style>
  :global(body) { margin: 0; background: #030509; }
  .lobby {
    min-height: 100vh; box-sizing: border-box; padding: 52px clamp(20px, 6vw, 88px) 36px;
    display: flex; flex-direction: column; gap: 34px; color: #e8eef6;
    font-family: Inter, 'Helvetica Neue', Arial, sans-serif;
    background:
      radial-gradient(65% 50% at 15% 0%, rgba(34, 197, 94, 0.11), transparent 62%),
      radial-gradient(60% 45% at 88% 8%, rgba(56, 189, 248, 0.09), transparent 60%),
      radial-gradient(55% 50% at 50% 100%, rgba(239, 68, 68, 0.06), transparent 65%), #03050a;
  }
  header { display: flex; flex-direction: column; gap: 16px; max-width: 900px; }
  .brand { display: flex; align-items: baseline; gap: 14px; }
  .logo { font-size: 28px; font-weight: 800; letter-spacing: -0.02em; color: #ffffff; }
  .tag { color: #94a9c4; font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; }
  h1 { margin: 0; font-size: clamp(28px, 3.2vw, 44px); line-height: 1.12; font-weight: 750; letter-spacing: -0.025em; color: #ffffff; }
  .intro { margin: 0; max-width: 760px; color: #b9c7d8; font-size: 16.5px; line-height: 1.55; }
  .hero-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 4px; }
  .start {
    padding: 13px 24px; border-radius: 999px;
    background: linear-gradient(180deg, #34d399 0%, #10b981 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.42), 0 10px 28px rgba(16, 185, 129, 0.28);
    color: #02180e; font-size: 15.5px; font-weight: 750; text-decoration: none;
  }
  .start:hover { filter: brightness(1.06); }
  .chapters { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 18px; margin: 0; padding: 0; list-style: none; }
  .card {
    height: 100%; box-sizing: border-box; display: flex; flex-direction: column; gap: 10px;
    padding: 22px 22px 20px; border-radius: 20px; border: 1px solid rgba(255, 255, 255, 0.13);
    background: linear-gradient(160deg, rgba(22, 30, 48, 0.62) 0%, rgba(9, 14, 26, 0.72) 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18), 0 18px 40px rgba(0, 0, 0, 0.42);
    backdrop-filter: blur(24px) saturate(165%);
    color: inherit; text-decoration: none; transition: border-color 180ms ease, transform 180ms ease, background 180ms ease;
  }
  .card:hover {
    border-color: rgba(74, 222, 128, 0.48);
    background: linear-gradient(160deg, rgba(28, 40, 62, 0.74) 0%, rgba(12, 19, 34, 0.82) 100%);
    transform: translateY(-3px);
  }
  .part { color: #4ade80; font: 700 12px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.1em; text-transform: uppercase; }
  h2 { margin: 0; font-size: 22px; line-height: 1.25; font-weight: 700; color: #ffffff; }
  .see { margin: 0; flex: 1; color: #b3c2d4; font-size: 15.5px; line-height: 1.5; }
  .meta { color: #7f95ad; font: 600 13px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .error { color: #ff9aae; }
  .present { margin-top: 4px; color: #38e0b8; font-weight: 700; font-size: 15px; }
  footer { margin-top: auto; display: flex; flex-wrap: wrap; gap: 10px 26px; color: #6f86a3; font-size: 14px; }
  kbd {
    display: inline-block; min-width: 18px; margin-right: 4px; padding: 2px 6px;
    border: 1px solid rgba(148, 196, 255, 0.25); border-bottom-width: 2px; border-radius: 5px;
    background: rgba(148, 196, 255, 0.06); color: #c7d6e6;
    font: 600 12px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; text-align: center;
  }
</style>
