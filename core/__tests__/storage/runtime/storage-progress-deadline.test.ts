import { expect, test } from 'bun:test';

import { withStorageWriteDeadline } from '../../../node/storage/commit/commit-deadline';
import { createEmptyEnv } from '../../../runtime';

const withTimeout = async (timeoutMs: number, run: () => Promise<void>): Promise<void> => {
  const previous = process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'];
  process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'] = String(timeoutMs);
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'];
    else process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'] = previous;
  }
};

test('storage deadline measures idle time after the latest completed phase', async () => {
  await withTimeout(1_000, async () => {
    const startedAt = performance.now();
    const result = await withStorageWriteDeadline(createEmptyEnv('deadline-progress', 1), async (markProgress) => {
      for (let phase = 1; phase <= 5; phase++) {
        await Bun.sleep(300);
        markProgress(`phase-${phase}`);
      }
      return 'written';
    });
    expect(result).toBe('written');
    expect(performance.now() - startedAt).toBeGreaterThan(1_000);
  });
});

test('storage deadline names the last completed phase and says that the write still runs', async () => {
  await withTimeout(50, async () => {
    let finish = (): void => undefined;
    const write = withStorageWriteDeadline(createEmptyEnv('deadline-stalled', 1), async (markProgress) => {
      markProgress('prepared');
      await new Promise<void>(resolve => { finish = resolve; });
    });
    await expect(write).rejects.toMatchObject({
      name: 'RuntimeStorageWriteTimeoutError', step: 'prepared', timeoutMs: 50, operationStillRunning: true,
    });
    finish();
  });
});
