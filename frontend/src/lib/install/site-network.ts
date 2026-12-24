import { VALUELESS_CHAIN_IDS } from '@xln/core/jurisdiction/adapter/chain-ids';
import { readJsonUnknown, requireUnknownRecord } from '#lib/utils/boundary/index.ts';

/** True when every network of this server is a test network. */
export async function servesOnlyTestnets(): Promise<boolean> {
  try {
    const response = await fetch('/api/jurisdictions', { cache: 'no-store', signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error('SITE_NETWORKS_UNAVAILABLE');
    const payload = requireUnknownRecord(await readJsonUnknown(response), 'SITE_NETWORKS_INVALID');
    const chainIds = Object.values(requireUnknownRecord(payload['jurisdictions'], 'SITE_NETWORKS_INVALID'))
      .map(entry => requireUnknownRecord(entry, 'SITE_NETWORK_INVALID')['chainId']);
    return chainIds.length > 0 && chainIds.every(id => typeof id === 'number' && VALUELESS_CHAIN_IDS.has(id));
  } catch {
    // Without an answer the page promises no test money.
    return false;
  }
}
