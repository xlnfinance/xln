import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { readBooleanEnv } from '../../../../../core/config/environment';

const roles = ['user', 'hub', 'mm'] as const;
type Role = (typeof roles)[number];
const tokenName = (role: Role) => `POC_RECEIPT_${role.toUpperCase()}_TOKEN`;
const newWatcherToken = () => randomBytes(32).toString('hex');

// A managed launch provisions three unrelated read capabilities. An external
// launcher passes the same mapping to its Gateway and session supervisor.
export const receiptSession = (root: string, external = false) => {
  const directory = process.env['POC_RECEIPT_CACHE_DIR'];
  const enabled = external ? directory !== undefined : readBooleanEnv('POC_RECEIPT_CACHE', true);
  const gateway: NodeJS.ProcessEnv = {};
  if (enabled) {
    if (directory === '') throw new Error('USDC_RECEIPT_CACHE_DIRECTORY_INVALID');
    gateway['POC_RECEIPT_CACHE_DIR'] = directory ?? join(root, 'watcher-receipts');
    for (const key of [
      'POC_RECEIPT_PENDING_BYTES',
      'POC_RECEIPT_WRITE_LIMIT',
      'POC_RECEIPT_PENDING_MS',
      'POC_RECEIPT_PENDING_IDS',
    ])
      if (process.env[key] !== undefined) gateway[key] = process.env[key];
    for (const role of roles) {
      const key = tokenName(role);
      const token = process.env[key] ?? (external ? undefined : newWatcherToken());
      if (!token || !/^[0-9a-f]{64}$/.test(token)) throw new Error('USDC_WATCHER_TOKEN_REQUIRED');
      gateway[key] = token;
    }
  }
  return {
    gateway,
    watcher: (role: Role) => (enabled ? { XLN_J_WATCHER_RECEIPT_TOKEN: gateway[tokenName(role)] } : {}),
  };
};

export type Consumer = { role: Role; scope: string };
export const watcherAccess = () => {
  const tokens = roles.map(role => ({ role, token: process.env[tokenName(role)] ?? '' }));
  if (
    tokens.some(({ token }) => !/^[0-9a-f]{64}$/.test(token)) ||
    new Set(tokens.map(t => t.token)).size !== roles.length
  )
    throw new Error('USDC_WATCHER_ACCESS_INVALID');
  return (header: string | null): Consumer => {
    const [credential, scope, ...rest] = (header ?? '').split('.');
    if (
      rest.length ||
      !credential ||
      !/^[0-9a-f]{64}$/.test(credential) ||
      !scope ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(scope)
    )
      throw new Error('USDC_WATCHER_CREDENTIAL_REQUIRED');
    const watcher = tokens.find(({ token }) => timingSafeEqual(Buffer.from(token), Buffer.from(credential)));
    if (!watcher) throw new Error('USDC_WATCHER_ACCESS_DENIED');
    return { role: watcher.role, scope };
  };
};
