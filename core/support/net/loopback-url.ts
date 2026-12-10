const ALLOWED_PUBLIC_RPC_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

const IPV4_LOOPBACK_RE = /^127\.(?:\d{1,3}\.){2}\d{1,3}$/;
const IPV6_MAPPED_LOOPBACK_HEX_RE = /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)$/;
const IPV6_MAPPED_LOOPBACK_DOT_RE = /^::ffff:(?:127\.(?:\d{1,3}\.){2}\d{1,3}|0\.0\.0\.0)$/;

const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  const bare =
    normalized.startsWith('[') && normalized.endsWith(']')
      ? normalized.slice(1, -1)
      : normalized;
  if (!bare) return false;
  if (bare === 'localhost' || bare.endsWith('.localhost')) return true;
  if (
    bare === '0.0.0.0' ||
    bare === '::1' ||
    bare === '::' ||
    bare === '0:0:0:0:0:0:0:1' ||
    bare === '0:0:0:0:0:0:0:0'
  ) {
    return true;
  }
  if (IPV4_LOOPBACK_RE.test(bare)) return true;
  if (IPV6_MAPPED_LOOPBACK_HEX_RE.test(bare) || IPV6_MAPPED_LOOPBACK_DOT_RE.test(bare)) {
    return true;
  }
  return false;
};

const normalizePreferredHost = (preferredHost: unknown): string => {
  if (typeof preferredHost !== 'string') return 'localhost';
  const trimmed = preferredHost.trim();
  if (!trimmed) return 'localhost';
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
};

export const isLoopbackUrl = (value: string): boolean => {
  if (typeof value !== 'string') return false;
  const raw = value.trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
};

export const normalizeLoopbackUrl = (value: string, preferredHost = 'localhost'): string => {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw) return raw;
  try {
    const parsed = new URL(raw);
    if (!isLoopbackHostname(parsed.hostname)) {
      return parsed.toString();
    }
    parsed.hostname = normalizePreferredHost(preferredHost);
    return parsed.toString();
  } catch {
    return raw;
  }
};

export const toPublicRpcUrl = (value: string, defaultValue = '/rpc'): string => {
  const fallback =
    typeof defaultValue === 'string' && defaultValue.trim().length > 0
      ? defaultValue.trim()
      : '/rpc';
  if (typeof value !== 'string') return fallback;
  const raw = value.trim();
  if (!raw) return fallback;
  if (raw.startsWith('/')) {
    if (raw.startsWith('//') || raw.startsWith('/\\')) return fallback;
    return raw;
  }
  try {
    const parsed = new URL(raw);
    if (!ALLOWED_PUBLIC_RPC_PROTOCOLS.has(parsed.protocol)) return fallback;
    return isLoopbackHostname(parsed.hostname) ? fallback : raw;
  } catch {
    return fallback;
  }
};
