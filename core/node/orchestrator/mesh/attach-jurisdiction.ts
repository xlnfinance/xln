import type { JAdapter } from '../../../jurisdiction/adapter/types';
import { assertJStackAddressMatch } from '../../../jurisdiction/adapter/operations/stack-binding';
import { getJurisdictionIdentityRef } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { requireJurisdictionChainId } from '../../../jurisdiction/machine/jurisdiction-stack';
import { attachLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import type { RuntimeReplica } from '../../../runtime/types';

export function attachManagedJurisdiction(
  role: 'HUB' | 'MM',
  env: RuntimeReplica,
  jadapter: JAdapter,
  rpcUrl: string,
): void {
  const name = env.activeJurisdiction || env.state.jReplicas.keys().next().value;
  if (!name) throw new Error(`${role}_JURISDICTION_REPLICA_MISSING:active`);
  const replica = env.state.jReplicas.get(name);
  if (!replica) throw new Error(`${role}_JURISDICTION_REPLICA_MISSING:${name}`);

  // Restore selects transport by exact stack without rewriting committed rpcs.
  const [singleReplicaRpc] = replica.rpcs ?? [];
  const boundRpc =
    env.infrastructure?.trustedJurisdictionRpcUrls?.get(getJurisdictionIdentityRef(replica).toLowerCase()) ??
    (replica.rpcs?.length === 1 && singleReplicaRpc ? singleReplicaRpc : '');
  const expectedRpc = boundRpc ? new URL(boundRpc).toString() : '';
  const actualRpc = new URL(rpcUrl).toString();
  const actualChainId = requireJurisdictionChainId(jadapter.chainId, `${role}_JADAPTER_CHAIN_ID_INVALID`);
  if (Number(replica.chainId) !== actualChainId || expectedRpc !== actualRpc) {
    throw new Error(
      `${role}_JADAPTER_IDENTITY_MISMATCH:${name}:` +
        `chain=${String(replica.chainId)}/${actualChainId}:rpc=${expectedRpc || 'missing'}/${actualRpc}`,
    );
  }
  const bindings = [
    ['account', replica.contracts?.account, jadapter.addresses.account],
    ['depository', replica.contracts?.depository, jadapter.addresses.depository],
    ['entity_registry', replica.contracts?.entityRegistry, jadapter.addresses.entityRegistry],
    ['clause_evaluator', replica.contracts?.clauseEvaluator, jadapter.addresses.clauseEvaluator],
  ] as const;
  for (const [contract, expected, actual] of bindings) {
    assertJStackAddressMatch(`${name}:${contract}`, expected, actual);
  }
  attachLiveJAdapter(env, name, jadapter);
}
