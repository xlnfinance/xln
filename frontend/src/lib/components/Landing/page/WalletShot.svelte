<script lang="ts">
  import type { SiteTheme } from '../theme.ts';

  /** The wallet as a person sees it, with sample data. The picture follows the colours of the page. */
  let { theme }: { theme: SiteTheme } = $props();
</script>

<figure class="shot">
  {#key theme}
    <img
      src="/img/home-{theme}-1200.webp"
      srcset="/img/home-{theme}-1200.webp 1200w, /img/home-{theme}-2400.webp 2400w"
      sizes="(max-width: 640px) 760px, (max-width: 1304px) calc(100vw - 64px), 1240px"
      width="2400"
      height="1468"
      fetchpriority="high"
      alt="Home of the xln wallet with sample data: total balance, Accounts with two hubs, reserve, and bars that show where the money is"
    />
  {/key}
</figure>

<style>
  .shot {
    margin: 0;
    overflow: hidden;
    border-radius: 16px;
    /* A hairline and a soft shadow lift the window off a page of the same colour. */
    box-shadow: 0 0 0 1px var(--line), 0 32px 56px -32px rgb(0 0 0 / 0.3);
  }

  .shot img {
    display: block;
    width: 100%;
    height: auto;
  }

  @media (max-width: 640px) {
    /* A whole desktop window is unreadable here: show its left part at a legible size, to the edge of the screen. */
    .shot {
      margin-right: -20px;
      border-radius: 14px 0 0 14px;
    }

    .shot img {
      width: 760px;
      max-width: none;
    }
  }
</style>
