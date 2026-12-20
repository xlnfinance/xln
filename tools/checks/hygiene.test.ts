import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runParityConstantsCheck } from './hygiene/check-parity-constants';
import { runDuplicationCheck } from './hygiene/check-duplication';
import { runDeadEmitsCheck } from './hygiene/check-dead-emits';
import { runRustStaticCheck } from './hygiene/check-rust-static';
import { runAsyncAndBudgetCheck } from './hygiene/check-async-and-budget';

const withTempRepo = (fn: (root: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), 'xln-hygiene-test-'));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const write = (root: string, rel: string, content: string): void => {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
};

describe('zero-AI hygiene linters', () => {
  test('parity-constants detects constant mismatch and duplicate LevelDB prefixes', () => {
    withTempRepo(root => {
      write(root, 'core/node/storage/keys.ts', [
        'export const STORAGE_SCHEMA_VERSION = 7;',
        'export const DEFAULT_MATERIALIZE_PERIOD_FRAMES = 100;',
        'export const KEY_HEAD = Buffer.from([0x20]);',
        'export const KEY_FRAME = 0x10;',
        'export const KEY_RUNTIME_OUTPUT_ROW = 0x13;',
        'export const KEY_RUNTIME_MACHINE_LEAF = 0x16;',
        'export const KEY_DUP = 0x10;',
      ].join('\n'));
      write(root, 'core/config/constants.ts', 'export const LIMITS = { MAX_ACCOUNT_TOKEN_ROWS: 128 };');
      write(root, 'core/account/commitment/account-state-value.ts', 'const MAX_RLP_DEPTH = 128;');
      write(root, 'core/jurisdiction/adapter/chain-ids.ts', 'export const XLNC_CHAIN_ID = 391337;');
      write(root, 'rscore/crates/runtime/src/storage/mod.rs', 'pub(crate) const STORAGE_SCHEMA_VERSION: u64 = 8;');
      write(root, 'rscore/crates/engine/src/state/delta.rs', 'pub const MAX_ACCOUNT_TOKEN_ROWS: usize = 128;');
      write(root, 'rscore/crates/protocol/src/value.rs', 'const MAX_RLP_DEPTH: usize = 128;');
      write(root, 'rscore/crates/runtime/src/j_submit/calldata.rs', 'match c { 391_337 => XLNC_GAS_CAP, _ => 0 }');
      write(root, 'rscore/crates/runtime/src/storage/native/types.rs', 'pub const DEFAULT_CHECKPOINT_PERIOD_FRAMES: u64 = 100;');
      write(root, 'rscore/crates/runtime/src/storage/native/keys.rs', [
        'pub(super) const KEY_HEAD: &[u8] = &[0x20];',
        'pub(super) const KEY_FRAME: u8 = 0x10;',
        'pub(super) const KEY_RUNTIME_OUTPUT_ROW: u8 = 0x13;',
        'pub(super) const KEY_RUNTIME_MACHINE_LEAF: u8 = 0x19;',
      ].join('\n'));

      const result = runParityConstantsCheck(root);
      expect(result.ok).toBe(false);
      expect(result.details.some(d => d.includes('PARITY_MISMATCH:STORAGE_SCHEMA_VERSION'))).toBe(true);
      expect(result.details.some(d => d.includes('duplicate prefix 0x10'))).toBe(true);
      expect(result.details.some(d => d.includes('SHARED_KEY_MISMATCH:KEY_RUNTIME_MACHINE_LEAF'))).toBe(true);
    });
  });

  test('duplication detects cross-file normalized clone blocks above ratchet', () => {
    withTempRepo(root => {
      const block = 'export function compute(alpha: number, beta: number, gamma: number) { const x = alpha + beta; const y = x * gamma; return y + 1; }';
      write(root, 'core/a.ts', block);
      write(root, 'core/b.ts', block.replace('compute', 'compute'));
      const result = runDuplicationCheck(root, { maxCloneGroups: 0 });
      expect(result.ok).toBe(false);
      expect(result.details[0]).toContain('CLONE_RATCHET_EXCEEDED');
    });
  });

  test('dead-emits catches prefix checked without any producer', () => {
    withTempRepo(root => {
      write(root, 'core/watch.ts', [
        "const WATCH_TERMINAL_PREFIX = 'WATCH_TERMINAL_REVERT:';",
        'export const isTerminal = (msg: string) => msg.startsWith(WATCH_TERMINAL_PREFIX);',
      ].join('\n'));
      const result = runDeadEmitsCheck(root);
      expect(result.ok).toBe(false);
      expect(result.details[0]).toContain('WATCH_TERMINAL_PREFIX');
    });
  });

  test('rust-static counts narrowing casts, raw unwraps, and ignores cfg(test) blocks', () => {
    withTempRepo(root => {
      write(root, 'rscore/crates/hanko/src/lib.rs', [
        'pub fn parse(x: u64) -> usize {',
        '    let y = Some(x).unwrap();',
        '    y as usize',
        '}',
        '#[cfg(test)]',
        'mod tests {',
        '    fn t() { let _ = Some(1).unwrap(); }',
        '}',
      ].join('\n'));
      const result = runRustStaticCheck(root, { maxNarrowingCasts: 0, maxUnwraps: 0, maxLongFunctions: 0 });
      expect(result.ok).toBe(false);
      expect(result.details).toContain('RUST_NARROWING_CASTS_INCREASED:1>0');
      expect(result.details).toContain('RUST_UNWRAP_INCREASED:1>0');
    });
  });

  test('async-and-budget catches unguarded fetch calls and module LOC budget overrun', () => {
    withTempRepo(root => {
      write(root, 'core/node/watchtower/a.ts', 'export const go = () => fetch("http://127.0.0.1");\n');
      write(
        root,
        'core/node/watchtower/b.ts',
        'export const ok = () => fetch("http://127.0.0.1", { signal: AbortSignal.timeout(1000) });\n',
      );
      write(
        root,
        'core/node/watchtower/server.ts',
        'export const s = { async fetch(req: Request) { return new Response(req.url); } };\n',
      );
      const result = runAsyncAndBudgetCheck(root, {
        maxUnguardedFetches: 0,
        budgets: [{ dir: 'core/node/watchtower', exts: ['.ts'], maxLines: 1 }],
      });
      expect(result.ok).toBe(false);
      expect(result.details.some(d => d.includes('UNGUARDED_FETCH_INCREASED:1>0'))).toBe(true);
      expect(result.details.some(d => d.includes('MODULE_BUDGET_EXCEEDED:core/node/watchtower'))).toBe(true);
    });
  });
});
