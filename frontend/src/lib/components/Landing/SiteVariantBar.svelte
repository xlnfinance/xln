<script lang="ts">
  import { Check, ChevronDown, ChevronUp, MessageSquare, Star, ThumbsDown, ThumbsUp } from 'lucide-svelte';

  export type SiteVariantOption = Readonly<{
    id: string;
    label: string;
    author: string;
    title: string;
    rationale: string;
    pros: readonly string[];
    cons: readonly string[];
  }>;

  type VoteKind = 'prefer' | 'up' | 'down';
  type VoteCounts = Readonly<{ prefer: number; up: number; down: number }>;

  let {
    variants,
    activeVariant,
    pageKey,
    onSelectVariant,
  }: {
    variants: readonly SiteVariantOption[];
    activeVariant: string;
    pageKey: string;
    onSelectVariant: (id: string) => void;
  } = $props();

  let expanded = $state(false);
  let summaryLoaded = $state(false);
  let lastPageKey = $state('');
  let comment = $state('');
  let counts = $state<Record<string, VoteCounts>>({});
  let submitting = $state(false);
  let statusMessage = $state('');
  let statusKind = $state<'ok' | 'error'>('ok');

  $effect(() => {
    if (pageKey !== lastPageKey) {
      lastPageKey = pageKey;
      counts = {};
      summaryLoaded = false;
      comment = '';
      statusMessage = '';
    }
  });

  const current = $derived(variants.find(item => item.id === activeVariant) ?? variants[0]);

  const totalFor = (id: string): number => {
    const entry = counts[id];
    return entry ? entry.prefer + entry.up + entry.down : 0;
  };

  async function loadSummary(): Promise<boolean> {
    try {
      const response = await fetch(`/api/feedback/variant?page=${encodeURIComponent(pageKey)}`, {
        cache: 'no-store',
      });
      if (!response.ok) return false;
      const body = (await response.json()) as { ok?: boolean; counts?: Record<string, VoteCounts> };
      if (body.ok && body.counts) {
        counts = body.counts;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function toggleExpanded(): void {
    expanded = !expanded;
    if (expanded && !summaryLoaded) {
      void loadSummary().then(ok => {
        if (ok) summaryLoaded = true;
      });
    }
  }

  async function sendVote(vote: VoteKind): Promise<void> {
    const submitted = current;
    const submittedPage = pageKey;
    if (!submitted || submitting) return;
    submitting = true;
    statusMessage = '';
    try {
      const response = await fetch('/api/feedback/variant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          page: submittedPage,
          variant: submitted.id,
          author: submitted.author,
          vote,
          comment: comment.trim() || undefined,
        }),
      });
      const data = (await response.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        summary?: { counts?: Record<string, VoteCounts> };
      } | null;
      if (!response.ok || !data?.ok) {
        statusKind = 'error';
        statusMessage = response.status === 429 ? 'Too many votes. Please try again in a minute.' : 'Could not save feedback right now.';
        return;
      }
      if (pageKey === submittedPage && data.summary?.counts) {
        counts = data.summary.counts;
        summaryLoaded = true;
      }
      if (current?.id === submitted.id && pageKey === submittedPage) comment = '';
      statusKind = 'ok';
      statusMessage = `Saved feedback for ${submitted.label}.`;
    } catch {
      statusKind = 'error';
      statusMessage = 'Could not reach the feedback server.';
    } finally {
      submitting = false;
    }
  }
</script>

<div class="variant-bar" data-testid="site-variant-bar">
  <div class="bar-top">
    <span class="bar-label">Page version</span>
    <div class="pills" role="group" aria-label="Switch page version">
      {#each variants as item (item.id)}
        <button
          type="button"
          class="pill"
          class:active={item.id === activeVariant}
          aria-pressed={item.id === activeVariant}
          data-testid={`variant-switch-${item.id}`}
          onclick={() => { onSelectVariant(item.id); comment = ''; statusMessage = ''; }}
        >
          <span>{item.label}</span>
          {#if totalFor(item.id) > 0}
            <small>{totalFor(item.id)}</small>
          {/if}
        </button>
      {/each}
    </div>
    <button
      type="button"
      class="details-toggle"
      aria-expanded={expanded}
      data-testid="variant-details-toggle"
      onclick={toggleExpanded}
    >
      <MessageSquare size={14} />
      <span>Why this version · Vote</span>
      {#if expanded}<ChevronUp size={14} />{:else}<ChevronDown size={14} />{/if}
    </button>
  </div>

  {#if expanded && current}
    <div class="drawer" data-testid="variant-feedback-panel">
      <div class="meta">
        <strong>{current.label} — {current.title}</strong>
        <p>{current.rationale}</p>
        <div class="lists">
          <div>
            <h4>Pros</h4>
            <ul>
              {#each current.pros as pro}<li>{pro}</li>{/each}
            </ul>
          </div>
          <div>
            <h4>Cons</h4>
            <ul>
              {#each current.cons as con}<li>{con}</li>{/each}
            </ul>
          </div>
        </div>
      </div>
      <div class="vote-box">
        <label for="variant-feedback-comment">Quick note (optional)</label>
        <textarea
          id="variant-feedback-comment"
          rows="2"
          maxlength="800"
          placeholder="What feels clearer or harder in this version?"
          bind:value={comment}
        ></textarea>
        <div class="vote-actions">
          <button type="button" class="vote-btn prefer" disabled={submitting} onclick={() => sendVote('prefer')}>
            <Star size={14} /> Best ({counts[current.id]?.prefer ?? 0})
          </button>
          <button type="button" class="vote-btn" disabled={submitting} onclick={() => sendVote('up')}>
            <ThumbsUp size={14} /> Good ({counts[current.id]?.up ?? 0})
          </button>
          <button type="button" class="vote-btn" disabled={submitting} onclick={() => sendVote('down')}>
            <ThumbsDown size={14} /> Weak ({counts[current.id]?.down ?? 0})
          </button>
        </div>
        {#if statusMessage}
          <p class="status" class:error={statusKind === 'error'}>
            {#if statusKind === 'ok'}<Check size={13} />{/if}
            {statusMessage}
          </p>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .variant-bar {
    width: 100%;
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--line);
    font-size: 13px;
    color: var(--ink-3);
  }

  .bar-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
  }

  .bar-label {
    font-weight: 550;
    color: var(--ink-3);
  }

  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 30px;
    padding: 0 10px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  }

  .pill:hover {
    background: var(--press);
    color: var(--ink);
  }

  .pill.active {
    border-color: var(--ink);
    background: var(--card);
    color: var(--ink);
    font-weight: 600;
  }

  .pill small {
    font-size: 11px;
    color: var(--ink-3);
  }

  .details-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
    min-height: 30px;
    padding: 0 10px;
    border: 1px solid transparent;
    border-radius: 8px;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }

  .details-toggle:hover {
    background: var(--press);
    color: var(--ink);
  }

  .drawer {
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr);
    gap: 20px;
    margin-top: 12px;
    padding: 16px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--card);
    color: var(--ink-2);
  }

  .meta strong {
    display: block;
    color: var(--ink);
    font-size: 14px;
    margin-bottom: 6px;
  }

  .meta p {
    margin: 0 0 12px;
    font-size: 13px;
    line-height: 1.5;
  }

  .lists {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }

  .lists h4 {
    margin: 0 0 4px;
    font-size: 12px;
    font-weight: 600;
    color: var(--ink);
  }

  .lists ul {
    margin: 0;
    padding-left: 16px;
    display: grid;
    gap: 4px;
    font-size: 12px;
    line-height: 1.45;
  }

  .vote-box {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .vote-box label {
    font-size: 12px;
    font-weight: 600;
    color: var(--ink);
  }

  .vote-box textarea {
    width: 100%;
    box-sizing: border-box;
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--well);
    color: var(--ink);
    font: inherit;
    font-size: 13px;
    resize: vertical;
  }

  .vote-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .vote-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-height: 32px;
    padding: 0 10px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--well);
    color: var(--ink);
    font: inherit;
    font-size: 12px;
    font-weight: 550;
    cursor: pointer;
  }

  .vote-btn.prefer {
    border-color: var(--own);
    color: var(--own);
  }

  .vote-btn:hover:not(:disabled) {
    background: var(--press);
  }

  .vote-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin: 0;
    font-size: 12px;
    color: var(--own);
  }

  .status.error {
    color: var(--risk);
  }

  @media (max-width: 820px) {
    .details-toggle {
      margin-left: 0;
    }

    .drawer,
    .lists {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
