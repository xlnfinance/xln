import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const script = join(import.meta.dir, '../../core/scripts/checks/policy/check-no-weak-collections.ts');

test('only a byte-identical vendor copy in a standalone design is third-party code', () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-collection-policy-'));
  const source = 'const cache = new ' + 'Weak' + 'Map();';
  const write = (path: string, text: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const check = () => Bun.spawnSync([process.execPath, script], { cwd: root, stderr: 'pipe' });
  try {
    const vendor = 'design/concept/vendor/sample.module.js';
    write('frontend/node_modules/sample/build/sample.module.js', source);
    write(vendor, source);
    expect(check().exitCode).toBe(0);
    write(vendor, source + ' // local change');
    write('design/concept/sample.module.js', source);
    write('design/concept/vendor/unverified.js', source);
    write('core/vendor/sample.module.js', source);
    const result = check();
    expect(result.exitCode).toBe(1);
    const errors = result.stderr.toString();
    expect(errors).toContain(vendor);
    expect(errors).toContain('design/concept/sample.module.js');
    expect(errors).toContain('design/concept/vendor/unverified.js');
    expect(errors).toContain('core/vendor/sample.module.js');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
