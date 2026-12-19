import { resolveCanonicalEntityBoardShares } from '../../../entity/auth/authorization';
import { generateLazyEntityId } from '../../../entity/factory';
import { sameJurisdictionIdentity } from '../../../jurisdiction/machine/jurisdiction-runtime';
import type { RuntimeReplica } from '../../types';

/** Match the configured EOA against the current single-signer lazy board and
 * the Runtime's imported stack. Technical Runtime identity is independent.
 */
export const getHostedWalletBindings = (env: RuntimeReplica, wallet: string) =>
  Array.from(env.state.eReplicas.values()).flatMap(replica => {
    const { state } = replica;
    const { config } = state;
    const jurisdiction = config.jurisdiction;
    if (replica.signerId.toLowerCase() !== wallet || config.validators.length !== 1 || !jurisdiction) return [];
    const share = resolveCanonicalEntityBoardShares(config).bySigner.get(wallet);
    if (share !== config.threshold) return [];
    if (generateLazyEntityId([{ name: wallet, weight: share }], share).toLowerCase() !== state.entityId) return [];
    const bound = Array.from(env.state.jReplicas.values()).some(
      j =>
        sameJurisdictionIdentity(j, jurisdiction) &&
        j.contracts?.entityProvider?.toLowerCase() === jurisdiction.entityProviderAddress?.toLowerCase(),
    );
    if (!bound || !jurisdiction.chainId || !jurisdiction.depositoryAddress || !jurisdiction.entityProviderAddress)
      return [];
    return [
      {
        replica,
        jurisdictionName: jurisdiction.name,
        entityId: state.entityId,
        chainId: jurisdiction.chainId,
        boardWeight: share,
        depositoryAddress: jurisdiction.depositoryAddress,
        entityProviderAddress: jurisdiction.entityProviderAddress,
      },
    ];
  });
