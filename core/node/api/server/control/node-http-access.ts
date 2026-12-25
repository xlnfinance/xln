const PRIVATE_EXACT_PATHS = new Set([
  '/api/info',
  '/api/account/status',
  '/api/hub/account-status',
  '/api/health/full',
  '/api/reset',
  '/api/runtime-import',
  '/api/stack-manager/status',
]);

const PUBLIC_DEBUG_INGEST_PATHS = new Set(['/api/debug/events/ingest']);

export const requiresLocalNodeOperator = (url: URL): boolean =>
  PRIVATE_EXACT_PATHS.has(url.pathname) ||
  url.pathname.startsWith('/api/control/') ||
  url.pathname.startsWith('/api/diagnostics/') ||
  (url.pathname.startsWith('/api/debug/') && !PUBLIC_DEBUG_INGEST_PATHS.has(url.pathname)) ||
  (url.pathname === '/api/health' && url.searchParams.get('full') === '1');
