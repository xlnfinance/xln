export async function finalizeHostedBoot(params: {
  afterOpen?: (isSessionOwned: () => boolean) => Promise<void>;
  isSessionOwned: () => boolean;
  commitSession: () => void;
  clearSignerKeys: () => void;
  lockAll: () => void;
}): Promise<'committed' | 'ownership_lost'> {
  if (params.afterOpen) {
    try {
      await params.afterOpen(params.isSessionOwned);
    } catch (error) {
      if (!params.isSessionOwned()) {
        params.clearSignerKeys();
        params.lockAll();
        return 'ownership_lost';
      }
      throw error;
    }
  }
  if (!params.isSessionOwned()) {
    params.clearSignerKeys();
    params.lockAll();
    return 'ownership_lost';
  }
  params.commitSession();
  return 'committed';
}

export async function rollbackFailedBoot(params: {
  createdNewVault: boolean;
  error: unknown;
  lockRuntime: () => Promise<void>;
  clearSignerKeys: () => void;
  removeVault: () => Promise<void>;
}): Promise<never> {
  const cleanupErrors: string[] = [];
  try {
    await params.lockRuntime();
  } catch (lockError) {
    cleanupErrors.push(`runtime lock: ${lockError instanceof Error ? lockError.message : String(lockError)}`);
  }
  params.clearSignerKeys();
  if (params.createdNewVault) {
    try {
      await params.removeVault();
    } catch (removeError) {
      cleanupErrors.push(`vault removal: ${removeError instanceof Error ? removeError.message : String(removeError)}`);
    }
  }
  if (cleanupErrors.length > 0) {
    const base = params.error instanceof Error ? params.error.message : String(params.error);
    throw new Error(`${base} (rollback failed: ${cleanupErrors.join('; ')})`);
  }
  throw params.error;
}
