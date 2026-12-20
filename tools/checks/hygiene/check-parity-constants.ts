import { join } from 'node:path';
import { readFileIfExists, type CheckOutcome } from './scan-files';

type ConstantSpec = Readonly<{
  label: string;
  tsFile: string;
  tsPattern: RegExp;
  rsFile: string;
  rsPattern: RegExp;
}>;

const CONSTANT_SPECS: readonly ConstantSpec[] = [
  {
    label: 'STORAGE_SCHEMA_VERSION',
    tsFile: 'core/node/storage/keys.ts',
    tsPattern: /export\s+const\s+STORAGE_SCHEMA_VERSION\s*=\s*([0-9_]+)\s*;/,
    rsFile: 'rscore/crates/runtime/src/storage/mod.rs',
    rsPattern: /const\s+STORAGE_SCHEMA_VERSION\s*:\s*\w+\s*=\s*([0-9_]+)\s*;/,
  },
  {
    label: 'MAX_ACCOUNT_TOKEN_ROWS',
    tsFile: 'core/config/constants.ts',
    tsPattern: /MAX_ACCOUNT_TOKEN_ROWS\s*:\s*([0-9_]+)/,
    rsFile: 'rscore/crates/engine/src/state/delta.rs',
    rsPattern: /pub\s+const\s+MAX_ACCOUNT_TOKEN_ROWS\s*:\s*\w+\s*=\s*([0-9_]+)\s*;/,
  },
  {
    label: 'MAX_RLP_DEPTH',
    tsFile: 'core/account/commitment/account-state-value.ts',
    tsPattern: /const\s+MAX_RLP_DEPTH\s*=\s*([0-9_]+)\s*;/,
    rsFile: 'rscore/crates/protocol/src/value.rs',
    rsPattern: /const\s+MAX_RLP_DEPTH\s*:\s*\w+\s*=\s*([0-9_]+)\s*;/,
  },
  {
    label: 'XLNC_CHAIN_ID',
    tsFile: 'core/jurisdiction/adapter/chain-ids.ts',
    tsPattern: /export\s+const\s+XLNC_CHAIN_ID\s*=\s*([0-9_]+)\s*;/,
    rsFile: 'rscore/crates/runtime/src/j_submit/calldata.rs',
    rsPattern: /\b(391_337|[0-9_]+)\s*=>\s*XLNC_GAS_CAP/,
  },
  {
    label: 'DEFAULT_CHECKPOINT_PERIOD_FRAMES',
    tsFile: 'core/node/storage/keys.ts',
    tsPattern: /export\s+const\s+DEFAULT_MATERIALIZE_PERIOD_FRAMES\s*=\s*([0-9_]+)\s*;/,
    rsFile: 'rscore/crates/runtime/src/storage/native/types.rs',
    rsPattern: /pub\s+const\s+DEFAULT_CHECKPOINT_PERIOD_FRAMES\s*:\s*\w+\s*=\s*([0-9_]+)\s*;/,
  },
];

const parseNumericToken = (raw: string): bigint => BigInt(raw.replaceAll('_', ''));

const extractPrefixBytes = (source: string, pattern: RegExp): Map<string, number> => {
  const map = new Map<string, number>();
  for (const match of source.matchAll(pattern)) {
    const name = match[1];
    const hex = match[2];
    if (!name || !hex) continue;
    map.set(name, Number.parseInt(hex, 16));
  }
  return map;
};

const checkDuplicateBytes = (
  label: string,
  entries: ReadonlyMap<string, number>,
  failures: string[],
): void => {
  const seen = new Map<number, string>();
  for (const [name, byte] of entries) {
    const prev = seen.get(byte);
    if (prev !== undefined) {
      failures.push(`${label}: duplicate prefix 0x${byte.toString(16).padStart(2, '0')} (${prev} vs ${name})`);
    } else {
      seen.set(byte, name);
    }
  }
};

const checkStorageKeyPrefixes = (repoRoot: string, failures: string[]): number => {
  const tsSource = readFileIfExists(join(repoRoot, 'core/node/storage/keys.ts'));
  const rsSource = readFileIfExists(join(repoRoot, 'rscore/crates/runtime/src/storage/native/keys.rs'));
  if (!tsSource || !rsSource) {
    failures.push('STORAGE_KEYS_FILE_MISSING');
    return 0;
  }
  const tsKeys = extractPrefixBytes(
    tsSource,
    /(?:export\s+)?const\s+(KEY_[A-Z0-9_]+)\s*=\s*(?:Buffer\.from\(\[)?0x([0-9a-fA-F]{2})/g,
  );
  const rsOutboxSource = readFileIfExists(join(repoRoot, 'rscore/crates/runtime/src/storage/outbox_index.rs')) ?? '';
  const rsKeys = extractPrefixBytes(
    `${rsSource}\n${rsOutboxSource}`,
    /const\s+(KEY_[A-Z0-9_]+)\s*:\s*(?:u8|&\[u8\])\s*=\s*(?:&\[)?0x([0-9a-fA-F]{2})/g,
  );
  checkDuplicateBytes('TS', tsKeys, failures);
  checkDuplicateBytes('Rust', rsKeys, failures);

  const sharedNames = [
    'KEY_HEAD',
    'KEY_FRAME',
    'KEY_RUNTIME_OUTPUT_INDEX',
    'KEY_RUNTIME_OUTPUT_BODY',
    'KEY_RUNTIME_MACHINE_LEAF',
  ];
  for (const name of sharedNames) {
    const tsVal = tsKeys.get(name);
    const rsVal = rsKeys.get(name);
    if (tsVal === undefined || rsVal === undefined) {
      failures.push(`SHARED_KEY_MISSING:${name}:ts=${String(tsVal)}:rs=${String(rsVal)}`);
    } else if (tsVal !== rsVal) {
      failures.push(`SHARED_KEY_MISMATCH:${name}:ts=0x${tsVal.toString(16)}:rs=0x${rsVal.toString(16)}`);
    }
  }
  return sharedNames.length;
};

export const runParityConstantsCheck = (repoRoot: string): CheckOutcome => {
  const failures: string[] = [];
  for (const spec of CONSTANT_SPECS) {
    const tsSource = readFileIfExists(join(repoRoot, spec.tsFile));
    const rsSource = readFileIfExists(join(repoRoot, spec.rsFile));
    if (!tsSource || !rsSource) {
      failures.push(`PARITY_FILE_MISSING:${spec.label}`);
      continue;
    }
    const tsMatch = tsSource.match(spec.tsPattern);
    const rsMatch = rsSource.match(spec.rsPattern);
    if (!tsMatch?.[1] || !rsMatch?.[1]) {
      failures.push(`PARITY_CONSTANT_NOT_FOUND:${spec.label}`);
      continue;
    }
    const tsVal = parseNumericToken(tsMatch[1]);
    const rsVal = parseNumericToken(rsMatch[1]);
    if (tsVal !== rsVal) {
      failures.push(`PARITY_MISMATCH:${spec.label}:ts=${tsVal.toString()}:rs=${rsVal.toString()}`);
    }
  }
  const sharedKeyCount = checkStorageKeyPrefixes(repoRoot, failures);
  return {
    name: 'parity-constants',
    ok: failures.length === 0,
    summary: `constants=${CONSTANT_SPECS.length} sharedKeys=${sharedKeyCount} failures=${failures.length}`,
    details: failures,
  };
};
