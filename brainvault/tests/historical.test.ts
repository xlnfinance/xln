import { expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  bytesToHex,
  combineShards,
  createShardSalt,
  deriveEthereumAddress,
  deriveKey,
  deriveShard,
  entropyToMnemonic,
} from '../src/core/index.ts';

const PACKAGE_ROOT = join(import.meta.dir, '..');
type History = Readonly<{
  format: string;
  releases: ReadonlyArray<{
    version: string;
    path: string;
    sha256: string;
    artifacts: Readonly<Record<string, string>>;
  }>;
}>;

test('every archived V1 package retains its immutable hash and reproduces live V1 wallet bytes', async () => {
  const history = await Bun.file(`${PACKAGE_ROOT}/tests/data/historical-v1.json`).json() as History;
  expect(history.format).toBe('brainvault-historical-v1/1');
  for (const release of history.releases) {
    const tarball = `${PACKAGE_ROOT}/${release.path}`;
    const bytes = new Uint8Array(await Bun.file(tarball).arrayBuffer());
    const actual = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    expect(actual).toBe(release.sha256);
    const listed = Bun.spawnSync({ cmd: ['tar', '-tzf', tarball], stderr: 'pipe', stdout: 'pipe' });
    expect(listed.exitCode).toBe(0);
    const paths = listed.stdout.toString().trim().split('\n');
    expect(new Set(paths).size).toBe(paths.length);
    for (const path of paths) {
      expect(path.startsWith('/')).toBe(false);
      expect(path.split('/')).not.toContain('..');
    }
    let archivedCoreTest = '';
    for (const [artifact, expected] of Object.entries(release.artifacts)) {
      expect(paths).toContain(artifact);
      const extracted = Bun.spawnSync({
        cmd: ['tar', '-xOzf', tarball, artifact], stderr: 'pipe', stdout: 'pipe',
      });
      expect(extracted.exitCode).toBe(0);
      const digest = new Bun.CryptoHasher('sha256').update(extracted.stdout).digest('hex');
      expect(digest).toBe(expected);
      if (artifact === 'package/core.test.ts') archivedCoreTest = extracted.stdout.toString('utf8');
    }
    // Cross-check the archived 2.0.0 Alice wallet vector against the live V1 core.
    const rootMatch = archivedCoreTest.match(/masterKey:\s*'([0-9a-f]{64})'/);
    const addrMatch = archivedCoreTest.match(/ethAddr:\s*'(0x[0-9a-fA-F]{40})'/);
    expect(rootMatch).not.toBeNull();
    expect(addrMatch).not.toBeNull();
    const salt = await createShardSalt('alice', 0, 1);
    const shard = await deriveShard('secret123456', salt);
    const liveRoot = await combineShards([shard], 1);
    const liveEntropy = await deriveKey(liveRoot, 'bip39/entropy/v1.0', 32);
    try {
      expect(bytesToHex(liveRoot)).toBe(rootMatch![1]);
      const liveMnemonic = await entropyToMnemonic(liveEntropy);
      expect(await deriveEthereumAddress(liveMnemonic, '')).toBe(addrMatch![1]);
    } finally {
      shard.fill(0);
      liveRoot.fill(0);
      liveEntropy.fill(0);
    }
  }
}, 28_000);
