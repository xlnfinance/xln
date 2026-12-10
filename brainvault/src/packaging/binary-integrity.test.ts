import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyBundledFile, verifyBundledExecutable } from './binary-integrity';

describe('binary-integrity manifest & input hardening', () => {
  test('rejects symlinked docs/manifest.sha256', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bv-sym-'));
    try {
      mkdirSync(join(dir, 'docs'));
      mkdirSync(join(dir, 'bin'));
      const bin = join(dir, 'bin/tool');
      writeFileSync(bin, 'hello', { mode: 0o755 });
      const hash = createHash('sha256').update('hello').digest('hex');
      const ext = join(dir, 'evil-manifest');
      writeFileSync(ext, `${hash}  bin/tool\n`, { mode: 0o644 });
      symlinkSync(ext, join(dir, 'docs/manifest.sha256'));
      assert.throws(() => verifyBundledFile(bin, dir), /BRAINVAULT_MANIFEST_NOT_REGULAR/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects world-writable docs/manifest.sha256', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bv-perm-'));
    try {
      mkdirSync(join(dir, 'docs'));
      mkdirSync(join(dir, 'bin'));
      const bin = join(dir, 'bin/tool');
      writeFileSync(bin, 'hello', { mode: 0o755 });
      const hash = createHash('sha256').update('hello').digest('hex');
      const mf = join(dir, 'docs/manifest.sha256');
      writeFileSync(mf, `${hash}  bin/tool\n`, { mode: 0o644 });
      chmodSync(mf, 0o666);
      assert.throws(() => verifyBundledFile(bin, dir), /BRAINVAULT_MANIFEST_WRITABLE_BY_OTHERS/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifies valid executable with CRLF manifest cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bv-ok-'));
    try {
      mkdirSync(join(dir, 'docs'));
      mkdirSync(join(dir, 'bin'));
      const bin = join(dir, 'bin/tool');
      writeFileSync(bin, 'hello', { mode: 0o755 });
      chmodSync(bin, 0o755);
      const hash = createHash('sha256').update('hello').digest('hex');
      const mf = join(dir, 'docs/manifest.sha256');
      writeFileSync(mf, `${hash}  bin/tool\r\n`, { mode: 0o644 });
      chmodSync(mf, 0o644);
      const verified = verifyBundledExecutable(bin, dir);
      assert.ok(verified.endsWith('/bin/tool'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects non-string or NUL-byte paths cleanly', () => {
    assert.throws(() => verifyBundledFile('' as string, '/tmp'), /BRAINVAULT_BINARY_PATH_INVALID/);
    assert.throws(() => verifyBundledFile('/tmp/a\0b', '/tmp'), /BRAINVAULT_BINARY_PATH_INVALID/);
    assert.throws(() => verifyBundledFile('/tmp/a', null as unknown as string), /BRAINVAULT_PACKAGE_ROOT_INVALID/);
  });
});
