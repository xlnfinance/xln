<!-- Classic supports one local signer. The shared wallet owns the invitation and signature review. -->
<script lang="ts">
  import { isTronChainId } from '@xln/core/node/api/public/runtime-module';
  import { deriveInitialBoardSeed } from '@xln/core/runtime/registration/entity-creation/crypto';
  import { getXLN, registerActiveNumberedEntities, submitRuntimeInput } from '../../../stores/xlnStore';
  import { errorLog } from '../../../stores/errorLogStore';
  import { runtimeControllerHandle } from '../../../stores/runtimeControllerStore';
  import { activeRuntime } from '../../../stores/vault/vaultStore';
  import { generateLazyEntityIdPreview } from '../../../utils/identity/lazyEntityId';
  import { Shield, Hash, UsersRound, Zap } from 'lucide-svelte';
  import {
    emptyFormationRuntimeProjection,
    hasProjectedEntityId,
    type FormationRuntimeProjection,
  } from './formation-runtime-projection';

  export let onCreated: ((entityId: string) => void) | undefined = undefined;
  export let runtimeProjection: FormationRuntimeProjection = emptyFormationRuntimeProjection();

  let entityType: 'numbered' | 'lazy' = 'numbered';
  let entityName = '';
  let selectedJurisdiction = '';
  let creating = false;
  let error = '';
  let success = '';

  $: vault = $activeRuntime;
  $: mySignerAddress = vault?.signers?.[vault.activeSignerIndex]?.address.trim().toLowerCase() || '';
  $: jurisdictions = runtimeProjection.jurisdictions;
  $: selectableJurisdictions = entityType === 'numbered'
    ? jurisdictions.filter(jurisdiction => !isTronChainId(Number(jurisdiction.chainId)))
    : jurisdictions;
  $: if (!selectableJurisdictions.some(jurisdiction => jurisdiction.name === selectedJurisdiction)) {
    selectedJurisdiction = selectableJurisdictions[0]?.name || '';
  }

  let quorumHash = '';
  let previewError = '';
  $: {
    try {
      quorumHash = entityType === 'lazy' && mySignerAddress
        ? generateLazyEntityIdPreview([{ name: mySignerAddress, weight: 1 }], 1n)
        : '';
      previewError = '';
    } catch (cause) {
      quorumHash = '';
      previewError = cause instanceof Error ? cause.message : String(cause);
    }
  }

  async function createEntity() {
    if (creating) return;
    // Classic registration committed the exact entered name. Trimming it would change a retry's intent ID.
    const name = entityName;
    const localSignerId = mySignerAddress;
    const jurisdiction = selectableJurisdictions.find(j => j.name === selectedJurisdiction);
    const runtimeId = vault?.id;
    const kind = entityType;
    creating = true;
    error = '';
    success = '';
    try {
      if (!name.trim() || name.length > 256) throw new Error('Enter a name with 1 to 256 characters.');
      if (!jurisdiction) throw new Error('Select a connected jurisdiction.');
      const xln = await getXLN();
      if (!xln || !vault?.seed || !runtimeId || vault.id !== runtimeId || !localSignerId || mySignerAddress !== localSignerId) {
        throw new Error('Unlock the original wallet and signer.');
      }
      if ($runtimeControllerHandle.mode !== 'embedded') {
        throw new Error('Create entities on the device hosting this runtime.');
      }
      const members = [{ name: localSignerId, weight: 1 }];
      let entityId: string;
      if (kind === 'lazy') {
        entityId = xln.generateLazyEntityId(members, 1n);
        if (hasProjectedEntityId(runtimeProjection, entityId)) throw new Error('This personal entity already exists.');
        const { config } = xln.createLazyEntity(name, members, 1n, jurisdiction);
        await submitRuntimeInput({
          runtimeTxs: [xln.importEntity({
            entityId,
            signerId: localSignerId,
            entitySeed: vault.seed,
            data: { config, isProposer: true, profileName: name },
          })],
          entityInputs: [],
        }, { expectedRuntimeId: runtimeId });
      } else {
        const { chainId, entityRegistryAddress: registry } = jurisdiction;
        if (!chainId || !registry || isTronChainId(chainId)) throw new Error('Select a network with an entity registry.');
        const entitySeed = deriveInitialBoardSeed(xln.canonicalEntitySeed(vault.seed), {
          chainId, registry, name, members, threshold: 1,
        });
        const registration = await registerActiveNumberedEntities({
          jurisdictionRef: jurisdiction.name,
          payerSignerId: localSignerId,
          entities: [{ name, profileName: name, validators: members, threshold: 1n, localSignerId, entitySeed }],
        }, runtimeId);
        const creation = registration.entities[0];
        if (!creation?.imported) throw new Error('NUMBERED_ENTITY_REGISTRATION_RESULT_MISSING');
        entityId = creation.entityId;
      }
      success = `Entity created: ${entityId}`;
      onCreated?.(entityId);
      resetForm();
    } catch (err) {
      errorLog.log('Entity creation failed', 'Formation Panel', { kind, selectedJurisdiction });
      error = err instanceof Error ? err.message : 'Creation failed';
    } finally {
      creating = false;
    }
  }

  function resetForm() {
    entityName = '';
    entityType = 'numbered';
  }
</script>

<div class="formation-panel" data-testid="entity-formation-panel">
  <header class="panel-header">
    <div>
      <p class="eyebrow">New subject</p>
      <h3>Create Entity</h3>
      <p class="header-copy">Every person, company, and hub starts as the same Entity.</p>
    </div>
  </header>

  <div class="field">
    <div class="field-label">1 · Jurisdiction</div>
    {#if selectableJurisdictions.length === 0}
      <div class="empty-hint">
        {entityType === 'numbered'
          ? 'Numbered registration is not available on the connected jurisdictions.'
          : 'No jurisdictions available. Add one first.'}
      </div>
    {:else}
      <div class="jurisdiction-list">
        {#each selectableJurisdictions as j}
          <button
            class="jurisdiction-option"
            class:active={selectedJurisdiction === j.name}
            on:click={() => selectedJurisdiction = j.name}
          >
            <Shield size={14} />
            <span class="j-name">{j.name}</span>
            {#if j.chainId}
              <span class="j-chain">#{j.chainId}</span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
  </div>

  <div class="field">
    <div class="field-label">2 · Entity name</div>
    <input type="text" bind:value={entityName} maxlength="256" placeholder="e.g., ACME" />
    <p class="field-hint">Save a new encrypted wallet backup after registration. Your passphrase alone cannot restore this organization.</p>
  </div>

  <div class="field">
    <div class="field-label">3 · Signing policy</div>
    <div class="personal-signer" data-testid="formation-personal">
      <small>Single signer · 1 of 1</small>
      <code>{mySignerAddress || 'Unlock a wallet first'}</code>
    </div>
    <a class="shared-board" data-testid="formation-shared" data-sveltekit-reload href="/ui/">
      <UsersRound size={16} /> Open the wallet for a shared board ↗
    </a>
    <p class="field-hint">For two or more signers, open Manage → Ownership in the test wallet. Each invited signer must approve the board before registration.</p>
  </div>

  <details class="advanced">
    <summary>Advanced identity settings</summary>
    <div class="advanced-content">
      <div class="field">
        <div class="field-label">Registration</div>
        <div class="type-selector">
          <button class="type-option" class:active={entityType === 'numbered'} on:click={() => entityType = 'numbered'}>
            <Hash size={16} /><span>Numbered</span><small>Registered on-chain</small>
          </button>
          <button class="type-option" class:active={entityType === 'lazy'} on:click={() => entityType = 'lazy'}>
            <Zap size={16} /><span>Lazy</span><small>Board hash identity</small>
          </button>
        </div>
      </div>
      {#if entityType === 'lazy'}
        <div class="preview-box">
          <div class="preview-label">Canonical Board Hash</div>
          <code>{quorumHash}</code>
          <small>This hash becomes your entity ID</small>
        </div>
      {/if}
    </div>
  </details>

  {#if previewError}
    <div class="message error">{previewError}</div>
  {/if}

  {#if error}
    <div class="message error">{error}</div>
  {/if}
  {#if success}
    <div class="message success">{success}</div>
  {/if}

  <div class="actions">
    <button class="btn-secondary" on:click={resetForm}>Clear</button>
    <button
      class="btn-create"
      on:click={createEntity}
      disabled={creating || !entityName.trim() || !selectedJurisdiction || !mySignerAddress || Boolean(previewError)}
    >
      {creating ? 'Creating...' : 'Create Entity'}
    </button>
  </div>
</div>

<style>
  .formation-panel {
    display: flex;
    flex-direction: column;
    gap: 20px;
    width: min(100%, 760px);
    margin: 0 auto;
    padding: clamp(18px, 3vw, 28px);
    box-sizing: border-box;
    border: 1px solid color-mix(in srgb, var(--theme-border, #27272a) 78%, transparent);
    border-radius: 18px;
    background: color-mix(in srgb, var(--theme-surface, #18181b) 72%, transparent);
  }

  .panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .panel-header h3 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--theme-text-primary, #e4e4e7);
  }

  .eyebrow, .header-copy { margin: 0; }
  .eyebrow {
    color: var(--theme-accent, #fbbf24);
    font-size: 9px;
    font-weight: 700;
    letter-spacing: .12em;
    text-transform: uppercase;
  }
  .header-copy {
    margin-top: 5px;
    color: var(--theme-text-muted, #71717a);
    font-size: 11px;
  }

  /* Fields */
  .field {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .field-label {
    font-size: 11px;
    font-weight: 500;
    color: var(--theme-text-secondary, #a1a1aa);
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .field input[type="text"] {
    padding: 10px 12px;
    background: color-mix(in srgb, var(--theme-input-bg, #09090b) 88%, transparent);
    border: 1px solid color-mix(in srgb, var(--theme-input-border, #27272a) 82%, transparent);
    border-radius: 6px;
    color: var(--theme-text-primary, #e4e4e7);
    font-size: 13px;
  }

  .field input:focus {
    outline: none;
    border-color: var(--theme-input-focus, #fbbf24);
  }

  .field-hint {
    margin: 0;
    font-size: 11px;
    color: var(--theme-text-muted, #71717a);
  }

  .type-selector {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }

  .type-option {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 12px 8px;
    background: color-mix(in srgb, var(--theme-surface, #18181b) 88%, transparent);
    border: 1px solid color-mix(in srgb, var(--theme-border, #27272a) 76%, transparent);
    border-radius: 8px;
    color: var(--theme-text-secondary, #a1a1aa);
    font-size: 12px;
    cursor: pointer;
    transition: all 0.15s;
  }

  .type-option small {
    font-size: 9px;
    color: var(--theme-text-muted, #71717a);
  }

  .type-option:hover {
    border-color: color-mix(in srgb, var(--theme-border, #27272a) 84%, white 16%);
  }

  .type-option.active {
    border-color: color-mix(in srgb, var(--theme-accent, #fbbf24) 68%, transparent);
    background: color-mix(in srgb, var(--theme-accent, #fbbf24) 12%, transparent);
    color: var(--theme-accent, #fbbf24);
  }

  .type-option.active small {
    color: color-mix(in srgb, var(--theme-accent, #fbbf24) 78%, #7c2d12);
  }

  .personal-signer {
    display: grid;
    gap: 6px;
    padding: 12px;
    border: 1px solid color-mix(in srgb, var(--theme-border, #27272a) 76%, transparent);
    border-radius: 8px;
    background: color-mix(in srgb, var(--theme-surface, #18181b) 88%, transparent);
  }

  .personal-signer small { color: var(--theme-text-muted, #71717a); font-size: 10px; text-transform: uppercase; }
  .personal-signer code { color: var(--theme-text-secondary, #a1a1aa); font-size: 11px; overflow-wrap: anywhere; }

  .empty-hint {
    padding: 16px;
    text-align: center;
    color: var(--theme-text-muted, #71717a);
    font-size: 12px;
    background: color-mix(in srgb, var(--theme-surface, #18181b) 88%, transparent);
    border-radius: 8px;
  }

  .jurisdiction-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .jurisdiction-option {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    background: color-mix(in srgb, var(--theme-surface, #18181b) 88%, transparent);
    border: 1px solid color-mix(in srgb, var(--theme-border, #27272a) 76%, transparent);
    border-radius: 6px;
    color: var(--theme-text-secondary, #a1a1aa);
    font-size: 13px;
    cursor: pointer;
    text-align: left;
    transition: all 0.15s;
  }

  .jurisdiction-option:hover {
    border-color: color-mix(in srgb, var(--theme-border, #27272a) 84%, white 16%);
  }

  .jurisdiction-option.active {
    border-color: color-mix(in srgb, var(--theme-accent, #fbbf24) 68%, transparent);
    background: color-mix(in srgb, var(--theme-accent, #fbbf24) 12%, transparent);
    color: var(--theme-accent, #fbbf24);
  }

  .j-name {
    flex: 1;
    font-weight: 500;
  }

  .j-chain {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--theme-text-muted, #71717a);
  }

  .shared-board {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 40px;
    color: var(--theme-accent, #fbbf24);
    font-size: 14px;
    text-underline-offset: 3px;
  }

  .advanced {
    padding: 12px 14px;
    border: 1px solid color-mix(in srgb, var(--theme-border, #27272a) 76%, transparent);
    border-radius: 10px;
  }

  .advanced summary {
    cursor: pointer;
    color: var(--theme-text-secondary, #a1a1aa);
    font-size: 11px;
    font-weight: 600;
  }

  .advanced-content {
    display: grid;
    gap: 14px;
    margin-top: 14px;
  }

  .preview-box {
    padding: 12px;
    background: color-mix(in srgb, var(--theme-surface, #18181b) 88%, transparent);
    border: 1px solid color-mix(in srgb, var(--theme-border, #27272a) 76%, transparent);
    border-radius: 8px;
  }

  .preview-label {
    display: block;
    font-size: 10px;
    color: var(--theme-text-muted, #71717a);
    text-transform: uppercase;
    margin-bottom: 6px;
  }

  .preview-box code {
    display: block;
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    color: #22c55e;
    word-break: break-all;
  }

  .preview-box small {
    display: block;
    font-size: 10px;
    color: var(--theme-text-muted, #71717a);
    margin-top: 6px;
  }

  .message {
    padding: 10px 12px;
    border-radius: 6px;
    font-size: 12px;
  }

  .message.error {
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.3);
    color: #ef4444;
  }

  .message.success {
    background: rgba(34, 197, 94, 0.1);
    border: 1px solid rgba(34, 197, 94, 0.3);
    color: #22c55e;
  }

  /* Actions */
  .actions {
    display: flex;
    gap: 8px;
  }

  .btn-secondary {
    padding: 10px 16px;
    background: color-mix(in srgb, var(--theme-surface, #18181b) 88%, transparent);
    border: 1px solid color-mix(in srgb, var(--theme-border, #27272a) 76%, transparent);
    border-radius: 6px;
    color: var(--theme-text-secondary, #a1a1aa);
    font-size: 12px;
    cursor: pointer;
  }

  .btn-secondary:hover {
    border-color: color-mix(in srgb, var(--theme-border, #27272a) 84%, white 16%);
  }

  .btn-create {
    flex: 1;
    padding: 12px;
    background: linear-gradient(135deg, #15803d, #166534);
    border: none;
    border-radius: 6px;
    color: #dcfce7;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.15s;
  }

  .btn-create:hover:not(:disabled) {
    background: linear-gradient(135deg, #16a34a, #15803d);
  }

  .btn-create:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  @media (max-width: 560px) {
    .formation-panel { padding: 16px; border-radius: 14px; }
    .type-selector { grid-template-columns: 1fr; }
  }
</style>
