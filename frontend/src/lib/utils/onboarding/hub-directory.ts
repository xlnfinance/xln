import { isUnknownRecord as record, rejectExtraKeys, requireFiniteNumber, requireString, requireUnknownRecord } from '../boundary/index';

// Relay availability is a display hint. Only committed or verified gossip
// roles may determine a credit limit, an account clock or a transfer.
export type HubDirectoryEntry = {
  entityId: string;
  name: string;
  online: boolean;
  /** Run by the server that returned this list; any other hub named itself. */
  operator: boolean;
  jurisdictionName?: string;
  chainId?: number;
  depositoryAddress?: string;
  /** Optional public testnet measurements. Never input to routing or accounting. */
  links?: readonly unknown[];
  routing?: { peers: number; reachable: number; outCapacity: string; recommended: boolean };
  /** Published by the hub in its own profile. Display only; a signed profile decides what is paid. */
  routingFeePPM?: number;
};

type PublicHubResponse = {
  ok: true;
  count: number;
  serverTime: number;
  hubs: Array<{
    entityId: string;
    roleSource: 'operator-config' | 'verified-gossip-profile';
    metadata: {
      isHub: true;
      jurisdiction?: { name: string; chainId?: number; depositoryAddress?: string; entityRegistryAddress?: string };
    };
  }>;
};

/** Onboarding uses only the hub identity, role source and jurisdiction.
 * Routing estimates and testnet links belong exclusively to the directory display. */
export const decodePublicHubResponse = (value: unknown): PublicHubResponse => {
  const payload = requireUnknownRecord(value, 'PUBLIC_HUB_RESPONSE_INVALID');
  rejectExtraKeys(payload, ['ok', 'count', 'serverTime', 'hubs'], 'PUBLIC_HUB_RESPONSE_EXTRA_FIELD');
  if (payload['ok'] !== true || !Array.isArray(payload['hubs'])) throw new Error('PUBLIC_HUB_RESPONSE_SHAPE_INVALID');
  const hubs = payload['hubs'].map((value) => {
    const hub = requireUnknownRecord(value, 'PUBLIC_HUB_INVALID');
    rejectExtraKeys(hub, ['entityId', 'runtimeId', 'name', 'bio', 'website', 'wsUrl', 'publicAccounts', 'metadata', 'lastUpdated', 'online', 'roleSource', 'routing', 'routingFeePPM', 'links'], 'PUBLIC_HUB_EXTRA_FIELD');
    const metadata = requireUnknownRecord(hub['metadata'], 'PUBLIC_HUB_METADATA_INVALID');
    rejectExtraKeys(metadata, ['isHub', 'jurisdiction'], 'PUBLIC_HUB_METADATA_EXTRA_FIELD');
    if (metadata['isHub'] !== true || (hub['roleSource'] !== 'operator-config' && hub['roleSource'] !== 'verified-gossip-profile')) throw new Error('PUBLIC_HUB_AUTHORITY_INVALID');
    const rawJurisdiction = metadata['jurisdiction'];
    let jurisdiction: PublicHubResponse['hubs'][number]['metadata']['jurisdiction'];
    if (rawJurisdiction !== undefined) {
      const item = requireUnknownRecord(rawJurisdiction, 'PUBLIC_HUB_JURISDICTION_INVALID');
      rejectExtraKeys(item, ['name', 'chainId', 'depositoryAddress', 'entityRegistryAddress'], 'PUBLIC_HUB_JURISDICTION_EXTRA_FIELD');
      jurisdiction = {
        name: requireString(item['name'], 'PUBLIC_HUB_JURISDICTION_NAME_INVALID'),
        ...(item['chainId'] === undefined ? {} : { chainId: requireFiniteNumber(item['chainId'], 'PUBLIC_HUB_JURISDICTION_CHAIN_ID_INVALID') }),
        ...(item['depositoryAddress'] === undefined ? {} : { depositoryAddress: requireString(item['depositoryAddress'], 'PUBLIC_HUB_JURISDICTION_DEPOSITORY_INVALID') }),
        ...(item['entityRegistryAddress'] === undefined ? {} : { entityRegistryAddress: requireString(item['entityRegistryAddress'], 'PUBLIC_HUB_JURISDICTION_PROVIDER_INVALID') }),
      };
    }
    const decoded: PublicHubResponse['hubs'][number] = {
      entityId: requireString(hub['entityId'], 'PUBLIC_HUB_ENTITY_ID_INVALID'),
      roleSource: hub['roleSource'] === 'operator-config' ? 'operator-config' : 'verified-gossip-profile',
      metadata: { isHub: true, ...(jurisdiction === undefined ? {} : { jurisdiction }) },
    };
    return decoded;
  });
  return { ok: true, count: requireFiniteNumber(payload['count'], 'PUBLIC_HUB_COUNT_INVALID'), serverTime: requireFiniteNumber(payload['serverTime'], 'PUBLIC_HUB_SERVER_TIME_INVALID'), hubs };
};

function readRouting(value: unknown, online: boolean): HubDirectoryEntry['routing'] {
  if (!record(value) || value['tokenId'] !== 1) return;
  const { peers, reachable, outCapacity, recommended } = value;
  if (typeof peers !== 'number' || !Number.isSafeInteger(peers) || peers < 0 ||
      typeof reachable !== 'number' || !Number.isSafeInteger(reachable) || reachable < peers ||
      typeof outCapacity !== 'string' || !/^(0|[1-9][0-9]{0,80})$/.test(outCapacity)) return;
  return { peers, reachable, outCapacity, recommended: online && peers > 0 && outCapacity !== '0' && recommended === true };
}

export function parseHubDirectory(payload: unknown): HubDirectoryEntry[] {
  if (!record(payload) || !Array.isArray(payload['hubs'])) throw new Error('HUBS_RESPONSE_INVALID');
  const hubs: HubDirectoryEntry[] = [];
  const ids = new Set<string>();
  for (const raw of payload['hubs']) {
    if (!record(raw) || typeof raw['entityId'] !== 'string' || !/^0x[0-9a-f]{64}$/i.test(raw['entityId'])) continue;
    const entityId = raw['entityId'].toLowerCase();
    if (ids.has(entityId)) throw new Error('HUB_DIRECTORY_DUPLICATE');
    ids.add(entityId);
    const meta = raw['metadata'];
    const jur = record(meta) && record(meta['jurisdiction']) ? meta['jurisdiction'] : {};
    const online = raw['online'] === true;
    const routing = readRouting(raw['routing'], online);
    const fee = raw['routingFeePPM'];
    hubs.push({
      entityId, online,
      operator: raw['roleSource'] === 'operator-config',
      name: typeof raw['name'] === 'string' && raw['name'].trim() ? raw['name'].trim() : 'Hub',
      ...(typeof jur['name'] === 'string' ? { jurisdictionName: jur['name'].trim() } : {}),
      ...(typeof jur['chainId'] === 'number' && Number.isSafeInteger(jur['chainId']) && jur['chainId'] > 0 ? { chainId: jur['chainId'] } : {}),
      ...(typeof jur['depositoryAddress'] === 'string' && /^0x[0-9a-f]{40}$/i.test(jur['depositoryAddress'])
        ? { depositoryAddress: jur['depositoryAddress'] } : {}),
      ...(routing ? { routing } : {}),
      ...(typeof fee === 'number' && Number.isFinite(fee) && fee >= 0 ? { routingFeePPM: fee } : {}),
      ...(online && raw['roleSource'] === 'operator-config' && Array.isArray(raw['links']) ? { links: raw['links'] } : {}),
    });
  }
  return hubs.sort((a, b) => Number(b.online) - Number(a.online));
}

/** An own node works, but the site did not give it the list of hubs. */
export class HubListUnavailable extends Error {
  constructor() {
    super('The testnet did not answer, so its hubs cannot be listed now.');
  }
}

export async function loadHubDirectory(apiBase: string, signal: AbortSignal): Promise<HubDirectoryEntry[]> {
  const response = await fetch(new URL('/api/hubs?includeOffline=1', apiBase), { cache: 'no-store', referrerPolicy: 'no-referrer', signal });
  if (response.status === 502) {
    const failure = requireUnknownRecord(await response.json(), 'HUB_DIRECTORY_FAILURE_INVALID');
    if (failure['code'] === 'HUBS_PROXY_FAILED') throw new HubListUnavailable();
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseHubDirectory(await response.json());
}

export function hubDirectoryLabel({ online, operator, routing }: HubDirectoryEntry): string {
  if (!online) return 'Offline';
  const owner = operator ? 'Run by this site · ' : '';
  if (!routing) return `${owner}Online · connectivity unknown`;
  if (!routing.peers) return `${owner}Online · no confirmed USDC links`;
  const units = BigInt(routing.outCapacity) / 1_000_000n;
  const amount = units > 0n ? units.toLocaleString('en-US') : routing.outCapacity === '0' ? '0' : '<1';
  return owner + (routing.recommended ? 'Recommended · ' : '') +
    `${routing.peers} direct · ${routing.reachable} within two hops · ≈${amount} USDC capacity incl. credit · reported by relay`;
}
