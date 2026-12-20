<script lang="ts">
  import { onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import type { AccountReadView } from '#lib/components/Entity/core/entity-panel-types.ts';
  import type { RuntimeReplica, RuntimeInput } from '@xln/core/node/api/public/runtime-module';
  import type { RuntimeAdapter } from '@xln/core/node/api/runtime-adapter/types';
  import { getJurisdictionStackId } from '@xln/core/jurisdiction/machine/jurisdiction-stack';
  import { resolveConfiguredApiBase, xlnFunctions, xlnInstance, error } from '../../../../stores/xlnStore';
  import { errorLog } from '../../../../stores/errorLogStore';
  import { getRuntimeControllerAdapter, getRuntimeControllerConfig, runtimeControllerHandle } from '../../../../stores/runtimeControllerStore';
  import { getCounterpartyAccount, normalizeEntityId, requireSignerIdForEntity } from '#lib/utils/identity/entityReplica.ts';
  import { loadEntityTokenCatalog, type VerifiedTokenMeta } from '../../external-wallet-reader';
  import { resolveSwapCatalogApiBase } from '../../swap/swap-panel-helpers';
  import { formatSwapTokenAmount } from '../../swap/swap-order-math';
  import { confirmedCollateralTx, readCollateralQuote, type CollateralQuote } from '../collateral-quote';
  import BigIntInput from '../../../Common/BigIntInput.svelte';
  import EntitySelect from '../../workspace/shell/EntitySelect.svelte';

  export let entityId: string;
  export let actionRuntimeEnv: RuntimeReplica | null = null;
  export let isLive: boolean;
  export let signerId: string | null = null;
  export let counterpartyId: string | null;
  export let accountIds: string[] = [];
  export let entityNames: Map<string, string> = new Map();
  export let accountOverride: AccountReadView | null = null;
  export let submitRuntimeInput: ((input: RuntimeInput) => Promise<unknown> | unknown) | null = null;

  let selectedCounterparty = counterpartyId || '';
  let selectedTokenId = 1;
  let collateralAmount = 0n;
  let submitting = false;
  let review: { adapter: RuntimeAdapter; quote: CollateralQuote } | null = null;
  let tokens: VerifiedTokenMeta[] = [];
  let catalogError = '';
  let catalogRevision = 0;
  let revision = 0;
  let lastSelection = '';
  let lastContext = '';
  let submittedContext = '';
  let lastAutoMax = 0n;
  let derivationError = '';

  $: effectiveCounterparty = counterpartyId || selectedCounterparty;
  $: currentAccount = accountOverride ?? (
    actionRuntimeEnv && effectiveCounterparty
      ? getCounterpartyAccount(actionRuntimeEnv, entityId, effectiveCounterparty)?.account ?? null
      : null
  );
  $: stack = getJurisdictionStackId(currentAccount?.state.domain);
  $: catalogKey = isLive && stack && $xlnInstance
    ? [entityId, signerId, stack, $runtimeControllerHandle.runtimeId, $runtimeControllerHandle.mode].join('|')
    : '';
  $: void refreshCatalog(catalogKey);
  $: token = tokens.find(entry => entry.tokenId === selectedTokenId);
  $: pending = currentAccount?.state.requestedRebalance.get(selectedTokenId) ?? 0n;
  $: derived = (() => {
    derivationError = '';
    const delta = currentAccount?.state.deltas.get(selectedTokenId);
    if (!delta || !$xlnFunctions?.isReady) return null;
    try {
      return $xlnFunctions.deriveDelta(delta, normalizeEntityId(entityId) === normalizeEntityId(currentAccount?.state.leftEntity));
    } catch (cause) {
      derivationError = cause instanceof Error ? cause.message : String(cause);
      return null;
    }
  })();
  $: max = derived?.outPeerCredit ?? 0n;
  $: {
    const selection = [catalogKey, effectiveCounterparty, selectedTokenId].join('|');
    if (lastSelection !== selection || (collateralAmount === lastAutoMax && max !== lastAutoMax)) {
      lastSelection = selection;
      lastAutoMax = max;
      collateralAmount = max;
    }
  }
  $: {
    const context = [catalogKey, effectiveCounterparty, selectedTokenId, token?.symbol, token?.decimals,
      collateralAmount, currentAccount?.currentFrame.height, pending, $runtimeControllerHandle.commandReady].join('|');
    if (context !== lastContext) {
      lastContext = context;
      discardQuote();
    }
  }
  $: canQuote = Boolean(isLive && token && derived && effectiveCounterparty && collateralAmount > 0n &&
    pending === 0n && $runtimeControllerHandle.commandReady && lastContext !== submittedContext);

  function discardQuote() {
    revision++;
    review = null;
  }

  onDestroy(() => {
    catalogRevision++;
    discardQuote();
  });

  function readTokens() {
    return loadEntityTokenCatalog({
      env: actionRuntimeEnv, xln: $xlnInstance, entityId, signerId,
      apiBase: () => resolveSwapCatalogApiBase(getRuntimeControllerConfig(), resolveConfiguredApiBase),
    });
  }

  async function refreshCatalog(key: string) {
    const generation = ++catalogRevision;
    tokens = [];
    catalogError = '';
    if (!key) return;
    try {
      const verified = await readTokens();
      if (generation !== catalogRevision) return;
      tokens = verified;
      if (verified.length && !verified.some(item => item.tokenId === selectedTokenId)) selectedTokenId = verified[0]!.tokenId;
    } catch (cause) {
      if (generation === catalogRevision) catalogError = cause instanceof Error ? cause.message : String(cause);
    }
  }

  function resolveSigner() {
    return (actionRuntimeEnv && $xlnFunctions?.resolveEntityProposerId?.(actionRuntimeEnv, entityId, 'collateral-form'))
      || signerId || (actionRuntimeEnv ? requireSignerIdForEntity(actionRuntimeEnv, entityId, 'collateral-form') : '');
  }

  async function requestCollateral(confirm: boolean) {
    if (submitting || !canQuote || !token) return;
    const approved = review;
    if (confirm && !approved) return;
    submitting = true;
    review = null;
    const generation = revision;
    try {
      const adapter = getRuntimeControllerAdapter();
      const handle = get(runtimeControllerHandle);
      const remoteWritable = handle.mode === 'remote' && handle.authLevel === 'admin';
      if (!adapter || (!actionRuntimeEnv && !remoteWritable) || (approved && approved.adapter !== adapter))
        throw new Error('Reopen the account in the signing wallet.');
      const selection = {
        entityId, signerId: resolveSigner(), counterpartyId: effectiveCounterparty, stack,
        tokenId: selectedTokenId, symbol: token.symbol, decimals: token.decimals, amount: collateralAmount,
      };
      const verified = (await readTokens()).find(entry => entry.tokenId === selection.tokenId);
      if (!verified || verified.symbol !== selection.symbol || verified.decimals !== selection.decimals)
        throw new Error('Asset changed. Reopen the account.');
      const fresh = await readCollateralQuote(adapter, selection);
      if (revision !== generation || adapter !== getRuntimeControllerAdapter() || !isLive ||
          !adapter.commandReady || resolveSigner() !== selection.signerId)
        throw new Error('Wallet changed. Request a new quote.');
      if (!confirm || !approved) {
        review = { adapter, quote: fresh };
        return;
      }
      if (!submitRuntimeInput) throw new Error('Collateral command path is not connected');
      const tx = confirmedCollateralTx(approved.quote, fresh);
      const collateralInput = { entityId: fresh.entityId, signerId: fresh.signerId, entityTxs: [tx] };
      const context = lastContext;
      await submitRuntimeInput({ runtimeTxs: [], entityInputs: [collateralInput], jInputs: [] });
      submittedContext = context;
      if (generation === revision) collateralAmount = 0n;
    } catch (err) {
      errorLog.log('Collateral request failed', 'Collateral Form', { entityId, counterpartyId: effectiveCounterparty, err });
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      submitting = false;
    }
  }
</script>

<div class="action-card">
  <h4>Request Collateral</h4>
  <div class="action-form" on:input={discardQuote}>
    {#if counterpartyId === null}
      <EntitySelect bind:value={selectedCounterparty} options={accountIds} {entityNames} placeholder="Select account" />
    {/if}
    <select bind:value={selectedTokenId} class="form-select" disabled={submitting} aria-label="Collateral token">
      {#each tokens as entry}
        <option value={entry.tokenId}>{entry.symbol} #{entry.tokenId}</option>
      {/each}
    </select>
    {#if token}
      <BigIntInput bind:value={collateralAmount} decimals={token.decimals} placeholder="Collateral amount" disabled={submitting} />
    {/if}
    <button class="action-button max" type="button" disabled={submitting || !token || max <= 0n}
      on:click={() => { discardQuote(); collateralAmount = max; lastAutoMax = max; }}>Max</button>
    {#if !review}
      <button class="action-button collateral" type="button" data-testid="collateral-request"
        on:click={() => requestCollateral(false)} disabled={submitting || !canQuote}>
        {submitting ? 'Checking…' : 'Request hub quote'}
      </button>
    {/if}
  </div>
  {#if catalogError || derivationError}
    <p role="alert">{catalogError || derivationError}</p>
  {:else if !token || !derived}
    <p role="status">Waiting for verified account and token data.</p>
  {:else if pending > 0n}
    <p role="status">Pending hub deposit of {formatSwapTokenAmount(pending, token.decimals)} {token.symbol}.</p>
  {:else}
    <p class="max-hint">Suggested gross amount {formatSwapTokenAmount(max, token.decimals)} {token.symbol}.</p>
    {#if collateralAmount > max}
      <p role="alert">The upfront fee covers the entire request. Excess collateral may remain pending.</p>
    {/if}
    {#if review}
      {@const quote = review.quote}
      <div class="quote" data-testid="collateral-authorization-breakdown">
        <strong>{entityNames.get(quote.counterpartyId) || quote.counterpartyId} · {quote.symbol} · v{quote.policyVersion}</strong>
        <span>{quote.stack}</span>
        <span>Gross {formatSwapTokenAmount(quote.amount, quote.decimals)}</span>
        <span>Upfront fee <b data-testid="collateral-fee">{formatSwapTokenAmount(quote.fee, quote.decimals)}</b></span>
        <span>Net requested <b data-testid="collateral-net">{formatSwapTokenAmount(quote.net, quote.decimals)}</b></span>
        <span>The hub receives the fee when the request commits. Collateral arrives after the deposit confirms.</span>
        <div class="action-form">
          <button type="button" class="action-button max" on:click={discardQuote} data-testid="collateral-cancel">Cancel</button>
          <button type="button" class="action-button collateral" data-testid="collateral-confirm"
            disabled={submitting || !canQuote} on:click={() => requestCollateral(true)}>
            Confirm fee of {formatSwapTokenAmount(quote.fee, quote.decimals)} {quote.symbol}
          </button>
        </div>
      </div>
    {/if}
  {/if}
</div>

<style>
  .action-card {
    background: #18181b;
    border: 1px solid #27272a;
    border-radius: 10px;
    padding: 12px;
    margin-bottom: 8px;
  }

  .action-card h4 {
    margin: 0 0 8px 0;
    color: #e4e4e7;
    font-size: 0.8em;
    font-weight: 600;
  }

  .action-form {
    display: flex;
    gap: 7px;
    align-items: center;
    flex-wrap: wrap;
  }

  .form-select {
    padding: 9px 10px;
    background: #09090b;
    border: 1px solid #27272a;
    border-radius: 8px;
    color: #e4e4e7;
    font-size: 0.88em;
    min-width: 100px;
  }

  .form-select:focus {
    border-color: #fbbf24;
    outline: none;
    box-shadow: 0 0 0 2px rgba(251, 191, 36, 0.1);
  }

  .action-button {
    padding: 8px 14px;
    border: none;
    border-radius: 8px;
    font-weight: 600;
    font-size: 0.78em;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .action-button.max {
    background: #111216;
    border: 1px solid #2f3138;
    color: #d1d5db;
  }

  .action-button.max:hover {
    border-color: #4b5563;
    color: #f3f4f6;
  }

  .action-button.collateral {
    background: linear-gradient(135deg, #0d9488, #0f766e);
    color: white;
    box-shadow: 0 1px 3px rgba(13, 148, 136, 0.3);
  }

  .action-button.collateral:hover {
    background: linear-gradient(135deg, #14b8a6, #0d9488);
  }

  .action-button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .max-hint {
    margin-top: 7px;
    color: #9ca3af;
    font-size: 11px;
    font-family: 'JetBrains Mono', 'IBM Plex Mono', monospace;
    font-variant-numeric: tabular-nums;
  }

  .quote {
    display: grid;
    gap: 8px;
    padding: 12px;
    background: #111216;
    color: #e4e4e7;
    overflow-wrap: anywhere;
    font-size: 0.85rem;
    font-variant-numeric: tabular-nums;
  }
</style>
