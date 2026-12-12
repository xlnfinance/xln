<script lang="ts">
  import { BAR_COLORS } from '#lib/network3d/AccountBarRenderer.ts';
  import {
    formatStageAmount,
    type RcpanAccountView,
    type TokenLookup,
  } from '#lib/network3d/timeline/presentationStage.ts';

  export let accounts: readonly RcpanAccountView[] = [];
  export let tokenOf: TokenLookup;
  /** Compact tab mode keeps multi-account stages (e.g. FX swaps) from crowding narrative cards. */
  export let compactTabs = false;

  let expanded = true;
  let selectedKey = '';

  $: useTabs = compactTabs && accounts.length > 2;
  $: if (useTabs && !accounts.some((a) => a.key === selectedKey)) {
    selectedKey = accounts[0]?.key ?? '';
  }
  $: visibleAccounts = useTabs && selectedKey !== '__all__'
    ? accounts.filter((a) => a.key === selectedKey)
    : accounts;

  const hex = (color: number): string => `#${color.toString(16).padStart(6, '0')}`;
  const fmt = (amount: bigint, tokenId: number): string => {
    const token = tokenOf(tokenId);
    return formatStageAmount(amount, token.decimals);
  };
  const pct = (part: bigint, total: bigint): number => {
    if (total <= 0n || part <= 0n) return 0;
    return Math.min(100, (Number(part) / Number(total)) * 100);
  };
  const deltaRatio = (account: RcpanAccountView): number => {
    if (account.totalCapacity <= 0n) return 50;
    const minBound = -account.leftCreditLimit;
    const offset = account.delta - minBound;
    const clamped = offset < 0n ? 0n : offset > account.totalCapacity ? account.totalCapacity : offset;
    return (Number(clamped) / Number(account.totalCapacity)) * 100;
  };
</script>

{#if accounts.length > 0}
  <section class="rcpan" data-testid="presentation-rcpan">
    <button type="button" class="rcpan-head" on:click={() => { expanded = !expanded; }}>
      <span>RCPAN Account State</span>
      <span class="rcpan-count">{accounts.length} {accounts.length === 1 ? 'account' : 'accounts'} {expanded ? '▾' : '▸'}</span>
    </button>

    {#if expanded}
      {#if useTabs}
        <div class="acc-tabs" role="tablist" aria-label="Accounts">
          {#each accounts as acc (acc.key)}
            {@const token = tokenOf(acc.tokenId)}
            <button
              type="button"
              role="tab"
              aria-selected={selectedKey === acc.key}
              class="acc-tab"
              class:active={selectedKey === acc.key}
              on:click={() => { selectedKey = acc.key; }}
            >
              {acc.leftLabel[0]}↔{acc.rightLabel[0]} {token.symbol}
            </button>
          {/each}
          <button
            type="button"
            role="tab"
            aria-selected={selectedKey === '__all__'}
            class="acc-tab"
            class:active={selectedKey === '__all__'}
            on:click={() => { selectedKey = '__all__'; }}
          >
            All
          </button>
        </div>
      {/if}
      <div class="rcpan-list">
        {#each visibleAccounts as acc (acc.key)}
          {@const token = tokenOf(acc.tokenId)}
          {@const total = acc.totalCapacity}
          {@const needle = deltaRatio(acc)}
          <div class="acc" class:disputed={acc.activeDispute}>
            <div class="acc-top">
              <strong>{acc.leftLabel} ↔ {acc.rightLabel}</strong>
              <span class="acc-meta">
                {token.symbol} · h{acc.height}{#if acc.activeDispute}<em class="tag-dispute">DISPUTE</em>{/if}
              </span>
            </div>

            <!-- 6-region proportional bar matching 3D AccountBarRenderer colors exactly -->
            <div class="bar-wrap" title="−leftCreditLimit ≤ Δ ≤ collateral + rightCreditLimit">
              <div class="bar">
                <span class="seg room" style={`width:${pct(acc.outOwnCredit, total)}%;--c:${hex(BAR_COLORS.availableCredit)}`}></span>
                <span class="seg sec" style={`width:${pct(acc.outCollateral, total)}%;--c:${hex(BAR_COLORS.secured)}`}></span>
                <span class="seg debt" style={`width:${pct(acc.outPeerCredit, total)}%;--c:${hex(BAR_COLORS.unsecured)}`}></span>
                <span class="seg debt" style={`width:${pct(acc.inOwnCredit, total)}%;--c:${hex(BAR_COLORS.unsecured)}`}></span>
                <span class="seg sec" style={`width:${pct(acc.inCollateral, total)}%;--c:${hex(BAR_COLORS.secured)}`}></span>
                <span class="seg room" style={`width:${pct(acc.inPeerCredit, total)}%;--c:${hex(BAR_COLORS.availableCredit)}`}></span>
              </div>
              <span class="needle" style={`left:${needle}%`}></span>
            </div>

            <!-- Live RCPAN inequality -->
            <div class="ineq">
              <span title="Left's maximum unsecured credit limit">−{fmt(acc.leftCreditLimit, acc.tokenId)}</span>
              <span class="op">≤</span>
              <span class="delta-val" title="Δ = ondelta + offdelta (Left's total allocation)">Δ {fmt(acc.delta, acc.tokenId)}</span>
              <span class="op">≤</span>
              <span title="On-chain collateral + Right's credit limit">{fmt(acc.collateral, acc.tokenId)} + {fmt(acc.rightCreditLimit, acc.tokenId)}</span>
            </div>

            <!-- Exact canonical RCPAN fields -->
            <dl class="fields">
              <div title="Locked on-chain in Depository.sol">
                <dt>Collateral</dt>
                <dd class="c-sec">{fmt(acc.collateral, acc.tokenId)}</dd>
              </div>
              <div title="Settled on-chain delta">
                <dt>On-delta</dt>
                <dd>{fmt(acc.ondelta, acc.tokenId)}</dd>
              </div>
              <div title="Signed off-chain frame delta">
                <dt>Off-delta</dt>
                <dd>{fmt(acc.offdelta, acc.tokenId)}</dd>
              </div>
              <div title={`${acc.leftLabel} can send to ${acc.rightLabel} right now`}>
                <dt>{acc.leftLabel} →</dt>
                <dd>{fmt(acc.outCapacity, acc.tokenId)}</dd>
              </div>
              <div title={`${acc.rightLabel} can send to ${acc.leftLabel} right now`}>
                <dt>← {acc.rightLabel}</dt>
                <dd>{fmt(acc.inCapacity, acc.tokenId)}</dd>
              </div>
              <div title="Unsecured credit currently drawn beyond collateral">
                <dt>Unsecured</dt>
                <dd class:c-debt={acc.inOwnCredit + acc.outPeerCredit > 0n}>
                  {fmt(acc.inOwnCredit + acc.outPeerCredit, acc.tokenId)}
                </dd>
              </div>
            </dl>
          </div>
        {/each}
      </div>
    {/if}
  </section>
{/if}

<style>
  .rcpan {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 14px;
    border: 1px solid rgba(255, 255, 255, 0.11);
    background: rgba(255, 255, 255, 0.04);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
  }
  .rcpan-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    color: #93a7be;
    font: 700 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    cursor: pointer;
  }
  .rcpan-count {
    color: #6b8098;
    font-weight: 600;
  }
  .rcpan-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .acc {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 8px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
  }
  .acc:first-child {
    padding-top: 2px;
    border-top: 0;
  }
  .acc.disputed {
    padding: 8px;
    border-radius: 8px;
    border: 1px solid rgba(245, 158, 11, 0.45);
    background: rgba(245, 158, 11, 0.08);
  }
  .acc-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 13px;
  }
  .acc-top strong {
    color: #f4f7fb;
    font-weight: 700;
  }
  .acc-meta {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: #7c92aa;
    font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .tag-dispute {
    padding: 2px 5px;
    border-radius: 4px;
    background: rgba(245, 158, 11, 0.22);
    color: #fbbf24;
    font-style: normal;
  }
  .bar-wrap {
    position: relative;
    height: 10px;
    display: flex;
    align-items: center;
  }
  .bar {
    display: flex;
    width: 100%;
    height: 4px;
    border-radius: 999px;
    overflow: hidden;
    background: rgba(255, 255, 255, 0.08);
  }
  .seg {
    display: block;
    height: 100%;
    background: var(--c);
    transition: width 240ms ease;
  }
  .seg.room {
    opacity: 0.32;
  }
  .needle {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2.5px;
    transform: translateX(-50%);
    border-radius: 2px;
    background: #ffffff;
    box-shadow: 0 0 8px rgba(255, 255, 255, 0.9);
    transition: left 240ms ease;
  }
  .ineq {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    font: 600 11px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    font-variant-numeric: tabular-nums;
    color: #93a7be;
  }
  .ineq .op {
    color: #536579;
  }
  .ineq .delta-val {
    color: #ffffff;
    font-weight: 700;
  }
  .fields {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 4px 8px;
    margin: 2px 0 0;
  }
  .fields > div {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  dt {
    color: #677d95;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  dd {
    margin: 0;
    color: #dce6f2;
    font: 700 12px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    font-variant-numeric: tabular-nums;
  }
  dd.c-sec {
    color: #4ade80;
  }
  dd.c-debt {
    color: #f87171;
  }
  .acc-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .acc-tab {
    padding: 3px 7px;
    border-radius: 5px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.03);
    color: #8da2bb;
    font: 600 10.5px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    cursor: pointer;
  }
  .acc-tab:hover {
    color: #ffffff;
    border-color: rgba(255, 255, 255, 0.25);
  }
  .acc-tab.active {
    border-color: rgba(56, 224, 184, 0.55);
    background: rgba(56, 224, 184, 0.14);
    color: #ffffff;
  }
</style>
