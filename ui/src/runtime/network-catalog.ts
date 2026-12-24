import { decodeNetworkLogo, type NetworkLogo } from '@xln/core/jurisdiction/adapter/kernel/network-logo';
import { requireBoundaryRecord, requireString } from '@xln/core/protocol/boundary-validation';

/** What the configuration of this site says about one network. The wallet knows nothing about a network by itself. */
export type NetworkInfo = {
  name: string;
  chainId: number;
  /** The coin that pays for its fees. */
  currency: string;
  /** False: it is named, but nothing runs there yet. */
  open: boolean;
  logo?: NetworkLogo;
};
export type NetworkCatalog = ReadonlyMap<string, NetworkInfo>;

/** `open` are the keys of the networks that this site really serves. A bad entry is refused, never shown half. */
export function decodeNetworkCatalog(jurisdictions: unknown, open: ReadonlySet<string>): NetworkCatalog {
  const networks = Object.entries(requireBoundaryRecord(jurisdictions, 'NETWORK_CATALOG_INVALID')).map(([key, raw]): [string, NetworkInfo] => {
    const code = `NETWORK_INVALID:${key}`;
    const entry = requireBoundaryRecord(raw, code);
    const name = requireString(entry['name'], `${code}:name`);
    const chainId = entry['chainId'];
    if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(`${code}:chainId`);
    return [name, {
      name,
      chainId,
      currency: requireString(entry['currency'], `${code}:currency`),
      open: open.has(key),
      ...(entry['logo'] === undefined ? {} : { logo: decodeNetworkLogo(entry['logo'], `${code}:logo`) }),
    }];
  });
  const catalog = new Map(networks);
  // Balances, Accounts and signing keys of a network are found by its name.
  if (catalog.size !== networks.length) throw new Error('NETWORK_NAME_TAKEN_TWICE');
  return catalog;
}
