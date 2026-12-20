import { isUnknownRecord as record } from '../boundary/index';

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
    hubs.push({
      entityId, online,
      operator: raw['roleSource'] === 'operator-config',
      name: typeof raw['name'] === 'string' && raw['name'].trim() ? raw['name'].trim() : 'Hub',
      ...(typeof jur['name'] === 'string' ? { jurisdictionName: jur['name'].trim() } : {}),
      ...(typeof jur['chainId'] === 'number' && Number.isSafeInteger(jur['chainId']) && jur['chainId'] > 0 ? { chainId: jur['chainId'] } : {}),
      ...(typeof jur['depositoryAddress'] === 'string' && /^0x[0-9a-f]{40}$/i.test(jur['depositoryAddress'])
        ? { depositoryAddress: jur['depositoryAddress'] } : {}),
      ...(routing ? { routing } : {}),
      ...(online && raw['roleSource'] === 'operator-config' && Array.isArray(raw['links']) ? { links: raw['links'] } : {}),
    });
  }
  return hubs.sort((a, b) => Number(b.online) - Number(a.online));
}

export async function loadHubDirectory(apiBase: string, signal: AbortSignal): Promise<HubDirectoryEntry[]> {
  const response = await fetch(new URL('/api/hubs?includeOffline=1', apiBase), { cache: 'no-store', referrerPolicy: 'no-referrer', signal });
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
