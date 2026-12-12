<script lang="ts">
  import { onMount } from 'svelte';
  import { DEMO_STORY } from '#lib/network3d/timeline/demoStory.ts';
  import { isUnknownRecord } from '#lib/utils/boundary/index.ts';

  interface Props {
    docId: string;
  }

  let { docId }: Props = $props();

  type StageMode = 'pill' | 'dock' | 'studio';

  const DEFAULT_TRAIL_BY_DOC: Readonly<Record<string, string>> = {
    readme: 'ahb',
    intro: 'ahb',
    'core/uft': 'bank-default',
    'core/jea-machines': 'settle',
    'core/invariant': 'dispute-lifecycle',
    'core/clauses-and-books': 'swap',
    'core/rjea-architecture': 'lock-ahb',
    'architecture/contracts': 'settle',
    'implementation/payment-spec': 'lock-ahb',
    'hashladder-registry-spec': 'swap',
    rebalance: 'settle',
    lend: 'bank-default',
    'recovery-watchtower-protocol': 'dispute-lifecycle',
    'watchtower-services': 'dispute-lifecycle',
  };

  const SHORT_EPISODE_NAMES: Readonly<Record<string, string>> = {
    ahb: 'Hub Payments',
    'lock-ahb': 'Multi-Hop HTLC',
    swap: 'Dealer FX Swap',
    settle: 'Net Settlement',
    'dispute-lifecycle': 'Unilateral Exit',
    'bank-default': 'Bank Default',
  };

  function formatEpisodeLabel(trail: string, chapterTitle?: string): string {
    const idx = DEMO_STORY.findIndex((c) => c.trail === trail);
    const num = String((idx >= 0 ? idx : 0) + 1).padStart(2, '0');
    const shortName = SHORT_EPISODE_NAMES[trail] ?? chapterTitle ?? trail;
    return `${num} · ${shortName}`;
  }

  let mode = $state<StageMode>('pill');
  let activeTrail = $state('ahb');
  let iframeReady = $state(false);
  let iframeEl = $state<HTMLIFrameElement | null>(null);
  let userOverrodeTrail = $state(false);
  let lastSyncedDocId = $state('');

  const initialSrc = $derived(
    iframeReady
      ? `/embed?trail=${encodeURIComponent(activeTrail)}&present=1&compact=${mode === 'studio' ? '0' : '1'}`
      : '',
  );

  function postToEmbed(payload: Record<string, unknown>): void {
    const win = iframeEl?.contentWindow;
    if (!win || typeof window === 'undefined') return;
    win.postMessage(payload, window.location.origin);
  }

  function selectTrail(trail: string, targetMode?: StageMode, autoplay = false): void {
    const valid = DEMO_STORY.some((c) => c.trail === trail) ? trail : 'ahb';
    const nextMode = targetMode ?? (mode === 'pill' ? 'dock' : mode);
    const trailChanged = valid !== activeTrail;
    activeTrail = valid;
    mode = nextMode;
    iframeReady = true;
    if (trailChanged || autoplay) {
      queueMicrotask(() => {
        postToEmbed({
          type: 'xln:load-trail',
          trail: valid,
          autoplay,
          compact: nextMode !== 'studio',
        });
      });
    } else {
      queueMicrotask(() => {
        postToEmbed({ type: 'xln:embed-mode', compact: nextMode !== 'studio' });
      });
    }
  }

  function setStageMode(next: StageMode): void {
    mode = next;
    if (next !== 'pill') iframeReady = true;
    queueMicrotask(() => {
      postToEmbed({ type: 'xln:embed-mode', compact: next !== 'studio' });
    });
  }

  $effect(() => {
    if (docId && docId !== lastSyncedDocId) {
      lastSyncedDocId = docId;
      if (!userOverrodeTrail) {
        const mapped = DEFAULT_TRAIL_BY_DOC[docId] ?? 'ahb';
        if (mapped !== activeTrail) {
          activeTrail = mapped;
          if (iframeReady) {
            postToEmbed({
              type: 'xln:load-trail',
              trail: mapped,
              autoplay: false,
              compact: mode !== 'studio',
            });
          }
        }
      }
    }
  });

  onMount(() => {
    const mapped = DEFAULT_TRAIL_BY_DOC[docId] ?? 'ahb';
    activeTrail = mapped;
    const wideDesktop = window.innerWidth >= 1380;
    mode = wideDesktop ? 'dock' : 'pill';

    const timer = window.setTimeout(() => {
      if (mode !== 'pill') iframeReady = true;
    }, 550);

    const onOpenRequest = (ev: Event): void => {
      if (!(ev instanceof CustomEvent)) return;
      const detail: unknown = ev.detail;
      if (!isUnknownRecord(detail)) return;
      const rec = detail;
      const slug = typeof rec['trail'] === 'string' ? rec['trail'] : activeTrail;
      const expand = rec['studio'] === true;
      userOverrodeTrail = true;
      selectTrail(slug, expand ? 'studio' : 'dock', true);
    };

    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape' && mode === 'studio') {
        setStageMode(window.innerWidth >= 1380 ? 'dock' : 'pill');
      }
    };

    window.addEventListener('xln:docs-open-trail', onOpenRequest);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('xln:docs-open-trail', onOpenRequest);
      window.removeEventListener('keydown', onKeyDown);
    };
  });
</script>

{#if mode === 'studio'}
  <button
    type="button"
    class="studio-backdrop"
    aria-label="Close expanded 3D network studio"
    onclick={() => setStageMode('dock')}
  ></button>
{/if}

<aside
  class={`docs-floating-stage is-${mode}`}
  aria-label="Interactive 3D state-machine network"
  data-testid="docs-floating-stage"
>
  {#if mode === 'pill'}
    <button
      type="button"
      class="stage-pill"
      onclick={() => setStageMode('dock')}
      title="Open floating 3D network stage"
    >
      <span class="pill-dot"></span>
      <span class="pill-tag">3D STAGE</span>
      <span class="pill-name">{formatEpisodeLabel(activeTrail)}</span>
      <span class="pill-open">↗</span>
    </button>
  {:else}
    <header class="stage-bar">
      <span class="stage-indicator" title="Deterministic offline NetworkTrail"></span>
      <select
        class="stage-select"
        aria-label="Select 3D protocol episode"
        value={activeTrail}
        onchange={(e) => {
          userOverrodeTrail = true;
          selectTrail(e.currentTarget.value, mode, true);
        }}
      >
        {#each DEMO_STORY as chapter}
          <option value={chapter.trail}>
            {formatEpisodeLabel(chapter.trail, chapter.title)}
          </option>
        {/each}
      </select>

      <div class="stage-actions">
        {#if mode === 'dock'}
          <button
            type="button"
            class="stage-btn"
            onclick={() => setStageMode('studio')}
            title="Expand full narrated 3D studio"
          >
            Studio ⤢
          </button>
          <button
            type="button"
            class="stage-btn icon-only"
            onclick={() => setStageMode('pill')}
            title="Minimize to corner pill"
            aria-label="Minimize 3D stage"
          >
            —
          </button>
        {:else}
          <a
            class="stage-btn"
            href={`/embed?trail=${encodeURIComponent(activeTrail)}&present=1`}
            target="_blank"
            rel="noreferrer"
            title="Open standalone full-screen tab"
          >
            Full Tab ↗
          </a>
          <button
            type="button"
            class="stage-btn"
            onclick={() => setStageMode('dock')}
            title="Return to floating corner dock (Esc)"
          >
            Dock ↘
          </button>
        {/if}
      </div>
    </header>

    <div class="stage-viewport">
      {#if iframeReady}
        <iframe
          bind:this={iframeEl}
          src={initialSrc}
          title="XLN 3D Network State Machine"
          loading="lazy"
        ></iframe>
      {:else}
        <div class="stage-Boot">Loading 3D Network...</div>
      {/if}
    </div>
  {/if}
</aside>

<style>
  .studio-backdrop {
    position: fixed;
    inset: 0;
    z-index: 88;
    border: 0;
    padding: 0;
    background: rgba(0, 0, 0, 0.52);
    backdrop-filter: blur(3px);
    cursor: pointer;
  }

  .docs-floating-stage {
    position: fixed;
    right: 20px;
    bottom: 20px;
    z-index: 60;
    font-family: 'Geist', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
  }

  .docs-floating-stage.is-dock {
    width: 292px;
    height: 202px;
    background: #111113;
    border: 1px solid #2a2a2e;
    box-shadow: 0 22px 54px rgba(0, 0, 0, 0.28);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .docs-floating-stage.is-studio {
    z-index: 90;
    right: 50%;
    bottom: 50%;
    transform: translate(50%, 50%);
    width: min(1180px, calc(100vw - 40px));
    height: min(740px, calc(100dvh - 56px));
    background: #0c0c0e;
    border: 1px solid #3f3f46;
    box-shadow: 0 36px 96px rgba(0, 0, 0, 0.55);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .stage-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 36px;
    padding: 0 13px;
    background: #141416;
    color: #f4f4f5;
    border: 1px solid #2e2e33;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
    cursor: pointer;
    font: 500 11.5px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.02em;
    transition: background 120ms ease, border-color 120ms ease;
  }

  .stage-pill:hover {
    background: #1f1f23;
    border-color: #52525b;
  }

  .pill-dot,
  .stage-indicator {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: #e4e4e7;
    flex-shrink: 0;
  }

  .pill-tag {
    color: #a1a1aa;
    letter-spacing: 0.06em;
  }

  .pill-name {
    color: #ffffff;
  }

  .pill-open {
    color: #a1a1aa;
  }

  .stage-bar {
    height: 34px;
    padding: 0 10px;
    background: #161619;
    border-bottom: 1px solid #27272a;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .stage-select {
    flex: 1;
    min-width: 0;
    background: transparent;
    color: #f4f4f5;
    border: 0;
    outline: none;
    font: 500 11.5px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    cursor: pointer;
  }

  .stage-select option {
    background: #161619;
    color: #f4f4f5;
  }

  .stage-actions {
    display: flex;
    align-items: center;
    gap: 5px;
  }

  .stage-btn {
    height: 22px;
    padding: 0 7px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: #222226;
    color: #e4e4e7;
    border: 1px solid #34343a;
    font: 500 10.5px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    text-decoration: none;
    cursor: pointer;
    transition: background 100ms ease, color 100ms ease;
  }

  .stage-btn:hover {
    background: #323238;
    color: #ffffff;
  }

  .stage-btn.icon-only {
    width: 22px;
    padding: 0;
  }

  .stage-viewport {
    flex: 1;
    min-height: 0;
    position: relative;
    background: #0b0b0d;
  }

  .docs-floating-stage.is-dock .stage-viewport iframe {
    width: 225%;
    height: 225%;
    transform: scale(0.4444);
    transform-origin: 0 0;
  }

  .stage-viewport iframe {
    width: 100%;
    height: 100%;
    border: 0;
    display: block;
  }

  .stage-Boot {
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #71717a;
    font: 500 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  @media (max-width: 760px) {
    .docs-floating-stage {
      right: 12px;
      bottom: 12px;
    }
    .docs-floating-stage.is-dock {
      width: calc(100vw - 24px);
      height: 220px;
    }
  }
</style>
