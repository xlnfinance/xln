const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]', '::', '[::]']);
const IPV4_LOOPBACK_RE = /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_MAPPED_LOOPBACK_RE = /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))$/;

const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  if (normalized.endsWith('.localhost')) return true;
  if (IPV4_LOOPBACK_RE.test(normalized)) return true;
  const bare = normalized.startsWith('[') && normalized.endsWith(']')
    ? normalized.slice(1, -1)
    : normalized;
  return bare === '::1' || bare === '::' || IPV6_MAPPED_LOOPBACK_RE.test(bare);
};

export const isLoopbackUrl = (value: string): boolean => {
  const raw = String(value || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
};

export const normalizeLoopbackUrl = (value: string, preferredHost = 'localhost'): string => {
  const raw = String(value || '').trim();
  if (!raw) return raw;
  try {
    const parsed = new URL(raw);
    if (!isLoopbackHostname(parsed.hostname)) {
      return parsed.toString();
    }
    parsed.hostname = preferredHost;
    return parsed.toString();
  } catch {
    return raw;
  }
};

export const toPublicRpcUrl = (value: string, defaultValue = '/rpc'): string => {
  const raw = String(value || '').trim();
  if (!raw) return defaultValue;
  if (raw.startsWith('/')) return raw;
  return isLoopbackUrl(raw) ? defaultValue : raw;
};
