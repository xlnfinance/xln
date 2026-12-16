import { createHash } from 'node:crypto';
import { isRecord } from '../../../support/boundary-guards';

type JsonLike = null | boolean | number | string | JsonLike[] | { [key: string]: JsonLike };

const sortJson = (value: unknown): JsonLike => {
  if (value === null) return null;
  if (Array.isArray(value)) return value.map(sortJson);
  if (!isRecord(value)) {
    if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value;
    return String(value ?? '');
  }

  const result: Record<string, JsonLike> = {};
  for (const key of Object.keys(value).sort()) {
    if (key === 'deployVersion' || key === 'networkVersion' || key === 'lastUpdated') continue;
    result[key] = sortJson(value[key]);
  }
  return result;
};

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(sortJson(value))).digest('hex').slice(0, 12);

/**
 * A valueless testnet is redeployed at will, so any change retires the state wallets keep of it.
 * On a real network that state is bound to the contracts of each chain and to nothing else: one
 * digest per chain, so a new RPC address, fee, announcement or chain locks no owner out.
 */
export const computeJurisdictionsNetworkVersion = (
  payload: unknown,
  defaultVersion = '1',
): string => {
  const root = isRecord(payload) ? payload : {};
  const version = String(root['version'] || '').trim() || defaultVersion;
  const chains = Object.values(isRecord(root['jurisdictions']) ? root['jurisdictions'] : {})
    .filter(isRecord)
    .filter(chain => isRecord(chain['contracts']));
  const parts = root['ephemeralTestnet'] === true || chains.length === 0
    ? [digest(payload)]
    : chains.map(chain => digest([chain['chainId'], chain['contracts'], chain['entityRegistryDeploymentBlock']])).sort();
  return `v${version}-${parts.join('.')}`;
};
