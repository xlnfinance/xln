<script lang="ts">
import { onMount } from 'svelte';
import type { EntityReadView } from '#lib/components/Entity/core/entity-panel-types.ts';

import type {
  EnvSnapshot,
  JAdapter,
  RuntimeReplica,
  XLNModule,
} from "@xln/core/node/api/public/runtime-module";
import { isNumberedEntity, toEntityId } from "@xln/core/node/api/public/runtime-module";

import { getXLN, submitEntityInputs } from "#lib/stores/xlnStore.ts";
import { toasts } from "#lib/stores/ui/toastStore.ts";
import { requireRuntimeEnv } from "../core/entity-panel-model";
import type { ExternalToken } from "../assets/entity-asset-catalog";
import OwnershipPanel from "./OwnershipPanel.svelte";
import {
  buildBoardActivationInput,
  buildBoardProposalInput,
  buildEntityShareReleaseInput,
  projectEntityShareTokens,
  readPendingBoard,
  type PendingBoard,
} from "./ownership-flow";

export let entityName: string;
export let entityId: string;
export let signerId: string;
export let replica: EntityReadView;
export let activeReplicas: Map<string, EntityReadView> | null;
export let entityNames: Map<string, string>;
export let externalTokens: ExternalToken[];
export let onchainReserves: Map<number, bigint>;
export let activeIsLive: boolean;
export let runtimeEnv: RuntimeReplica | EnvSnapshot | null;
export let runtimeModuleAvailable: boolean;
export let resolveEntitySigner: (entityId: string, reason: string) => string;
export let resolveJAdapter: (xln: XLNModule, env: RuntimeReplica, context: string) => JAdapter;
export let reportDiagnostic: (message: string, details?: unknown) => void;

let busy = false;
let error = "";
let takeoverTargetId = "";
let pendingBoard: PendingBoard | null = null;
let targetPendingBoard: PendingBoard | null | undefined;

const errorMessage = (value: unknown, defaultMessage: string): string =>
  value instanceof Error && value.message ? value.message : defaultMessage;

$: isNumbered = (() => {
  if (!runtimeModuleAvailable || !entityId) return false;
  try {
    return isNumberedEntity(toEntityId(entityId));
  } catch {
    return false;
  }
})();
$: shareTokens = isNumbered
  ? projectEntityShareTokens(toEntityId(entityId), externalTokens, onchainReserves)
  : [];
$: actionState = replica.state.entityRegistryActionState ?? null;
$: pendingAction = actionState?.pending ?? null;
$: pendingRelease = pendingAction?.payload.kind === "releaseControlShares"
  ? pendingAction
  : null;
$: takeoverTargets = (() => {
  const currentEntityId = entityId.toLowerCase();
  const currentSignerId = signerId.toLowerCase();
  const currentProvider = String(replica.state.config.jurisdiction?.entityRegistryAddress || "").toLowerCase();
  const candidates = new Map<string, { entityId: string; name: string }>();
  for (const candidate of activeReplicas?.values() ?? []) {
    const candidateEntityId = String(candidate.state.entityId || candidate.entityId || "").toLowerCase();
    const candidateSigner = String(candidate.signerId || "").toLowerCase();
    const provider = String(candidate.state.config.jurisdiction?.entityRegistryAddress || "").toLowerCase();
    if (
      !candidateEntityId
      || candidateEntityId === currentEntityId
      || candidateSigner !== currentSignerId
      || !candidate.state.config.validators.some(validator => validator.toLowerCase() === currentSignerId)
      || !currentProvider
      || provider !== currentProvider
    ) continue;
    candidates.set(candidateEntityId, {
      entityId: candidateEntityId,
      name: entityNames.get(candidateEntityId) || candidateEntityId,
    });
  }
  return [...candidates.values()].sort((left, right) => left.name.localeCompare(right.name));
})();
$: { takeoverTargetId; targetPendingBoard = undefined; }
$: if (takeoverTargetId && !takeoverTargets.some(target => target.entityId === takeoverTargetId)) {
  takeoverTargetId = "";
  targetPendingBoard = undefined;
}

const requireTakeoverTarget = (targetEntityId: string): EntityReadView => {
  const normalizedTarget = toEntityId(targetEntityId);
  const currentSignerId = signerId.toLowerCase();
  const target = activeReplicas?.get(`${normalizedTarget}:${currentSignerId}`)
    ?? [...(activeReplicas?.values() ?? [])].find(candidate => (
      String(candidate.state.entityId || candidate.entityId || "").toLowerCase() === normalizedTarget
      && String(candidate.signerId || "").toLowerCase() === currentSignerId
    ));
  if (!target) throw new Error(`CONTROL_TAKEOVER_TARGET_REPLICA_MISSING:${normalizedTarget}:${currentSignerId}`);
  if (!target.state.config.validators.some(validator => validator.toLowerCase() === currentSignerId)) {
    throw new Error(`CONTROL_TAKEOVER_MINORITY_VALIDATOR_REQUIRED:${normalizedTarget}:${currentSignerId}`);
  }
  return target;
};

const readPending = async (targetEntityId: string): Promise<PendingBoard | null> => {
  const xln = await getXLN();
  const jadapter = resolveJAdapter(xln, requireRuntimeEnv(runtimeEnv, "pending-board"), "pending-board");
  return readPendingBoard(jadapter, toEntityId(targetEntityId));
};

const refreshOwnPending = async (ownEntityId: string): Promise<void> => {
  try {
    const next = await readPending(ownEntityId);
    if (ownEntityId === entityId) pendingBoard = next;
  } catch (cause) {
    error = errorMessage(cause, "The company's pending board could not be read");
  }
};
// A replacement appears with a frame of this company, and becomes due with time alone.
$: ownBoardVersion = isNumbered && activeIsLive ? `${entityId}:${replica.state.height}` : "";
$: if (ownBoardVersion) void refreshOwnPending(entityId);
else pendingBoard = null;
onMount(() => {
  const timer = setInterval(() => {
    if (pendingBoard && pendingBoard.now < pendingBoard.readyAt) void refreshOwnPending(entityId);
  }, 15_000);
  return () => clearInterval(timer);
});

const runBoardAction = async (failure: string, work: () => Promise<void>): Promise<void> => {
  busy = true;
  error = "";
  try {
    await work();
  } catch (cause) {
    error = errorMessage(cause, failure);
    toasts.error(error);
  } finally {
    busy = false;
  }
};

const refreshTakeover = (targetEntityId: string): Promise<void> =>
  runBoardAction("The target board could not be read", async () => {
    targetPendingBoard = await readPending(requireTakeoverTarget(targetEntityId).state.entityId);
  });

const proposeTakeover = (targetEntityId: string): Promise<void> =>
  runBoardAction("The new board could not be proposed", async () => {
    const target = requireTakeoverTarget(targetEntityId);
    const targetId = toEntityId(target.state.entityId);
    const proposerSignerId = resolveEntitySigner(entityId, "control-takeover-propose").toLowerCase();
    const jadapter = resolveJAdapter(await getXLN(), requireRuntimeEnv(runtimeEnv, "control-takeover-propose"), "control-takeover-propose");
    const newDirector = signerId.toLowerCase();
    await submitEntityInputs([buildBoardProposalInput({
      entityId: toEntityId(entityId),
      signerId: proposerSignerId,
      targetEntityId: targetId,
      board: { threshold: 1n, validators: [newDirector], shares: { [newDirector]: 1n } },
      currentValidators: target.state.config.validators,
      actionNonce: BigInt(await jadapter.entityRegistry.controlActionNonces(targetId)) + 1n,
    })]);
    toasts.info("The new board is proposed");
  });

const completeReplacement = (targetEntityId: string): Promise<void> =>
  runBoardAction("The replacement could not be completed", async () => {
    await submitEntityInputs([buildBoardActivationInput({
      entityId: toEntityId(entityId),
      signerId: resolveEntitySigner(entityId, "board-activate"),
      targetEntityId: toEntityId(targetEntityId),
    })]);
    toasts.info("The new board takes over once the Jurisdiction confirms it");
  });

const releaseTreasuryShares = async (): Promise<void> => {
  if (!runtimeModuleAvailable) throw new Error("ENTITY_SHARE_RUNTIME_MODULE_UNAVAILABLE");
  const normalizedEntityId = toEntityId(entityId);
  const currentSignerId = resolveEntitySigner(normalizedEntityId, "entity-share-release");
  const depositoryAddress = String(replica.state.config.jurisdiction?.depositoryAddress || "");
  busy = true;
  error = "";
  try {
    await submitEntityInputs([buildEntityShareReleaseInput({
      entityId: normalizedEntityId,
      signerId: currentSignerId,
      depositoryAddress,
    })]);
    toasts.info("Entity share issuance submitted to the board");
  } catch (cause) {
    error = errorMessage(cause, "Entity share issuance failed");
    reportDiagnostic("Entity share issuance failed", { error });
    toasts.error(error);
  } finally {
    busy = false;
  }
};
</script>

<OwnershipPanel
  {entityName}
  {entityId}
  {isNumbered}
  {activeIsLive}
  boardThreshold={replica.state.config.threshold}
  boardMemberCount={replica.state.config.validators.length}
  {shareTokens}
  releasePendingHash={pendingRelease?.actionHash ?? ""}
  releasePendingNonce={pendingRelease?.actionNonce ?? null}
  releaseConfirmedNonce={actionState?.confirmedNonce ?? 0n}
  releaseBlocked={pendingAction !== null && pendingRelease === null}
  {busy}
  {error}
  takeoverTargets={takeoverTargets}
  bind:takeoverTargetId
  {signerId}
  currentValidators={replica.state.config.validators}
  {pendingBoard}
  {targetPendingBoard}
  targetValidators={activeReplicas && takeoverTargetId ? requireTakeoverTarget(takeoverTargetId).state.config.validators : []}
  onReleaseShares={releaseTreasuryShares}
  onRefreshTakeover={refreshTakeover}
  onProposeTakeover={proposeTakeover}
  onCompleteReplacement={completeReplacement}
/>
