<script lang="ts">
  import { onMount } from 'svelte';
  import { decodeFlowRun } from '@xln/core/qa/flow/evidence';
  import { describeLastWalk } from '@xln/core/qa/flow/last-walk';

  let walk = $state({ ok: true, text: 'Looking for the last walk of a new person through the wallet…' });

  async function refresh(): Promise<void> {
    try {
      const response = await fetch('/qa-evidence/walk.json', { cache: 'no-store', credentials: 'omit' });
      if (!response.ok && response.status !== 404) throw new Error(`HTTP ${response.status}`);
      walk = describeLastWalk(response.ok ? decodeFlowRun(await response.json()) : null, Date.now());
    } catch (error) {
      walk = { ok: false, text: `The record of the last walk cannot be read: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  onMount(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 60_000);
    return () => clearInterval(timer);
  });
</script>

<p class:failed={!walk.ok} data-testid="last-walk">{walk.text} <a href="/qa#live-walk">See it step by step</a></p>

<style>
  p { margin: 0 0 24px; padding: 10px 14px; border: 1px solid #1f2733; border-radius: 10px; color: #94a3b8; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
  .failed { border-color: transparent; background: rgba(248, 113, 113, 0.12); color: #fca5a5; }
  a { color: inherit; }
</style>
