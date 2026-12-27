<script lang="ts">
  import SiteVariantBar, { type SiteVariantOption } from './SiteVariantBar.svelte';

  let {
    variants = undefined,
    activeVariant = '',
    pageKey = '',
    onSelectVariant = undefined,
  }: {
    variants?: readonly SiteVariantOption[] | undefined;
    activeVariant?: string;
    pageKey?: string;
    onSelectVariant?: ((id: string) => void) | undefined;
  } = $props();
</script>

<footer class="site-wide">
  <div class="footer-row">
    <span>xln · AGPL-3.0</span>
    <nav aria-label="Footer">
      <a href="/install">Join xln</a>
      <a href="/terms">Terms</a>
      <a href="/releases">Releases</a>
      <a href="/docs">Documentation</a>
      <a href="/docs?doc=intro">5-minute overview</a>
      <a href="/docs?doc=security-bounty">Security bounty</a>
      <a href="/docs?doc=mainnet">Mainnet gate</a>
      <a href="https://github.com/xlnfinance/xln" target="_blank" rel="noopener noreferrer">GitHub</a>
    </nav>
  </div>
  {#if variants?.length && onSelectVariant && pageKey}
    <SiteVariantBar {variants} {activeVariant} {pageKey} {onSelectVariant} />
  {/if}
</footer>

<style>
  footer {
    padding: 32px 0 48px;
    color: var(--ink-3);
    font-size: 14px;
  }

  .footer-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 12px 32px;
  }

  nav {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 22px;
  }

  a:hover {
    color: var(--ink);
  }
</style>
