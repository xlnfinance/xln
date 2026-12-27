import { normalizeRuntimeId } from '../../protocol/identity/runtime-id';
import type { RoutedEntityInput, RuntimeReplica } from '../types';

type RuntimeDeliveryInfrastructure = NonNullable<RuntimeReplica['infrastructure']>;

// Starting P2P and releasing catch-up are separate events. The writer and
// its wake-up predicate must agree until the durable outbox can drain.
export const committedOutboxPaused = (state: RuntimeReplica['infrastructure']): boolean =>
  state?.entityInputsReady === false && !state.directEntityInputsDispatch;

/** The Runtime that the recipient's own profile names, signed by that very signer. Null until the profile is here. */
export const resolveSignerBoundRuntime = (
  state: RuntimeReplica['infrastructure'], entityId: string, signerId: string,
): string | null => {
  const route = state?.verifiedProfileRoutes?.get(entityId.toLowerCase());
  return route && route.runtimeSignerId.toLowerCase() === signerId.toLowerCase()
    ? normalizeRuntimeId(route.runtimeId) || null
    : null;
};

/**
 * Pure effective remote target resolution shared between planning and wake readiness.
 * A transport-authenticated remote profile supersedes any persisted runtimeId; a profile
 * claiming our own localRuntimeId is ignored.
 */
export const resolveEffectiveRemoteTarget = (
  localRuntimeIdRaw: string | undefined,
  persistedRaw: string | undefined,
  rawVerifiedRaw: string | undefined,
  rawResolvedRaw?: string | undefined,
): { targetRuntimeId: string; verified: string; resolved: string; spoofedSelf: string } => {
  const localRuntimeId = normalizeRuntimeId(String(localRuntimeIdRaw || ''));
  const persisted = normalizeRuntimeId(String(persistedRaw || ''));
  const rawVerified = normalizeRuntimeId(String(rawVerifiedRaw || ''));
  const rawResolved = normalizeRuntimeId(String(rawResolvedRaw || ''));
  const spoofedSelf = localRuntimeId && rawVerified === localRuntimeId ? rawVerified : '';
  const verified = spoofedSelf ? '' : rawVerified;
  const resolved = localRuntimeId && rawResolved === localRuntimeId ? '' : rawResolved;
  const targetRuntimeId = verified || persisted || resolved || '';
  return { targetRuntimeId, verified, resolved, spoofedSelf };
};

/**
 * A command to the other side of an order between networks moves money there, so it leaves only for a Runtime that the
 * recipient's signed profile names. Profiles live in memory. After a start the command waits in the outbox, as for an
 * absent peer, until the profile arrives and wakes the writer. It must never stop this Runtime.
 */
export const awaitsRecipientProfile = (
  inputs: readonly RoutedEntityInput[], runtimeId: string, signerBoundRuntime: (entityId: string, signerId: string) => string | null,
): boolean => inputs.some(({ entityId, signerId, entityTxs }) =>
  entityTxs?.length === 1 && entityTxs[0]?.type === 'runtimeOutput' && signerBoundRuntime(entityId, signerId) !== runtimeId);

/**
 * One canonical question for the committed network outbox: can this Runtime
 * hand bytes to `runtimeId` right now? The Runtime writer uses it to decide
 * whether a retained output is drainable work; delivery uses it to report a
 * retained output that no readiness edge can ever wake.
 */
export const canDeliverCommittedOutput = (
  state: RuntimeDeliveryInfrastructure,
  runtimeId: string,
  inputs?: readonly RoutedEntityInput[],
): boolean => {
  if (awaitsRecipientProfile(inputs ?? [], runtimeId, (entityId, signerId) =>
    resolveSignerBoundRuntime(state, entityId, signerId))) return false;
  return state.canDeliverEntityInputs
    ? state.canDeliverEntityInputs(runtimeId)
    // `canDeliver` is an optional member of the P2P dispatch contract: a
    // Runtime without that capability can never prove a peer is ready.
    : state.p2p?.canDeliver?.(runtimeId, inputs) === true;
};
