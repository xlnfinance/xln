import { accountInputProposal } from '../../account/consensus/flush';
import { crossJurisdictionRouteSigner } from '../../extensions/cross-j/boundary';
import { resolveCertifiedAccountCounterpartyProposer } from '../delivery/topology/account-counterparty-route';
import { getLocalSignerPrivateKey } from '../../account/crypto';
import { isObserver } from '../../entity/consensus/authority/board-seats';
import { getEntityLeaderState, isEntityActiveLeader } from '../../entity/consensus/leader';
import type { AccountInput } from '../../types/account';
import type { EntityOutput, EntityReplica } from '../../entity/types';
import type { RuntimeReplica } from '../types';
import type { EntityTx } from '../../types/entity-tx';

const REPLAY_OUTPUT_SIGNER_HINTS = Symbol.for('xln.runtime.replay.output-signer-hints');

type RuntimeStateWithReplaySignerHints = RuntimeReplica & {
  [REPLAY_OUTPUT_SIGNER_HINTS]?: ReadonlyMap<string, string>;
};

export const installReplayOutputSignerHints = (env: RuntimeReplica, hints: ReadonlyMap<string, string>): void => {
  const canonical = new Map<string, string>();
  for (const [rawEntityId, rawSignerId] of hints) {
    const entityId = String(rawEntityId || '')
      .trim()
      .toLowerCase();
    const signerId = String(rawSignerId || '')
      .trim()
      .toLowerCase();
    if (!entityId || !signerId) {
      throw new Error('REPLAY_OUTPUT_SIGNER_HINT_INVALID');
    }
    canonical.set(entityId, signerId);
  }
  Object.defineProperty(env, REPLAY_OUTPUT_SIGNER_HINTS, {
    value: canonical,
    configurable: true,
    enumerable: false,
    writable: false,
  });
};

export const clearReplayOutputSignerHints = (env: RuntimeReplica): void => {
  const transient: RuntimeStateWithReplaySignerHints = env;
  delete transient[REPLAY_OUTPUT_SIGNER_HINTS];
};

const replayOutputSignerHint = (env: RuntimeReplica, entityId: string): string | null => {
  const transient: RuntimeStateWithReplaySignerHints = env;
  const hints = transient[REPLAY_OUTPUT_SIGNER_HINTS];
  return hints instanceof Map ? String(hints.get(entityId) || '') || null : null;
};

/** Cross-j ownership is pinned to the Entity's canonical default proposer. */
export const resolveEntityDefaultProposerId = (
  env: RuntimeReplica,
  entityId: string,
  context: string,
): string => {
  const target = String(entityId || '').trim().toLowerCase();
  const local = new Set<string>();
  for (const replica of env.state.eReplicas.values()) {
    if (String(replica.entityId || '').trim().toLowerCase() !== target) continue;
    const signerId = String(replica.state.config.validators[0] || '').trim().toLowerCase();
    if (signerId) local.add(signerId);
  }
  if (local.size > 1) throw new Error(`DEFAULT_PROPOSER_CONFLICT:${context}:entityId=${entityId}`);
  const localSigner = local.values().next().value as string | undefined;
  if (localSigner) return localSigner;
  const verifiedSigner = String(
    env.infrastructure?.verifiedProfileRoutes?.get(target)?.runtimeSignerId || '',
  ).trim().toLowerCase();
  if (verifiedSigner) return verifiedSigner;
  throw new Error(`DEFAULT_PROPOSER_RESOLUTION_FAILED:${context}:entityId=${entityId}`);
};

/**
 * Resolve which local signer may emit a committed Entity output.
 *
 * Sparse-WAL replay runs before gossip/network infrastructure is attached.
 * The atomically hashed WAL record already contains the durable outbox, so its
 * exact signer hint is valid local routing evidence. The hint never enters
 * Runtime/Entity/Account consensus state and is cleared after each replayed
 * Runtime frame.
 */
const tryResolveEntityProposerId = (env: RuntimeReplica, entityId: string): string | null => {
  const targetEntityId = String(entityId || '').toLowerCase();
  let localKeyReplicaCandidate: string | null = null;
  let configuredLeaderCandidate: string | null = null;
  let verifiedRouteCandidate: string | null = null;

  for (const [replicaKey, replica] of env.state.eReplicas.entries()) {
    const keyParts = String(replicaKey).split(':');
    const keyEntityId = String(keyParts[0] || '').toLowerCase();
    const replicaEntityId = String(replica.entityId || '').toLowerCase();
    if (replicaEntityId !== targetEntityId && keyEntityId !== targetEntityId) {
      continue;
    }

    const replicaSignerId = String(replica.signerId || keyParts[1] || '').trim();
    const configuredValidators = replica.state.config.validators || [];
    if (isEntityActiveLeader(replica) && replicaSignerId && getLocalSignerPrivateKey(env, replicaSignerId)) {
      return replicaSignerId;
    }
    // What the own wallet of an observer sends to the company goes to the device of a member.
    if (!localKeyReplicaCandidate && replicaSignerId && !isObserver(env, replica) && getLocalSignerPrivateKey(env, replicaSignerId)) {
      localKeyReplicaCandidate = replicaSignerId;
    }
    if (!configuredLeaderCandidate) {
      configuredLeaderCandidate = getEntityLeaderState(replica.state).activeValidatorId || configuredValidators[0] || null;
    }
  }

  verifiedRouteCandidate = env.infrastructure?.verifiedProfileRoutes?.get(targetEntityId)?.runtimeSignerId ?? null;

  if (localKeyReplicaCandidate) return localKeyReplicaCandidate;
  if (configuredLeaderCandidate && getLocalSignerPrivateKey(env, configuredLeaderCandidate)) {
    return configuredLeaderCandidate;
  }
  const replayHint = replayOutputSignerHint(env, targetEntityId);
  if (replayHint) return replayHint;
  if (verifiedRouteCandidate) return verifiedRouteCandidate;
  if (configuredLeaderCandidate) return configuredLeaderCandidate;

  return null;
};

export const resolveEntityProposerId = (env: RuntimeReplica, entityId: string, context: string): string => {
  const resolved = tryResolveEntityProposerId(env, entityId);
  if (resolved) return resolved;
  throw new Error(`SIGNER_RESOLUTION_FAILED: ${context} entityId=${entityId}`);
};

const nestedAccountInputs = (txs: readonly EntityTx[]): AccountInput[] =>
  txs.flatMap((tx): AccountInput[] => {
    if (tx.type === 'accountInput') return [tx.data];
    return [];
  });

const entityOutputAccountInput = (output: EntityOutput): AccountInput | null => {
  const inputs = output.entityTxs ? nestedAccountInputs(output.entityTxs) : [];
  if (inputs.length > 1) {
    throw new Error(
      `ENTITY_OUTPUT_ACCOUNT_ROUTE_AMBIGUOUS:${output.entityId}:${inputs.length}`,
    );
  }
  return inputs[0] ?? null;
};

const resolveCrossJRouteSignerId = (
  accountInput: AccountInput,
  targetEntityId: string,
): string | null => {
  const proposal = accountInputProposal(accountInput);
  if (!proposal) return null;
  const signers = new Set<string>();
  for (const tx of proposal.frame.accountTxs) {
    if (tx.type !== 'cross_pull_lock') continue;
    const signer = crossJurisdictionRouteSigner(tx.data.route, targetEntityId);
    if (signer) signers.add(signer);
  }
  const [soleSigner] = signers;
  return signers.size === 1 && soleSigner ? soleSigner : null;
};

/**
 * Bind a committed Entity output to one validator replica.
 *
 * Entity consensus has already certified destination Entity plus payload.
 * Runtime may use local keys, certified Account evidence, encrypted-recipient
 * hints or replay metadata to choose the transport route. The chosen signer is
 * then stored in the Runtime frame and remains invisible externally until that
 * frame's WAL commit succeeds.
 */
export const resolveEntityOutputSignerId = async (
  env: RuntimeReplica,
  sourceReplica: EntityReplica,
  output: EntityOutput,
): Promise<string> => {
  if (output.signerId !== undefined) return output.signerId.toLowerCase();

  const accountInput = entityOutputAccountInput(output);
  if (accountInput) {
    const sourceAccount = sourceReplica.state.accounts.get(output.entityId);
    if (!sourceAccount) {
      throw new Error(
        `ENTITY_OUTPUT_SOURCE_ACCOUNT_MISSING:${sourceReplica.entityId}:${output.entityId}`,
      );
    }
    const certifiedSigner = await resolveCertifiedAccountCounterpartyProposer(
      env,
      sourceReplica.state,
      sourceAccount,
      output.entityId,
    );
    if (certifiedSigner) return certifiedSigner;
  }

  // Prefer fresh current-board gossip/replay/local evidence before falling back
  // to the signer embedded in a Cross-J route (which may predate a rotation).
  const resolved = tryResolveEntityProposerId(env, output.entityId);
  if (resolved) return resolved;
  if (accountInput) {
    const crossJSigner = resolveCrossJRouteSignerId(accountInput, output.entityId);
    if (crossJSigner) return crossJSigner;
  }

  throw new Error(
    `SIGNER_RESOLUTION_FAILED: Entity output ${sourceReplica.entityId}->${output.entityId} entityId=${output.entityId}`,
  );
};
