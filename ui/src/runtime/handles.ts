import { isAddress, verifyMessage } from 'ethers';
import { normalizeXlnHandle } from '../../../frontend/src/lib/utils/xlnInvoice';
import { isFullEntityId } from '../../../frontend/src/lib/components/Entity/workspace/entity-panel-options';

export { normalizeXlnHandle };

const HANDLE_DIRECTORY_DOMAIN = 'xln:handle-directory:v1';
const DIRECTORY_TIMEOUT_MS = 4_000;

export type SignedHandleDirectoryRecord = {
  handle: string;
  entityId: string;
  foundationSig: string;
  signerId: string;
  expiresAt: number;
};

export type KnownHandleProfile = {
  entityId: string;
  label?: string | undefined;
  name?: string | undefined;
  handle?: string | undefined;
};

export type HandleDirectoryLookupFn = (
  handle: string,
) => Promise<SignedHandleDirectoryRecord | null | undefined> | SignedHandleDirectoryRecord | null | undefined;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type HandleDirectoryOptions = {
  lookup?: HandleDirectoryLookupFn | undefined;
  directoryUrl?: string | undefined;
  trustedSigners?: readonly string[] | undefined;
  nowMs?: number | undefined;
  fetchImpl?: FetchLike | undefined;
};

export type HandleResolution = {
  handle: string;
  entityId: string;
  source: 'directory' | 'gossip' | 'none';
  verified: boolean;
  ambiguous: boolean;
  candidates: string[];
  record?: SignedHandleDirectoryRecord;
};

export function configuredHandleDirectoryUrl(): string | null {
  const raw = String(import.meta.env['VITE_XLN_HANDLE_DIRECTORY_URL'] ?? '').trim();
  return raw || null;
}

function configuredDirectorySigners(): string[] {
  const raw = String(import.meta.env['VITE_XLN_DIRECTORY_SIGNERS'] ?? '').trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(entry => isAddress(entry));
}

export function buildHandleDirectoryMessage(record: {
  handle: string;
  entityId: string;
  signerId: string;
  expiresAt: number;
}): string {
  const normalized = normalizeXlnHandle(record.handle);
  if (!normalized) throw new Error('HANDLE_DIRECTORY_INVALID_HANDLE');
  return [
    HANDLE_DIRECTORY_DOMAIN,
    normalized,
    record.entityId.trim().toLowerCase(),
    record.signerId.trim().toLowerCase(),
    String(record.expiresAt),
  ].join('|');
}

export function verifyHandleDirectoryRecord(
  value: unknown,
  options: { expectedHandle?: string; trustedSigners?: readonly string[] | undefined; nowMs?: number | undefined } = {},
): SignedHandleDirectoryRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const handle = typeof raw['handle'] === 'string' ? normalizeXlnHandle(raw['handle']) : null;
  if (!handle) return null;
  if (options.expectedHandle) {
    const expected = normalizeXlnHandle(options.expectedHandle);
    if (!expected || handle !== expected) return null;
  }
  const entityId = typeof raw['entityId'] === 'string' ? raw['entityId'].trim().toLowerCase() : '';
  const signerId = typeof raw['signerId'] === 'string' ? raw['signerId'].trim().toLowerCase() : '';
  const foundationSig = typeof raw['foundationSig'] === 'string' ? raw['foundationSig'].trim() : '';
  const expiresAt = typeof raw['expiresAt'] === 'number' ? raw['expiresAt'] : NaN;
  const nowMs = options.nowMs ?? Date.now();
  if (!isFullEntityId(entityId) || !isAddress(signerId) || !foundationSig) return null;
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowMs) return null;

  let recovered = '';
  try {
    recovered = verifyMessage(
      buildHandleDirectoryMessage({ handle, entityId, signerId, expiresAt }),
      foundationSig,
    ).toLowerCase();
  } catch {
    return null;
  }
  if (!recovered || recovered !== signerId) return null;

  const allowlist = (options.trustedSigners ?? configuredDirectorySigners()).map(entry => entry.trim().toLowerCase());
  // A record that only proves its own signature proves nothing: with no trusted signers configured, none is accepted.
  if (!allowlist.includes(recovered)) return null;

  return { handle, entityId, foundationSig, signerId, expiresAt };
}

async function fetchDirectoryRecord(
  baseUrl: string,
  normalizedHandle: string,
  fetchImpl: FetchLike,
): Promise<unknown> {
  const endpoint = baseUrl.includes('{handle}')
    ? baseUrl.replace('{handle}', encodeURIComponent(normalizedHandle))
    : new URL(encodeURIComponent(normalizedHandle), baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DIRECTORY_TIMEOUT_MS);
  try {
    const response = await fetchImpl(endpoint, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function resolveHandleFromProfiles(
  handle: string,
  knownProfiles: readonly KnownHandleProfile[],
): HandleResolution {
  const normalized = normalizeXlnHandle(handle);
  if (!normalized) {
    return { handle: '', entityId: '', source: 'none', verified: false, ambiguous: false, candidates: [] };
  }
  const matches = new Set<string>();
  for (const profile of knownProfiles) {
    const entityId = String(profile.entityId || '').trim().toLowerCase();
    if (!isFullEntityId(entityId)) continue;
    const candidates = [profile.handle, profile.label, profile.name];
    if (candidates.some(value => typeof value === 'string' && normalizeXlnHandle(value.trim()) === normalized)) {
      matches.add(entityId);
    }
  }
  const list = [...matches];
  const [onlyMatch] = list;
  if (list.length === 1 && onlyMatch) {
    return { handle: normalized, entityId: onlyMatch, source: 'gossip', verified: false, ambiguous: false, candidates: list };
  }
  return {
    handle: normalized,
    entityId: '',
    source: 'none',
    verified: false,
    ambiguous: list.length > 1,
    candidates: list,
  };
}

/**
 * Resolve a `@handle` via Foundation/Relay signed directory first when configured,
 * falling back to live signed gossip profiles without guessing on ambiguity.
 */
export async function resolveXlnHandle(
  handle: string,
  knownProfiles: readonly KnownHandleProfile[],
  directoryLookup?: HandleDirectoryLookupFn | HandleDirectoryOptions,
): Promise<HandleResolution> {
  const normalized = normalizeXlnHandle(handle);
  if (!normalized) {
    return { handle: '', entityId: '', source: 'none', verified: false, ambiguous: false, candidates: [] };
  }
  const options: HandleDirectoryOptions = typeof directoryLookup === 'function'
    ? { lookup: directoryLookup }
    : (directoryLookup ?? {});

  let candidateRecord: unknown = null;
  if (options.lookup) {
    try {
      candidateRecord = await options.lookup(normalized);
    } catch {
      candidateRecord = null;
    }
  } else {
    const url = options.directoryUrl?.trim() || configuredHandleDirectoryUrl();
    if (url) {
      candidateRecord = await fetchDirectoryRecord(url, normalized, options.fetchImpl ?? fetch);
    }
  }

  const verified = verifyHandleDirectoryRecord(candidateRecord, {
    expectedHandle: normalized,
    trustedSigners: options.trustedSigners,
    nowMs: options.nowMs,
  });
  if (verified) {
    return {
      handle: normalized,
      entityId: verified.entityId,
      source: 'directory',
      verified: true,
      ambiguous: false,
      candidates: [verified.entityId],
      record: verified,
    };
  }

  return resolveHandleFromProfiles(normalized, knownProfiles);
}
