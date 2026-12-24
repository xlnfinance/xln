<script lang="ts">
  import './site.css';
  import { onMount } from 'svelte';
  import { Menu, Moon, Sun } from 'lucide-svelte';
  import { chooseSiteTheme, enterSite, leaveSite, type SiteTheme } from './theme.ts';

  let { theme = $bindable<SiteTheme>('light') }: { theme?: SiteTheme } = $props();

  const LINKS = [
    { href: '/docs', text: 'Docs' },
    { href: '/docs?doc=core%2Fuft', text: 'Theory' },
    { href: '/tools', text: 'Tools' },
    { href: 'https://bridge.xln.finance', text: 'Exchange', testid: 'topbar-exchange' },
    { href: 'https://github.com/xlnfinance/xln', text: 'GitHub' },
    { href: '/install', text: 'All downloads' },
    { href: '/ui/', text: 'Web wallet', testid: 'topbar-wallet-react' },
  ] as const;

  onMount(() => {
    theme = enterSite();
    return leaveSite;
  });
</script>

{#snippet links()}
  {#each LINKS as link}
    <a href={link.href} data-testid={'testid' in link ? link.testid : undefined}>{link.text}</a>
  {/each}
{/snippet}

<a class="site-skip" href="#content">Skip to content</a>
<header class="site-header">
  <div class="site-wide">
    <a class="site-logo" href="/" aria-label="xln home">
      <svg viewBox="0 0 100 92" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M50 5 100 92H0ZM50 19 41 35H59ZM37 42 27 60H73L63 42ZM23 67 13 85H87L77 67Z" /></svg>
      xln
    </a>
    <nav aria-label="Main">{@render links()}</nav>
    <button
      type="button"
      class="site-icon"
      aria-label={theme === 'dark' ? 'Switch to light' : 'Switch to dark'}
      onclick={() => { theme = chooseSiteTheme(theme === 'dark' ? 'light' : 'dark'); }}
    >
      {#if theme === 'dark'}<Sun size={18} />{:else}<Moon size={18} />{/if}
    </button>
    <a class="site-quiet" href="/#install">Install testnet</a>
    <details>
      <summary class="site-icon" aria-label="Menu"><Menu size={18} /></summary>
      <nav aria-label="Menu">{@render links()}</nav>
    </details>
  </div>
</header>

<style>
  .site-header {
    position: sticky;
    top: 0;
    z-index: 10;
    background: var(--bg);
  }

  .site-header > div {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 68px;
  }

  .site-logo {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    margin-right: 28px;
    font-size: 19px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }

  .site-logo svg {
    width: 28px;
  }

  .site-header > div > nav {
    display: flex;
    flex: 1;
    gap: 4px;
  }

  nav a {
    padding: 8px 12px;
    border-radius: 8px;
    color: var(--ink-2);
    font-size: 15px;
  }

  nav a:hover {
    background: var(--press);
    color: var(--ink);
  }

  details {
    display: none;
    position: relative;
  }

  summary {
    list-style: none;
  }

  summary::-webkit-details-marker {
    display: none;
  }

  details nav {
    position: absolute;
    top: 48px;
    right: 0;
    display: grid;
    width: 220px;
    padding: 8px;
    border-radius: 12px;
    background: var(--card);
    box-shadow: 0 8px 24px rgb(0 0 0 / 0.22);
  }

  details nav a {
    padding: 12px;
    color: var(--ink);
  }

  @media (max-width: 980px) {
    .site-header > div > nav {
      display: none;
    }

    .site-logo {
      margin-right: auto;
    }

    details {
      display: block;
    }
  }
</style>
