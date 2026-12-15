import type { RuntimeReplica, XLNModule } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeInput } from '@xln/core/runtime/types';
import { deriveJurisdictionSignerIndex } from '@xln/core/jurisdiction/machine/config/signer-derivation';
import { deriveAddress, walletSignerIndex } from './keys';

/**
 * The address this wallet signs with on one network: its own HD path there, or the
 * primary path where only that one already holds an Entity. Invariant: the answer
 * always passes `walletSignerIndex`, so a backup can re-derive it from the seed.
 */
export function walletSignerOn(env: RuntimeReplica, seed: string, jurisdiction: string): string {
  const own = deriveAddress(seed, deriveJurisdictionSignerIndex(jurisdiction));
  const primary = deriveAddress(seed, 0);
  const local = new Set([...env.state.eReplicas.values()]
    .filter(replica => replica.state.config.jurisdiction?.name === jurisdiction)
    .map(replica => replica.signerId.toLowerCase()));
  return local.has(primary) && !local.has(own) ? primary : own;
}

/** Local authority comes from this seed's exact EOA, never from a peer's validator list. */
export function prepareWalletSignerKeys(
  xln: Pick<XLNModule, 'prewarmNumericSigners' | 'getCachedSignerPrivateKey'>,
  seed: string,
  env: RuntimeReplica,
  input?: RuntimeInput,
): void {
  const owners = [...env.state.eReplicas.values()].map(replica => ({
    address: replica.signerId.toLowerCase(),
    jurisdiction: replica.state.config.jurisdiction?.name ?? '',
  }));
  for (const tx of input?.runtimeTxs ?? [])
    if (tx.type === 'importReplica')
      owners.push({ address: tx.signerId.toLowerCase(), jurisdiction: tx.data.config.jurisdiction?.name ?? '' });
  const labels = new Set<string>();
  for (const owner of owners) {
    if (xln.getCachedSignerPrivateKey(seed, owner.address)) continue;
    const index = walletSignerIndex(seed, owner.address, owner.jurisdiction);
    if (index !== null) labels.add(String(index + 1));
  }
  if (labels.size) xln.prewarmNumericSigners(seed, [...labels]);
}
