<script lang="ts">
  import { walletLendingBalance, type SignedLendingAccount } from '#lib/utils/ui/lendingBalance.ts';
  import { walletHelp } from '#lib/utils/ui/walletHelp.ts';
  export let entityId: string;
  export let accounts: readonly SignedLendingAccount[];
  export let walletBalance: number;
  export let getAssetValue: (token: number, amount: bigint) => number;
  export let formatUsdExact: (value: number) => string;
  $: byToken = walletLendingBalance(entityId, accounts);
  $: lendingValue = [...byToken].reduce((sum, [token, amount]) => sum + getAssetValue(token, amount), 0);
</script>

<div class="total" data-testid="home-total">
  {formatUsdExact(walletBalance + lendingValue)}
</div>
{#if lendingValue !== 0}
  <div class="note" data-testid="home-lending-balance">
    Signed lending claims: {formatUsdExact(lendingValue)} · at the confirmed Account frames
    <details><summary>How lending affects my balance</summary><p>{walletHelp['lendingBalance']}</p></details>
  </div>
{/if}

<style>
  .total { color: var(--theme-text-primary, #f4f4f5); font-size: 28px; line-height: 1.2; font-weight: 800; overflow-wrap: anywhere; }
  .note { margin-top: 6px; font-size: 12px; max-width: 440px; overflow-wrap: anywhere; }
  summary { cursor: pointer; }
  p { line-height: 1.5; }
  @media (max-width: 760px) { .total { font-size: 24px; } }
</style>
