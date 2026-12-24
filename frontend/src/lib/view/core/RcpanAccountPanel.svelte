<script lang="ts">
  /** Every field of the accounts on stage, exact, with the same bar the model shows. */
  import { FLAT_MONEY } from '#lib/network3d/model/graphPalette.ts';
  import { formatLedgerAmount, type RcpanAccountView, type TokenLookup } from '#lib/network3d/timeline/presentationStage.ts';

  export let accounts: readonly RcpanAccountView[] = [];
  export let tokenOf: TokenLookup;
  /** One account at a time where many would push the rest of the page away. */
  export let compactTabs = false;

  let selectedKey = '';

  $: useTabs = compactTabs && accounts.length > 2;
  $: if (selectedKey !== 'all' && !accounts.some((account) => account.key === selectedKey)) selectedKey = accounts[0]?.key ?? '';
  $: visible = useTabs && selectedKey !== 'all' ? accounts.filter((account) => account.key === selectedKey) : accounts;

  const amount = (minor: bigint, tokenId: number): string => formatLedgerAmount(minor, tokenOf(tokenId));
  const barOf = (account: RcpanAccountView): Array<{ style: string; share: number }> => ([
    ['creditRoom', account.outOwnCredit], ['collateral', account.outCollateral], ['creditInUse', account.outPeerCredit],
    ['netPosition', 0n],
    ['creditInUse', account.inOwnCredit], ['collateral', account.inCollateral], ['creditRoom', account.inPeerCredit],
  ] as const).map(([kind, part]) => ({
    style: FLAT_MONEY[kind],
    share: account.totalCapacity > 0n ? (Number(part) / Number(account.totalCapacity)) * 100 : 0,
  }));
  const fieldsOf = (account: RcpanAccountView): Array<{ name: string; value: bigint; title: string }> => [
    { name: 'Collateral', value: account.collateral, title: 'Locked in the Depository for this account' },
    { name: 'On-delta', value: account.ondelta, title: 'The part of Δ that is settled on-chain' },
    { name: 'Off-delta', value: account.offdelta, title: 'The part of Δ that both banks signed since' },
    { name: `${account.leftLabel} can send`, value: account.outCapacity, title: `${account.leftLabel} can send this to ${account.rightLabel} now` },
    { name: `${account.rightLabel} can send`, value: account.inCapacity, title: `${account.rightLabel} can send this to ${account.leftLabel} now` },
    { name: 'Owed without collateral', value: account.inOwnCredit + account.outPeerCredit, title: 'Credit in use' },
  ];
</script>

{#if accounts.length > 0}
  <section class="sheet" data-testid="presentation-rcpan">
    <h2>{accounts.length === 1 ? 'The account' : 'The accounts'}</h2>
    {#if useTabs}
      <div class="tabs" role="tablist" aria-label="Accounts">
        {#each accounts as account (account.key)}
          <button type="button" role="tab" aria-selected={selectedKey === account.key} on:click={() => { selectedKey = account.key; }}>
            {account.leftLabel}–{account.rightLabel} {tokenOf(account.tokenId).symbol}
          </button>
        {/each}
        <button type="button" role="tab" aria-selected={selectedKey === 'all'} on:click={() => { selectedKey = 'all'; }}>All</button>
      </div>
    {/if}
    {#each visible as account (account.key)}
      <div class="account">
        <p class="name">
          <strong>{account.leftLabel} – {account.rightLabel}</strong>
          {#if account.activeDispute}<em>in dispute</em>{/if}
          <span>{tokenOf(account.tokenId).symbol}, frame {account.height}</span>
        </p>
        <div class="bar">
          {#each barOf(account) as part, index}<i class:marker={index === 3} style={`${part.style};flex-grow:${part.share}`}></i>{/each}
        </div>
        <p class="rule" title="Δ stays between minus the Left bank's credit limit and the collateral plus the Right bank's credit limit">
          {account.leftCreditLimit > 0n ? '−' : ''}{amount(account.leftCreditLimit, account.tokenId)} ≤ <strong>Δ {amount(account.delta, account.tokenId)}</strong> ≤ {amount(account.collateral, account.tokenId)} + {amount(account.rightCreditLimit, account.tokenId)}
        </p>
        <dl>
          {#each fieldsOf(account) as field}<div title={field.title}><dt>{field.name}</dt><dd>{amount(field.value, account.tokenId)}</dd></div>{/each}
        </dl>
      </div>
    {/each}
  </section>
{/if}

<style>
  .sheet { font: 400 15px/1.45 Inter, 'Helvetica Neue', Arial, sans-serif; color: var(--ink); }
  .account + .account { margin-top: 16px; }
  .name { display: flex; gap: 8px; margin: 0 0 6px; }
  .name em { color: var(--debtText); font-style: normal; font-weight: 600; }
  .name span { margin-left: auto; color: var(--quiet); }
  .bar { display: flex; align-items: center; height: 18px; }
  .bar i { flex: 0 1 0; min-width: 0; height: 12px; }
  .bar i.marker { flex: none; width: 3px; height: 18px; }
  .rule { margin: 6px 0; font-variant-numeric: tabular-nums; }
  dl { margin: 0; }
  dl > div { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; border-top: 1px solid #e4e0d8; }
  dd { margin: 0; font-variant-numeric: tabular-nums; }
  .tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
  .tabs button { min-height: 30px; padding: 0 10px; border: 1px solid var(--rail); border-radius: 6px; background: var(--model); color: inherit; font: inherit; font-size: 14px; cursor: pointer; }
  .tabs button[aria-selected='true'] { border-color: var(--ink); background: var(--ink); color: var(--model); }
</style>
