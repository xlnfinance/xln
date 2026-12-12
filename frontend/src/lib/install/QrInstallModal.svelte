<script lang="ts">
  import { onDestroy } from 'svelte';
  import QRCode from 'qrcode';
  import { Check, Copy, X } from 'lucide-svelte';
  import { MOBILE_QR_TARGETS } from './platforms.ts';

  interface Props {
    open: boolean;
    onClose: () => void;
  }

  let { open, onClose }: Props = $props();
  let selectedId = $state<(typeof MOBILE_QR_TARGETS)[number]['id']>('install');
  let qrDataUrl = $state('');
  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  let activeTarget = $derived(
    MOBILE_QR_TARGETS.find(item => item.id === selectedId) ?? MOBILE_QR_TARGETS[0],
  );

  $effect(() => {
    if (!open) return;
    let active = true;
    QRCode.toDataURL(activeTarget.url, {
      margin: 2,
      width: 220,
      color: { dark: '#0A0A0A', light: '#F5F5F5' },
    })
      .then((url) => {
        if (active) qrDataUrl = url;
      })
      .catch(() => {
        if (active) qrDataUrl = '';
      });
    return () => {
      active = false;
    };
  });

  const handleKeydown = (event: KeyboardEvent): void => {
    if (open && event.key === 'Escape') onClose();
  };

  const copyTargetUrl = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(activeTarget.url);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
    copied = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied = false;
    }, 1400);
  };

  onDestroy(() => clearTimeout(copyTimer));
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div
    class="qr-backdrop"
    role="presentation"
    onclick={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}
  >
    <div
      class="qr-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-modal-title"
      data-testid="install-qr-modal"
    >
      <header>
        <div>
          <span class="qr-eyebrow">Mobile Quick Launch</span>
          <h3 id="qr-modal-title">Scan on phone</h3>
        </div>
        <button type="button" class="qr-close" onclick={onClose} aria-label="Close QR dialog">
          <X size={16} />
        </button>
      </header>

      <div class="qr-tabs" role="tablist" aria-label="Mobile link target">
        {#each MOBILE_QR_TARGETS as item}
          <button
            type="button"
            role="tab"
            aria-selected={selectedId === item.id}
            class:selected={selectedId === item.id}
            onclick={() => {
              selectedId = item.id;
            }}
          >
            {item.label}
          </button>
        {/each}
      </div>

      <div class="qr-frame">
        {#if qrDataUrl}
          <img src={qrDataUrl} alt={`QR code for ${activeTarget.url}`} width="220" height="220" />
        {:else}
          <div class="qr-placeholder">Generating QR...</div>
        {/if}
      </div>

      <p class="qr-note">{activeTarget.note}</p>

      <div class="qr-url-row">
        <code>{activeTarget.url}</code>
        <button type="button" onclick={copyTargetUrl} aria-label="Copy mobile URL">
          {#if copied}<Check size={14} />{:else}<Copy size={14} />{/if}
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  .qr-backdrop {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: grid;
    place-items: center;
    padding: 20px;
    background: rgba(4, 5, 4, 0.78);
    backdrop-filter: blur(10px);
  }

  .qr-dialog {
    width: min(100%, 380px);
    padding: 22px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 18px;
    background: #141414;
    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.65);
    color: #f5f5f5;
  }

  header {
    display: flex;
    justify-content: space-between;
    align-items: start;
    gap: 12px;
  }

  .qr-eyebrow {
    display: block;
    color: #a3e635;
    font: 600 10px/1.2 ui-monospace, monospace;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }

  h3 {
    margin: 6px 0 0;
    font-size: 20px;
    font-weight: 560;
    letter-spacing: -0.02em;
  }

  .qr-close {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 9px;
    color: #a1a1aa;
    background: #1b1b1d;
    cursor: pointer;
  }

  .qr-tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
    margin-top: 16px;
    padding: 4px;
    border-radius: 11px;
    background: #0c0c0d;
    border: 1px solid rgba(255, 255, 255, 0.06);
  }

  .qr-tabs button {
    padding: 8px 10px;
    border: 0;
    border-radius: 8px;
    color: #8e8e93;
    background: transparent;
    font-size: 12px;
    font-weight: 560;
    cursor: pointer;
  }

  .qr-tabs button.selected {
    color: #0a0a0a;
    background: #a3e635;
  }

  .qr-frame {
    display: grid;
    place-items: center;
    margin: 16px auto;
    padding: 14px;
    width: fit-content;
    border-radius: 14px;
    background: #f5f5f5;
  }

  .qr-frame img {
    display: block;
    border-radius: 6px;
  }

  .qr-placeholder {
    width: 220px;
    height: 220px;
    display: grid;
    place-items: center;
    color: #52525b;
    font: 500 12px ui-monospace, monospace;
  }

  .qr-note {
    margin: 0;
    color: #8e8e93;
    font-size: 12px;
    line-height: 1.45;
    text-align: center;
  }

  .qr-url-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 14px;
    padding: 9px 12px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: #0b0b0c;
  }

  .qr-url-row code {
    color: #e4e4e7;
    font: 500 12px/1.3 ui-monospace, monospace;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .qr-url-row button {
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: 7px;
    color: #0a0a0a;
    background: #a3e635;
    cursor: pointer;
  }
</style>
