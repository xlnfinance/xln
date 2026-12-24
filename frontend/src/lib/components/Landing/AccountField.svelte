<script lang="ts">
  import { onMount } from 'svelte';

  /** A picture of many Accounts. Each changes by itself, because no Account waits for another. The amounts are made up. */
  const COUNT = 120;
  let seed = 7;
  const next = (): number => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const account = () => ({ own: 20 + next() * 60, promise: next() < 0.5 ? next() * 38 : 0, owe: next() < 0.3 ? next() * 26 : 0 });
  let accounts = $state(Array.from({ length: COUNT }, account));

  onMount(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      for (let i = 0; i < 9; i++) accounts[Math.floor(next() * COUNT)] = account();
    }, 650);
    return () => clearInterval(timer);
  });
</script>

<div class="field" aria-hidden="true">
  {#each accounts as { own, promise, owe }}
    <div><i class="own" style:width="{own}%"></i><i class="promise" style:width="{Math.min(promise, 100 - own)}%"></i><i class="owe" style:width="{Math.max(0, Math.min(owe, 100 - own - promise))}%"></i></div>
  {/each}
</div>

<style>
  .field {
    display: grid;
    grid-template-columns: repeat(12, minmax(0, 1fr));
    gap: 10px 8px;
  }

  .field > div {
    position: relative;
    display: flex;
    height: 26px;
    overflow: hidden;
    border-radius: 4px;
    background: var(--press);
  }

  .field > div::after {
    content: '';
    position: absolute;
    inset: auto 0 0;
    height: 7px;
    background: repeating-linear-gradient(90deg, transparent 0 7px, var(--tick) 7px 8px);
  }

  i {
    transition: width 0.6s cubic-bezier(0.3, 0, 0.1, 1);
  }

  .own { background: var(--own); }
  .promise { background: var(--promise); }
  .owe { background: var(--owe); }

  @media (max-width: 900px) {
    .field {
      grid-template-columns: repeat(5, minmax(0, 1fr));
    }

    .field > div:nth-child(n + 41) {
      display: none;
    }
  }
</style>
