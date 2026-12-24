<script lang="ts">
  /** What the Depository itself holds at this step, and the change since the frame before. */
  import type { DepositoryLedger, LedgerRow, TokenLookup } from '#lib/network3d/timeline/presentationStage.ts';
  import { formatLedgerAmount } from '#lib/network3d/timeline/presentationStage.ts';

  export let ledger: DepositoryLedger;
  export let tokenOf: TokenLookup;

  const change = (row: LedgerRow): string => `${row.change > 0n ? '+' : ''}${formatLedgerAmount(row.change, tokenOf(row.tokenId))}`;
  $: groups = [
    { title: 'Reserves', rows: ledger.reserves },
    { title: 'Collateral', rows: ledger.collateral },
    { title: 'Debts, first-come queue', rows: ledger.debts },
  ].filter((group) => group.rows.length > 0);
</script>

<section class="sheet" data-testid="depository-ledger" aria-label="Depository ledger">
  <h2>In the Depository, on-chain</h2>
  {#if groups.length === 0}<p>No reserves and no collateral: every position here is credit between two banks.</p>{/if}
  {#each groups as group}
    <h3>{group.title}</h3>
    <ul>
      {#each group.rows as row (row.key)}
        <li data-ledger-row={row.key}>
          <span>{row.label}</span>
          <span class="amount">{formatLedgerAmount(row.amount, tokenOf(row.tokenId))} {tokenOf(row.tokenId).symbol}</span>
          {#if row.change !== 0n}<span class="change">{change(row)}</span>{/if}
        </li>
      {/each}
    </ul>
  {/each}
</section>

<style>
  h3 { margin: 8px 0 0; font-size: 15px; font-weight: 600; }
  ul { margin: 0; padding: 0; list-style: none; }
  li { display: flex; flex-wrap: wrap; gap: 0 12px; padding: 4px 0; border-top: 1px solid #e4e0d8; font-variant-numeric: tabular-nums; }
  .amount { margin-left: auto; }
  .change { flex-basis: 100%; color: var(--quiet); text-align: right; }
</style>
