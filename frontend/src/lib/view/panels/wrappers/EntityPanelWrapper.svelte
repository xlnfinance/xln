<script lang="ts">
  /**
   * EntityPanelWrapper - Dockview adapter for EntityWorkspace
   *
   * Wraps the existing EntityPanel component for use in /view Dockview workspace.
   * Child components read canonical state from xlnStore.
   *
   * Now includes TimeSlider for per-panel time-travel controls.
   *
   * @license AGPL-3.0
   * Copyright (C) 2025 XLN Finance
   */

  import type { Writable } from 'svelte/store';
  import EntityWorkspace from '#lib/components/Entity/workspace/EntityWorkspace.svelte';
  import type { EntityWorkspaceRuntimeFrameContext } from '#lib/components/Entity/core/runtime-frame-context.ts';
  import type { EntityWorkspaceEmbeddedRuntimeContext } from '#lib/components/Entity/core/embedded-runtime-context.ts';
  import type { Tab } from '#lib/types/ui.ts';
  import type { RuntimeReplica, EnvSnapshot } from '@xln/core/node/api/public/runtime-module';
  import { runtimeControllerHandle } from '#lib/stores/runtimeControllerStore.ts';
  import type { EntityOpenAction } from '#lib/view/utils/panelBridge.ts';

  // Props from Dockview panel params (Svelte 5 runes syntax)
  let {
    entityId = '',
    entityName = '',
    signerId = '',
    runtimeFrameEnv = undefined,
    runtimeFrameHistory = undefined,
    runtimeFrameTimeIndex = undefined,
    runtimeFrameIsLive = undefined,
    initialAction = undefined,
  }: {
    entityId?: string;
    entityName?: string;
    signerId?: string;
    runtimeFrameEnv?: Writable<RuntimeReplica | null>;
    runtimeFrameHistory?: Writable<EnvSnapshot[]>;
    runtimeFrameTimeIndex?: Writable<number>;
    runtimeFrameIsLive?: Writable<boolean>;
    initialAction?: EntityOpenAction;
  } = $props();

  const localTab: Tab = $derived({
    id: `entity-${entityId.slice(0, 8)}`,
    title: entityName || entityId,
    entityId,
    signerId: signerId || entityId,
    jurisdiction: 'browservm',
    isActive: true,
  });

  const isRemoteRuntime = $derived.by<boolean>(() => $runtimeControllerHandle.mode === 'remote');
  const activeEnv = $derived.by<RuntimeReplica | null>(() => {
    if (isRemoteRuntime) return null;
    return runtimeFrameEnv ? ($runtimeFrameEnv ?? null) : null;
  });
  const activeHistory = $derived.by<EnvSnapshot[]>(() => runtimeFrameHistory ? ($runtimeFrameHistory ?? []) : []);
  const activeTimeIndex = $derived.by<number>(() => runtimeFrameTimeIndex ? ($runtimeFrameTimeIndex ?? -1) : -1);
  const activeIsLive = $derived.by<boolean>(() => runtimeFrameIsLive ? ($runtimeFrameIsLive ?? true) : true);
  let mountedRemoteRuntimeId = $state('');
  $effect(() => {
    if (!isRemoteRuntime) {
      mountedRemoteRuntimeId = '';
      return;
    }
    if ($runtimeControllerHandle.status === 'connected' && $runtimeControllerHandle.runtimeId) {
      mountedRemoteRuntimeId = $runtimeControllerHandle.runtimeId;
    }
  });
  const canMountWorkspace = $derived.by<boolean>(() =>
    Boolean(
      activeEnv ||
      (
        isRemoteRuntime &&
        mountedRemoteRuntimeId &&
        mountedRemoteRuntimeId === $runtimeControllerHandle.runtimeId
      ),
    ),
  );

  function goToLive(): void {
    runtimeFrameTimeIndex?.set(-1);
    runtimeFrameIsLive?.set(true);
  }

  function resolveLiveEnv(): RuntimeReplica | null {
    return isRemoteRuntime ? null : activeEnv;
  }

  const runtimeFrameContext = $derived.by<EntityWorkspaceRuntimeFrameContext>(() => ({
    envRevision: '',
    timeIndex: activeTimeIndex,
    isLive: activeIsLive,
    onGoToLive: goToLive,
  }));

  const embeddedRuntimeContext = $derived.by<EntityWorkspaceEmbeddedRuntimeContext>(() => ({
    env: activeEnv,
    liveEnv: activeEnv,
    liveEnvResolver: resolveLiveEnv,
    history: activeHistory,
  }));

</script>

<div class="entity-panel-wrapper">
  <!-- Entity workspace content only - time machine is in global TimeMachine bar -->
  {#if canMountWorkspace}
    <EntityWorkspace
      tab={localTab}
      {initialAction}
      {runtimeFrameContext}
      {embeddedRuntimeContext}
    />
  {/if}
</div>

<style>
  .entity-panel-wrapper {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #1e1e1e;
  }

  /* Override EntityWorkspace styles for Dockview context */
  .entity-panel-wrapper :global(.entity-workspace) {
    flex: 1;
    border: none;
    border-radius: 0;
    min-width: unset;
    max-width: unset;
    height: 100%;
    overflow: auto;
  }
</style>
