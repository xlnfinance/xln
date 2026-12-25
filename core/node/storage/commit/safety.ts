import { runtimeProcessEnv } from '../../../support/process/runtime-process';

const truthyEnv = (name: string): boolean => {
  const raw = String(runtimeProcessEnv?.[name] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
};

export const assertStorageSafetyOverridesAllowed = (): void => {
  const nodeEnv = String(runtimeProcessEnv?.['NODE_ENV'] ?? '').trim().toLowerCase();
  // Default-deny when NODE_ENV is unset or unknown so a misconfigured production
  // process can never silently disable WAL fsync or startup verification.
  if (nodeEnv === 'test' || nodeEnv === 'development') return;

  const blockedFlags = [
    'XLN_STORAGE_SKIP_VERIFY_ON_OPEN',
    'XLN_STORAGE_FORCE_RESTORE',
  ].filter(truthyEnv);
  const syncWrites = String(runtimeProcessEnv?.['XLN_STORAGE_SYNC_WRITES'] ?? '').trim().toLowerCase();
  if (syncWrites === '0' || syncWrites === 'false' || syncWrites === 'off' || syncWrites === 'no') {
    blockedFlags.push('XLN_STORAGE_SYNC_WRITES');
  }
  // The frame WAL fsync itself (storage/index.ts WAL_SYNC_ENABLED); load-test
  // user Runtimes turn it off, a production Runtime never may.
  const walSync = String(runtimeProcessEnv?.['XLN_STORAGE_WAL_SYNC'] ?? '').trim().toLowerCase();
  if (walSync === '0' || walSync === 'false' || walSync === 'off' || walSync === 'no') {
    blockedFlags.push('XLN_STORAGE_WAL_SYNC');
  }

  if (blockedFlags.length > 0) {
    throw new Error(`STORAGE_SAFETY_OVERRIDE_FORBIDDEN_IN_PRODUCTION: flags=${blockedFlags.join(',')}`);
  }
};
