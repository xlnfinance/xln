import { createHash } from 'node:crypto';
import { serializeTaggedJson } from '../../../protocol/serialization';
import { isRecord } from '../../../support/boundary-guards';

/** Written by the release or derived from the rest: they describe the file, not the network. */
const NOT_NETWORK = new Set(['deployVersion', 'networkVersion', 'lastUpdated']);

const digest = (value: unknown): string =>
  createHash('sha256').update(serializeTaggedJson(value, NOT_NETWORK)).digest('hex').slice(0, 12);

/**
 * A valueless testnet is redeployed at will, so any change retires the state wallets keep of it.
 * On a real network that state is bound to the contracts of each chain and to nothing else: one
 * chain id and contract digest per chain, so no setting, status or added chain locks an owner out.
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
  const parts = root['ephemeralTestnet'] === true || chains.length === 0
    ? [digest(payload)]
    : chains.map(chain => `${String(chain['chainId'])}_${digest(chain['contracts'])}`).sort();
  return `v${version}-${parts.join('.')}`;
};
