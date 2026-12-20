<script lang="ts">
  import { onDestroy } from 'svelte';
  import QRCode from 'qrcode';
  import { Check, Copy, Download, QrCode } from 'lucide-svelte';
  import TokenSelect from '../../shared/TokenSelect.svelte';
  import { xlnFunctions } from '#lib/stores/xlnStore.ts';
  import {
    buildWalletPayHref,
    buildXlnInvoiceDeepLink,
    buildXlnInvoiceUri,
    readInvoiceAmount,
  } from '#lib/utils/xlnInvoice.ts';

  export let entityId: string;
  export let jurisdictionId = '';

  let amount = '';
  let tokenId = 1;
  let description = '';
  let copiedId = false;
  let copiedInvoice = false;
  let copiedAppLink = false;
  let qrDataUrl = '';
  let qrError = '';
  let qrJob = 0;

  const copyText = async (text: string, kind: 'id' | 'invoice' | 'app-link'): Promise<void> => {
    if (!text) return;
    await navigator.clipboard.writeText(text);
    if (kind === 'id') {
      copiedId = true;
      setTimeout(() => copiedId = false, 1500);
      return;
    }
    if (kind === 'invoice') {
      copiedInvoice = true;
      setTimeout(() => copiedInvoice = false, 1500);
      return;
    }
    copiedAppLink = true;
    setTimeout(() => copiedAppLink = false, 1500);
  };

  $: decimals = $xlnFunctions.isReady && $xlnFunctions.getKnownTokenIds().includes(tokenId)
    ? $xlnFunctions.getTokenInfo(tokenId).decimals : undefined;
  $: amountError = readInvoiceAmount(amount, decimals).error;
  $: intent = amountError
    ? null
    : { targetEntityId: entityId, tokenId, amount, description, ...(jurisdictionId ? { jurisdictionId } : {}) };
  $: walletHref = intent ? buildWalletPayHref(intent) : '';
  $: appLink = intent ? buildXlnInvoiceDeepLink(intent) : '';

  $: {
    const nextJob = ++qrJob;
    qrError = '';
    qrDataUrl = '';
    if (walletHref) QRCode.toDataURL(walletHref, {
      errorCorrectionLevel: 'M',
      // Preserve a four-module quiet zone and whole pixels per module in the downloaded PNG.
      margin: 4,
      scale: 8,
    }).then((url: string) => {
      if (nextJob !== qrJob) return;
      qrDataUrl = url;
    }).catch((error: unknown) => {
      if (nextJob !== qrJob) return;
      qrDataUrl = '';
      qrError = error instanceof Error ? error.message : String(error);
    });
  }

  const downloadQr = (): void => {
    if (!qrDataUrl) return;
    const link = document.createElement('a');
    link.download = `xln-invoice-${entityId.slice(2, 10)}.png`;
    link.href = qrDataUrl;
    link.click();
  };

  onDestroy(() => {
    qrJob += 1;
  });
</script>

<div class="receive-panel">
  <div class="receive-intro">
    <div>
      <h3>Receive</h3>
      <p>Use your entity id for open-ended payments, or create a full invoice below.</p>
    </div>
    <button class="secondary-inline" type="button" on:click={() => copyText(entityId, 'id')}>
      {#if copiedId}
        <Check size={14} />
        <span>Copied ID</span>
      {:else}
        <Copy size={14} />
        <span>Copy ID</span>
      {/if}
    </button>
  </div>

  <div class="entity-id-card">
    <div class="entity-id-label">Entity ID</div>
    <code>{entityId}</code>
  </div>

  <div class="receive-grid">
    <section class="invoice-builder">
      <div class="field">
        <div class="field-label">Amount</div>
        <input type="text" inputmode="decimal" bind:value={amount} aria-invalid={Boolean(amountError)}
          data-testid="receive-invoice-amount" aria-label="Invoice amount" />
        {#if amountError}<div class="invoice-error" role="alert">{amountError}</div>{/if}
      </div>
      <div class="field">
        <div class="field-label">Asset</div>
        <div class="token-field">
          <TokenSelect value={tokenId} compact={true} on:change={(event) => tokenId = event.detail.value} />
        </div>
      </div>
      <div class="field">
        <div class="field-label">Description</div>
        <input type="text" bind:value={description} data-testid="receive-invoice-description" aria-label="Invoice description" />
      </div>
      <div class="invoice-actions">
        <button class="primary-inline" type="button" disabled={!walletHref} on:click={() => copyText(walletHref, 'invoice')}>
          {#if copiedInvoice}
            <Check size={14} />
            <span>Copied payment link</span>
          {:else}
            <Copy size={14} />
            <span>Copy payment link</span>
          {/if}
        </button>
        <button class="secondary-inline" type="button" on:click={downloadQr} disabled={!qrDataUrl}>
          <Download size={14} />
          <span>Download QR</span>
        </button>
        <button class="secondary-inline" type="button" disabled={!appLink} on:click={() => copyText(appLink, 'app-link')}>
          {#if copiedAppLink}<Check size={14} /><span>Copied App Link</span>{:else}<Copy size={14} /><span>Copy App Link</span>{/if}
        </button>
      </div>
    </section>

    {#if intent}
    <section class="invoice-preview">
      <div class="qr-header">
        <QrCode size={16} />
        <span>Invoice QR</span>
      </div>
      {#if qrDataUrl}
        <img class="qr-image" src={qrDataUrl} alt="XLN invoice QR" />
      {:else}
        <div class="qr-placeholder">Generating QR…</div>
      {/if}
      {#if qrError}
        <div class="invoice-error">{qrError}</div>
      {/if}
      <div class="invoice-string">
        <div class="field-label">Invoice</div>
        <code>{buildXlnInvoiceUri(intent)}</code>
      </div>
    </section>
    {/if}
  </div>
</div>

<style>
  .receive-panel {
    --receive-field-h: 48px;
    --receive-field-radius: 12px;
    display: flex;
    flex-direction: column;
    gap: 18px;
    max-width: 1120px;
  }

  .receive-intro {
    display: flex;
    justify-content: space-between;
    gap: 16px;
    align-items: flex-start;
  }

  .receive-intro h3 {
    margin: 0 0 6px;
    font-size: 18px;
    color: #f5efe6;
  }

  .receive-intro p {
    margin: 0;
    color: #9a948b;
    font-size: 14px;
  }

  .entity-id-card,
  .invoice-builder,
  .invoice-preview {
    background: #171513;
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 16px;
  }

  .entity-id-card {
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .entity-id-label,
  .field-label {
    color: #8d857d;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    font-size: 11px;
    font-weight: 600;
  }

  .entity-id-card code,
  .invoice-string code {
    font-family: 'JetBrains Mono', monospace;
    color: #f5efe6;
    word-break: break-all;
  }

  .receive-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.2fr) minmax(320px, 420px);
    gap: 18px;
  }

  .invoice-builder,
  .invoice-preview {
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .field input {
    width: 100%;
    box-sizing: border-box;
    min-height: var(--receive-field-h);
    padding: 0 14px;
    border-radius: var(--receive-field-radius);
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: #211d1a;
    color: #f5efe6;
    font-size: 14px;
  }

  .field input:focus {
    outline: none;
    border-color: #fbbf24;
  }

  .token-field :global(.token-select) {
    width: 100%;
  }

  .token-field :global(.select-trigger) {
    min-height: var(--receive-field-h);
    border-radius: var(--receive-field-radius);
    background: #211d1a;
  }

  .invoice-actions {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
  }

  .primary-inline,
  .secondary-inline {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    border-radius: 10px;
    padding: 11px 14px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .primary-inline {
    background: linear-gradient(180deg, #8d5421, #a16207);
    color: #fff7ed;
    border-color: #ca8a04;
  }

  .secondary-inline {
    background: rgba(255, 255, 255, 0.04);
    color: #f5efe6;
  }

  .secondary-inline:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .qr-header {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: #f5efe6;
    font-weight: 700;
  }

  .qr-image,
  .qr-placeholder {
    width: min(100%, 320px);
    aspect-ratio: 1;
    border-radius: 16px;
    align-self: center;
    background: #0e0c0b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    object-fit: contain;
    display: block;
  }

  .qr-image {
    border: 0;
    border-radius: 0;
    image-rendering: pixelated;
  }

  .qr-placeholder {
    display: grid;
    place-items: center;
    color: #8d857d;
    font-size: 14px;
  }

  .invoice-string {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .invoice-string code {
    display: block;
    max-height: 124px;
    overflow: auto;
    padding: 12px 14px;
    border-radius: 12px;
    background: #211d1a;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .invoice-error {
    color: #f87171;
    font-size: 13px;
  }

  @media (max-width: 980px) {
    .receive-grid {
      grid-template-columns: 1fr;
    }

    .receive-intro {
      flex-direction: column;
      align-items: stretch;
    }
  }
</style>
