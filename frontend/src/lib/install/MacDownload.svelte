<script lang="ts">
  import { onMount } from 'svelte';
  import { isMacRelease, type MacRelease } from './macos-release.ts';

  let release = $state<MacRelease | null>(null);
  onMount(async () => {
    try {
      const response = await fetch('/macos-release.json', { cache: 'no-store', redirect: 'error' });
      if (!response.ok) return;
      const record: unknown = await response.json();
      if (isMacRelease(record)) release = record;
    } catch {
      // A missing or unreadable release must never enable either installer.
      release = null;
    }
  });
</script>

{#if release}
  <div class="mac-download" data-testid="macos-release">
    <a href={release.url} download>{release.channel === 'testnet' ? 'Download Mac testnet' : 'Download for macOS'} ↓</a>
    <small>Apple silicon · {release.channel === 'testnet' ? release.sha.slice(0, 9) : 'v' + release.version}</small>
    {#if release.channel === 'testnet'}
      <small>Test funds only. No Apple Developer ID. macOS may block this app.</small>
    {/if}
    <details>
      <summary>Install in Terminal</summary>
      <code>curl -fsSL https://xln.finance/install.sh | bash</code>
      <small>{release.channel === 'release' ? 'Team ' + release.teamId + ' · ' : ''}SHA-256</small>
      <code>{release.sha256}</code>
    </details>
  </div>
{/if}

<style>
  .mac-download { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1rem; margin-top: 1rem; min-width: 0; }
  a, summary { color: inherit; cursor: pointer; font-size: .875rem; }
  a { font-weight: 600; text-underline-offset: .2em; }
  small { display: block; opacity: .8; }
  details[open] { width: 100%; }
  code { display: block; overflow-wrap: anywhere; user-select: all; margin: .6rem 0; font-size: .8125rem; }
</style>
