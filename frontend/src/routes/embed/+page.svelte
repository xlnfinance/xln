<script lang="ts">
  /**
   * Embed Route — the full workspace, embeddable.
   *
   * `?scenario=<key>` replays a scenario as a network: it runs in this browser, and the
   * NetworkMachine scrubs its frames with a caption per step. No wallet, no connected
   * runtime, nothing to set up — which is what makes it embeddable.
   *
   *   /embed?scenario=ahb            run and show, paused on the first frame
   *   /embed?scenario=ahb&autoplay=1 play it
   *   /embed?scenario=ahb&speed=2    playback speed
   *   /embed?trail=ahb               replay the shipped trail /demo-trails/ahb.json offline
   *   /embed#trail=<encoded>         replay a recorded trail — no runtime, no scenario run
   *   ...&present=1                  presentation mode: graph-dominant, narration card, keys
   *
   * The hash form is what makes a demo portable: it never reaches a server, and it carries
   * the frames themselves, so the same URL renders the same network anywhere.
   */

  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import View from '#lib/view/View.svelte';
  import { settingsOperations } from '#lib/stores/settingsStore.ts';
  import { networkMachineRuntimeOperations } from '#lib/stores/network/networkMachineRuntimeStore.ts';
  import { networkMachineDemo, networkMachinePresentation } from '#lib/stores/network/networkMachineDemoStore.ts';
  import { decodeNetworkTrailFromHash, fetchDemoNetworkTrail } from '#lib/network3d/timeline/networkTimelineSource.ts';
  import { getXLN } from '#lib/stores/bootstrap/xlnRuntimeLoader.ts';
  import { demoChapterHref, demoChapterPosition } from '#lib/network3d/timeline/demoStory.ts';
  import { isUnknownRecord } from '#lib/utils/boundary/index.ts';

  let embedMode = true;
  let scenarioError = $state('');
  let isCompact = $state(false);

  let scenario = $derived(page.url.searchParams.get('scenario')?.trim() ?? '');
  let trailName = $derived(page.url.searchParams.get('trail')?.trim() ?? '');
  let encodedHashTrail = $derived(new URLSearchParams(page.url.hash.replace(/^#/, '')).get('trail')?.trim() ?? '');
  let autoplay = $derived(page.url.searchParams.get('autoplay') === '1');
  let speed = $derived(Number(page.url.searchParams.get('speed') || 1) || 1);
  // Unified canonical 3D player: any demo/scenario/trail opens the Liquid Glass stage unless ?present=0 is explicit.
  let presentMode = $derived(
    page.url.searchParams.get('present') === '0'
      ? false
      : page.url.searchParams.get('present') === '1' || Boolean(scenario || trailName || encodedHashTrail),
  );
  let demoTitle = $derived(scenario || trailName);

  const trailFromHash = (hash: string): string =>
    new URLSearchParams(hash.replace(/^#/, '')).get('trail')?.trim() ?? '';

  onMount(() => {
    settingsOperations.initialize();
    const fail = (error: unknown): void => {
      scenarioError = error instanceof Error ? error.message : String(error || 'demo failed');
    };
    const encodedTrail = trailFromHash(page.url.hash);

    const compactInit = page.url.searchParams.get('compact') === '1';
    isCompact = compactInit;

    const applyPresentationForTrail = (slug: string, compactFlag: boolean): void => {
      const pos = presentMode && slug ? demoChapterPosition(slug) : null;
      networkMachinePresentation.set(
        !presentMode
          ? null
          : pos
            ? {
                title: pos.chapter.title,
                narrationCollapsed: compactFlag,
                chapter: {
                  index: pos.index,
                  count: pos.count,
                  next: pos.next ? { title: pos.next.title, href: demoChapterHref(pos.next.trail) } : null,
                },
              }
            : { title: slug || demoTitle, narrationCollapsed: compactFlag },
      );
    };

    const handleHostMessage = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return;
      const data: unknown = event.data;
      if (!isUnknownRecord(data)) return;
      const rec = data;
      if (rec['type'] === 'xln:embed-mode' && typeof rec['compact'] === 'boolean') {
        const nextCompact = rec['compact'];
        isCompact = nextCompact;
        networkMachinePresentation.update((cur) =>
          cur ? { ...cur, narrationCollapsed: nextCompact } : cur,
        );
      } else if (rec['type'] === 'xln:load-trail' && typeof rec['trail'] === 'string') {
        const nextTrail = rec['trail'].trim();
        if (!nextTrail) return;
        const shouldPlay = rec['autoplay'] === true;
        const nextCompact = typeof rec['compact'] === 'boolean' ? rec['compact'] : isCompact;
        isCompact = nextCompact;
        networkMachineDemo.set({ autoplay: shouldPlay, speed });
        applyPresentationForTrail(nextTrail, nextCompact);
        void fetchDemoNetworkTrail(nextTrail)
          .then((trail) => networkMachineRuntimeOperations.loadTrail(trail))
          .catch(fail);
      }
    };
    window.addEventListener('message', handleHostMessage);

    if (!scenario && !trailName && !encodedTrail) {
      return () => window.removeEventListener('message', handleHostMessage);
    }

    // The Time Machine is the narration in a demo, so it must be visible.
    settingsOperations.setShowTimeMachine(true);
    networkMachineDemo.set({ autoplay, speed });

    // A story chapter is named by the story and offers the next chapter at its last step.
    const position = presentMode && trailName ? demoChapterPosition(trailName) : null;
    applyPresentationForTrail(trailName, compactInit);

    // Outside the story the catalog names the scenario; an unknown trail keeps its slug.
    if (presentMode && !position) {
      void getXLN()
        .then((xln) => {
          const name = xln.getScenario(demoTitle)?.name;
          if (name) networkMachinePresentation.set({ title: name });
        })
        .catch(fail);
    }

    // A recorded trail wins: it is exact, and it does not need a runtime to replay.
    if (encodedTrail) {
      void decodeNetworkTrailFromHash(encodedTrail)
        .then((trail) => networkMachineRuntimeOperations.loadTrail(trail))
        .catch(fail);
      return;
    }
    if (trailName) {
      void fetchDemoNetworkTrail(trailName)
        .then((trail) => networkMachineRuntimeOperations.loadTrail(trail))
        .catch(fail);
      return;
    }
    void networkMachineRuntimeOperations.loadScenario(scenario).catch(fail);
    return () => window.removeEventListener('message', handleHostMessage);
  });
</script>

<svelte:head>
  <title>xln — {demoTitle ? `${demoTitle} scenario` : 'Embedded Workspace'}</title>
</svelte:head>

{#if scenarioError}
  <div class="scenario-error" role="alert" data-testid="embed-scenario-error">{scenarioError}</div>
{/if}

<div class="embed-host" class:compact-embed={isCompact}>
  <View
    layout="default"
    networkMode="simnet"
    {embedMode}
    {presentMode}
  />
</div>

<style>
  :global(body) {
    margin: 0;
  }

  /* Hide mode toggle in embed */
  :global(.mode-toggle) {
    display: none !important;
  }

  .embed-host.compact-embed :global([data-testid='presentation-collapsed-pill']),
  .embed-host.compact-embed :global(.top-left-hud),
  .embed-host.compact-embed :global(.depository-ledger),
  .embed-host.compact-embed :global(.scale-ruler),
  .embed-host.compact-embed :global(.top-right-hud) {
    display: none !important;
  }

  .scenario-error {
    position: fixed;
    top: 12px;
    left: 12px;
    right: 12px;
    z-index: 90;
    padding: 9px 11px;
    border: 1px solid rgba(255, 91, 113, 0.55);
    border-radius: 7px;
    background: rgba(40, 8, 14, 0.94);
    color: #ffb8c2;
    font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
  }
</style>
