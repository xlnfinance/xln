import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'bun:test';

const ORCHESTRATOR_ASSET_REFS = [
  {
    source: 'core/node/orchestrator/hub-node.ts',
    pattern: /configureCryptoPoolEntry\(new URL\('([^']+)', import\.meta\.url\)\)/,
  },
  {
    source: 'core/node/orchestrator/mm-node.ts',
    pattern: /configureCryptoPoolEntry\(new URL\('([^']+)', import\.meta\.url\)\)/,
  },
  {
    source: 'core/node/orchestrator/j-select/jurisdictions.ts',
    pattern: /new URL\('([^']+jurisdictions\.json)', import\.meta\.url\)/,
  },
] as const;

describe('orchestrator relative asset URLs', () => {
  test('resolve to existing files on disk', () => {
    const repoRoot = resolve(import.meta.dir, '../../../..');
    for (const ref of ORCHESTRATOR_ASSET_REFS) {
      const fullSourcePath = join(repoRoot, ref.source);
      const sourceText = readFileSync(fullSourcePath, 'utf8');
      const match = sourceText.match(ref.pattern);
      const relPath = match?.[1];
      expect(relPath).toBeTruthy();
      if (!relPath) throw new Error(`Missing URL match in ${ref.source}`);
      const targetUrl = new URL(relPath, pathToFileURL(join(dirname(fullSourcePath), 'index.ts')));
      expect(existsSync(targetUrl)).toBe(true);
    }
  });
});
