const PRIVATE_EXACT_PATHS = new Set([
  '/api/info',
  '/api/account/status',
  '/api/hub/account-status',
  '/api/health/full',
  '/api/reset',
  '/api/runtime-import',
  '/api/stack-manager/status',
]);

const PRIVATE_PREFIXES = ['/api/control', '/api/debug'] as const;

const normalizeAccessPathname = (rawPathname: string): string | null => {
  if (typeof rawPathname !== 'string' || rawPathname.length === 0) return null;
  let decoded = rawPathname;
  for (let pass = 0; pass < 2; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (decoded.includes('\0')) return null;

  const unified = decoded.replace(/\\/g, '/');
  const resolved: string[] = [];
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      resolved.pop();
      continue;
    }
    resolved.push(segment.toLowerCase());
  }
  return `/${resolved.join('/')}`;
};

const hasFullHealthFlag = (searchParams: URLSearchParams): boolean => {
  for (const [key, value] of searchParams.entries()) {
    if (key.toLowerCase() === 'full' && value.trim() === '1') {
      return true;
    }
  }
  return false;
};

export const requiresLocalNodeOperator = (url: URL): boolean => {
  if (!url || typeof url !== 'object' || typeof url.pathname !== 'string') {
    return true;
  }
  const normalized = normalizeAccessPathname(url.pathname);
  if (normalized === null) {
    return true;
  }
  if (PRIVATE_EXACT_PATHS.has(normalized)) {
    return true;
  }
  for (const prefix of PRIVATE_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  if (normalized === '/api/health') {
    if (!(url.searchParams instanceof URLSearchParams)) return true;
    return hasFullHealthFlag(url.searchParams);
  }
  return false;
};
