<script lang="ts">
  import Signature from './Signature.svelte';

  /** What each of the three steps adds to the bar above it. */
  let { step, own }: { step: 'Proofs' | 'Collateral' | 'Clauses'; own: number } = $props();
</script>

<div class="drawing" aria-hidden="true">
  {#if step === 'Proofs'}
    <div class="signed">
      <div><Signature of="you" /><span>You</span></div>
      <div><Signature of="hub" /><span>Hub</span></div>
    </div>
  {:else if step === 'Collateral'}
    <i class="locked" style:width="{own}%"></i>
    <div class="contract">The contract</div>
  {:else}
    <div class="swaps">
      {#each [{ name: 'Both move', moved: true }, { name: 'Both stay', moved: false }] as swap}
        <div>
          <span>Dollars</span><b class:moved={swap.moved}></b>
          <span>Bitcoin</span><b class="back" class:moved={swap.moved}></b>
          <strong>{swap.name}</strong>
        </div>
      {/each}
    </div>
  {/if}
</div>

<style>
  .drawing {
    height: 104px;
    color: var(--ink-2);
    font-size: 14px;
    line-height: 20px;
  }

  .signed {
    display: flex;
    justify-content: space-between;
    padding-top: 22px;
    color: var(--display);
  }

  .signed > div {
    width: 112px;
  }

  .signed span {
    display: block;
    margin-top: 6px;
    padding-top: 4px;
    border-top: 1px solid var(--room);
    color: var(--ink-2);
  }

  .signed > div:last-child span {
    text-align: right;
  }

  .locked {
    display: block;
    height: 60px;
    background: color-mix(in srgb, var(--own) 16%, transparent);
  }

  .contract {
    box-sizing: border-box;
    height: 40px;
    padding: 10px 14px;
    border-radius: 6px;
    background: var(--press);
    color: var(--ink);
  }

  .swaps {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 28px;
    padding-top: 18px;
  }

  .swaps > div {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 6px 12px;
    align-items: center;
  }

  .swaps strong {
    grid-column: 1 / -1;
    font-weight: 550;
  }

  /* One asset on its line: solid where it is, an outline where it was. */
  .swaps b {
    position: relative;
    height: 8px;
    background: linear-gradient(var(--room), var(--room)) center / 100% 1px no-repeat;
  }

  .swaps b::before,
  .swaps b.moved::after {
    content: '';
    position: absolute;
    inset: 0 auto 0 0;
    width: 36%;
    border-radius: 4px;
    background: var(--own);
  }

  .swaps b.back::before,
  .swaps b.moved:not(.back)::before {
    inset: 0 0 0 auto;
  }

  .swaps b.back.moved::before {
    inset: 0 auto 0 0;
  }

  .swaps b.moved::after {
    background: var(--bg);
    box-shadow: inset 0 0 0 1px var(--room);
  }

  .swaps b.back.moved::after {
    inset: 0 0 0 auto;
  }
</style>
