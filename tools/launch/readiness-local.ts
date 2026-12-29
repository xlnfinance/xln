import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isCanonicalFoundationBoard,
  type FoundationReleaseBoard,
} from '../../frontend/src/lib/releases/release-signature.ts';
import { formatError, isRecord } from './readiness-shared.ts';
import type { LocalReadinessOptions, ReadinessCheckResult } from './readiness-checks.ts';

export const EIP170_MAX_BYTECODE_BYTES = 24_576;
const HEADROOM_WARN_THRESHOLD_BYTES = Math.ceil(EIP170_MAX_BYTECODE_BYTES * 0.05); // 1,229 B (5%)

export const CORE_CONTRACTS = [
  'Court',
  'HankoVerifier',
  'EntityRegistryOps',
  'EntityRegistry',
  'ClauseEvaluator',
  'DepositoryOps',
  'Depository',
  'HashLadderRegistry',
] as const;

/** Compute EIP-170 deployed bytecode length, normalizing 40-char Solidity link placeholders to 20 bytes. */
export const computeDeployedBytecodeBytes = (deployedBytecode: string): number => {
  const stripped = deployedBytecode.startsWith('0x') ? deployedBytecode.slice(2) : deployedBytecode;
  const normalized = stripped.replace(/__\$[0-9a-fA-F]{34}\$__/g, '0'.repeat(40));
  if (normalized.length === 0 || normalized.length % 2 !== 0) {
    throw new Error(`INVALID_DEPLOYED_BYTECODE_LENGTH:${normalized.length}`);
  }
  if (!/^[0-9a-fA-F]+$/.test(normalized)) {
    throw new Error('INVALID_DEPLOYED_BYTECODE_HEX');
  }
  return normalized.length / 2;
};

/** Canonical JSON serializer with recursively sorted object keys for deterministic ABI comparison. */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

export function runLocalReadinessChecks(options: LocalReadinessOptions): ReadinessCheckResult[] {
  const { repoRoot } = options;
  const checks: ReadinessCheckResult[] = [];

  // 1. contract-bytecode-sizes
  const sizes: Record<string, { bytes: number; headroomBytes: number }> = {};
  const sizeFailures: string[] = [];
  const sizeWarnings: string[] = [];
  for (const name of CORE_CONTRACTS) {
    const artifactPath = join(repoRoot, 'jurisdictions', 'artifacts', 'solidity', `${name}.sol`, `${name}.json`);
    if (!existsSync(artifactPath)) {
      sizeFailures.push(`${name}:missing-artifact`);
      continue;
    }
    try {
      const parsed = JSON.parse(readFileSync(artifactPath, 'utf8')) as { deployedBytecode?: unknown };
      if (typeof parsed.deployedBytecode !== 'string') throw new Error('MISSING_DEPLOYED_BYTECODE');
      const bytes = computeDeployedBytecodeBytes(parsed.deployedBytecode);
      const headroomBytes = EIP170_MAX_BYTECODE_BYTES - bytes;
      sizes[name] = { bytes, headroomBytes };
      if (bytes > EIP170_MAX_BYTECODE_BYTES) {
        sizeFailures.push(`${name}:${bytes}B>24576B`);
      } else if (headroomBytes < HEADROOM_WARN_THRESHOLD_BYTES) {
        sizeWarnings.push(`${name}:${headroomBytes}B-headroom`);
      }
    } catch (error) {
      sizeFailures.push(`${name}:${formatError(error)}`);
    }
  }
  if (sizeFailures.length > 0) {
    checks.push({
      id: 'contract-bytecode-sizes',
      scope: 'local',
      status: 'fail',
      summary: `Contract bytecode failure: ${sizeFailures.join(', ')}`,
      details: { sizes, sizeFailures, sizeWarnings },
    });
  } else if (sizeWarnings.length > 0) {
    checks.push({
      id: 'contract-bytecode-sizes',
      scope: 'local',
      status: 'warn',
      summary: `Low EIP-170 headroom (<5%): ${sizeWarnings.join(', ')}`,
      details: { sizes, sizeWarnings },
    });
  } else {
    checks.push({
      id: 'contract-bytecode-sizes',
      scope: 'local',
      status: 'pass',
      summary: `All ${CORE_CONTRACTS.length} core contracts within EIP-170 with >=5% headroom`,
      details: { sizes },
    });
  }

  // 2. frontend-contract-abi-parity
  const abiMismatches: string[] = [];
  for (const name of CORE_CONTRACTS) {
    const solPath = join(repoRoot, 'jurisdictions', 'artifacts', 'solidity', `${name}.sol`, `${name}.json`);
    const fePath = join(repoRoot, 'frontend', 'static', 'contracts', `${name}.json`);
    if (!existsSync(solPath) || !existsSync(fePath)) {
      abiMismatches.push(`${name}:missing-file`);
      continue;
    }
    try {
      const sol = JSON.parse(readFileSync(solPath, 'utf8')) as { abi?: unknown };
      const fe = JSON.parse(readFileSync(fePath, 'utf8')) as { abi?: unknown };
      if (!Array.isArray(sol.abi) || !Array.isArray(fe.abi) || sol.abi.length === 0 || fe.abi.length === 0) {
        abiMismatches.push(`${name}:invalid-abi`);
      } else if (canonicalJson(sol.abi) !== canonicalJson(fe.abi)) {
        abiMismatches.push(`${name}:abi-drift`);
      }
    } catch (error) {
      abiMismatches.push(`${name}:${formatError(error)}`);
    }
  }
  checks.push(
    abiMismatches.length === 0
      ? { id: 'frontend-contract-abi-parity', scope: 'local', status: 'pass', summary: `All ${CORE_CONTRACTS.length} ABIs in frontend/static/contracts match local Solidity artifacts` }
      : { id: 'frontend-contract-abi-parity', scope: 'local', status: 'fail', summary: `ABI mismatch: ${abiMismatches.join(', ')}`, details: { abiMismatches } },
  );

  // 3. foundation-release-board
  const boardPath = join(repoRoot, 'foundation-release-board.json');
  if (!existsSync(boardPath)) {
    checks.push({ id: 'foundation-release-board', scope: 'local', status: 'fail', summary: 'Missing foundation-release-board.json' });
  } else {
    try {
      const board = JSON.parse(readFileSync(boardPath, 'utf8')) as FoundationReleaseBoard;
      if (!isCanonicalFoundationBoard(board) || !Array.isArray(board.members) || board.members.length === 0) {
        checks.push({
          id: 'foundation-release-board',
          scope: 'local',
          status: 'fail',
          summary: 'foundation-release-board.json does not match compiled-in canonical trust anchor',
        });
      } else {
        const firstMember = board.members[0]!.address;
        checks.push({
          id: 'foundation-release-board',
          scope: 'local',
          status: 'pass',
          summary: `Canonical Foundation release board verified (${board.threshold}-of-${board.members.length})`,
          details: { boardHash: board.boardHash, firstMember },
        });
      }
    } catch (error) {
      checks.push({ id: 'foundation-release-board', scope: 'local', status: 'fail', summary: `Invalid release board: ${formatError(error)}` });
    }
  }

  // 4. release-manifest
  const manifestPath = join(repoRoot, 'docs', 'releases', 'manifest.json');
  if (!existsSync(manifestPath)) {
    checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: 'Missing docs/releases/manifest.json' });
  } else {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
      if (!isRecord(manifest) || !Array.isArray(manifest['releases']) || manifest['releases'].length === 0) {
        checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: 'Release manifest has no releases entries' });
      } else {
        const latest = typeof manifest['latest'] === 'string' ? manifest['latest'].trim() : '';
        const versions: string[] = [];
        let badEntry: string | null = null;
        for (const [idx, entry] of manifest['releases'].entries()) {
          if (!isRecord(entry) || typeof entry['version'] !== 'string' || entry['version'].trim().length === 0) {
            badEntry = `releases[${idx}]:invalid-version`;
            break;
          }
          versions.push(entry['version'].trim());
        }
        if (badEntry) {
          checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: `Invalid release manifest entry: ${badEntry}` });
        } else if (!latest) {
          checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: 'Release manifest missing latest version' });
        } else if (!versions.includes(latest)) {
          checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: `Release manifest latest=${latest} not found in releases` });
        } else {
          checks.push({
            id: 'release-manifest',
            scope: 'local',
            status: 'pass',
            summary: `Local manifest lists ${versions.length} release(s) including latest=${latest}`,
            details: { latest, count: versions.length },
          });
        }
      }
    } catch (error) {
      checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: `Invalid release manifest: ${formatError(error)}` });
    }
  }

  return checks;
}
