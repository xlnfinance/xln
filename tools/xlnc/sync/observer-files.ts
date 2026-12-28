import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { safeStringify } from '../../../core/protocol/serialization';
import { requireFact } from './catch-up-proof';

// A failed or interrupted attempt never reserves a name needed by a later launch.
// Only remove the private staging area created by this call, never a previous node's data.
async function stage(path: string, install: (temporary: string) => Promise<void>) {
  const temporary = await mkdtemp(path + '.staging-');
  try {
    await install(temporary);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function publishObserverFile(path: string, text: string) {
  await stage(path, async dir => {
    const pending = join(dir, 'pending');
    await writeFile(pending, text, { mode: 0o600, flag: 'wx', flush: true });
    await rename(pending, path);
  });
}

export async function installObserver(dir: string, nodes: readonly string[], genesisHash: string) {
  if (!existsSync(dir)) {
    await stage(dir, async staging => {
      const save = (name: string, value: string) =>
        writeFile(join(staging, name), value, { mode: 0o600, flag: 'wx', flush: true });
      await save('key', Wallet.createRandom().privateKey);
      await save('mainnet-genesis', genesisHash);
      await rename(staging, dir);
    });
  }
  requireFact(await readFile(join(dir, 'mainnet-genesis'), 'utf8') === genesisHash, 'OBSERVER_WRONG_DIRECTORY');
  // An operator may rotate the peers in the installed profile. Reconcile both files before
  // starting Besu, including on the first launch after an interrupted refresh.
  const peers = safeStringify(nodes);
  await publishObserverFile(join(dir, 'static-nodes.json'), peers);
  await publishObserverFile(join(dir, 'permissions_config.toml'), 'nodes-allowlist=' + peers + '\n');
}
