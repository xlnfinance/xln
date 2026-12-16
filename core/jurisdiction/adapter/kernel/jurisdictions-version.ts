import { createHash } from 'node:crypto';
import { serializeTaggedJson } from '../../../protocol/serialization';
import { isRecord } from '../../../support/boundary-guards';

const digest = (contracts: unknown): string =>
  createHash('sha256').update(serializeTaggedJson(contracts)).digest('hex').slice(0, 12);

/**
 * The state a wallet keeps is bound to the contracts of each chain and to nothing else: one chain id
 * and contract digest per chain, so no setting, status or added chain costs an owner that state.
 * A chain that starts again gets new keys, therefore new contract addresses and a new version.
 */
export const computeJurisdictionsNetworkVersion = (
  payload: unknown,
  defaultVersion = '1',
): string => {
  const root = isRecord(payload) ? payload : {};
  const version = String(root['version'] || '').trim() || defaultVersion;
  const chains = Object.values(isRecord(root['jurisdictions']) ? root['jurisdictions'] : {})
    .filter(isRecord)
    .filter(chain => isRecord(chain['contracts']) && Object.keys(chain['contracts']).length > 0);
  return `v${version}-${chains.map(chain => `${String(chain['chainId'])}_${digest(chain['contracts'])}`).sort().join('.')}`;
};
