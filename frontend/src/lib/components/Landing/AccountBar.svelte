<script lang="ts">
  /** One Account as the wallet draws it: collateralized, unsecured, in motion under a Clause, and the rest unknown. */
  let { own = 0, promise = 0, clause = 0, unsigned = 0, label }: { own?: number; promise?: number; clause?: number; unsigned?: number; label: string } = $props();
</script>

<div class="account-bar" role="img" aria-label={label}>
  {#if own}<i class="own" style:flex={own}></i>{/if}
  {#if clause}<i class="clause" style:flex={clause}></i>{/if}
  {#if promise}<i class="promise" style:flex={promise}></i>{/if}
  {#if unsigned}<i class="unsigned" style:flex={unsigned}></i>{/if}
</div>

<style>
  .account-bar {
    position: relative;
    display: flex;
    height: 56px;
    overflow: hidden;
    border-radius: 7px;
  }

  .own { background: var(--own); }
  .promise { background: var(--promise); }
  .unsigned { background: repeating-linear-gradient(90deg, var(--room) 0 6px, transparent 6px 10px); opacity: 0.6; }
  .clause { background: repeating-linear-gradient(-45deg, var(--own) 0 8px, var(--promise) 8px 16px); }

  /* A tick for every small step, a long one for every tenth. */
  .account-bar::after {
    content: '';
    position: absolute;
    inset: 0;
    background:
      repeating-linear-gradient(90deg, transparent 0 98px, var(--tick) 98px 100px) bottom / 100% 26px no-repeat,
      repeating-linear-gradient(90deg, transparent 0 9px, var(--tick) 9px 10px) bottom / 100% 11px no-repeat;
  }
</style>
