import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  resetMeshJurisdictionsCache,
  resolveMeshJurisdictionConfig,
  resolveSecondaryJurisdictions,
} from '../../../node/orchestrator/mesh/mesh-jurisdictions';

const writeJurisdictions = (payload: Record<string, unknown>): string => {
  const root = mkdtempSync(join(tmpdir(), 'xln-mesh-jurisdictions-'));
  const path = join(root, 'jurisdictions.json');
  mkdirSync(root, { recursive: true });
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return path;
};

const withJurisdictions = <T>(payload: Record<string, unknown>, fn: () => T): T => {
  const previousPath = process.env['XLN_JURISDICTIONS_PATH'];
  const path = writeJurisdictions(payload);
  process.env['XLN_JURISDICTIONS_PATH'] = path;
  resetMeshJurisdictionsCache();
  try {
    return fn();
  } finally {
    if (previousPath === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
    else process.env['XLN_JURISDICTIONS_PATH'] = previousPath;
    resetMeshJurisdictionsCache();
    rmSync(join(path, '..'), { recursive: true, force: true });
  }
};

const jurisdictionsDocument = (jurisdictions: Record<string, unknown>) => ({
  version: '1',
  lastUpdated: '2026-01-01T00:00:00.000Z',
  jurisdictions,
  defaults: { timeout: 60, retryAttempts: 3, gasLimit: 10_000_000 },
});

const stack = (
  name: string,
  rpc: string,
  depository: string,
  entityRegistry: string,
  extra: Record<string, unknown> = {},
) => ({
  name,
  chainId: Number.parseInt(depository.slice(2, 4), 16) || 1,
  entityRegistryDeploymentBlock: 2,
  blockTimeMs: 1_000,
  rpc,
  explorer: '',
  currency: 'TEST',
  status: 'active',
  contracts: {
    depository,
    entityRegistry,
    account: `0x${depository.slice(2).padStart(40, '0')}`,
    clauseEvaluator: `0x${entityRegistry.slice(2).padStart(40, '0')}`,
  },
  ...extra,
});

describe('mesh jurisdiction config resolution', () => {
  test('matches public primary rpc without relying on arrakis key or label', () => {
    withJurisdictions(jurisdictionsDocument({
        tron: stack('Tron', '/rpc2', '0x2200000000000000000000000000000000000000', '0x2300000000000000000000000000000000000000'),
        renamedPrimary: stack('Whatever Label', '/rpc', '0x1100000000000000000000000000000000000000', '0x1200000000000000000000000000000000000000'),
    }), () => {
      const resolved = resolveMeshJurisdictionConfig('http://127.0.0.1:8545');

      expect(resolved.name).toBe('Whatever Label');
      expect(resolved.rpc).toBe('http://127.0.0.1:8545');
      expect(resolved.contracts?.depository).toBe('0x1100000000000000000000000000000000000000');
    });
  });

  test('uses explicit primary marker when no rpc override is available', () => {
    withJurisdictions(jurisdictionsDocument({
        secondaryFirst: stack('Tron', '/rpc2', '0x2200000000000000000000000000000000000000', '0x2300000000000000000000000000000000000000'),
        base: stack('Base Mainnet', 'https://base.example.invalid', '0x3300000000000000000000000000000000000000', '0x3400000000000000000000000000000000000000', { primary: true }),
    }), () => {
      const resolved = resolveMeshJurisdictionConfig('');

      expect(resolved.name).toBe('Base Mainnet');
      expect(resolved.rpc).toBe('https://base.example.invalid');
    });
  });

  test('fails closed when no configured jurisdiction has required contracts', () => {
    withJurisdictions(jurisdictionsDocument({
        incompleteCandidate: {
          name: 'Incomplete Candidate',
          chainId: 1,
          blockTimeMs: 1_000,
          rpc: '/rpc',
          explorer: '',
          currency: 'TEST',
          status: 'active',
          contracts: {
            depository: '0x0000000000000000000000000000000000000001',
            entityRegistry: '0x0000000000000000000000000000000000000002',
          },
        },
    }), () => {
      expect(() => resolveMeshJurisdictionConfig('/rpc')).toThrow('JURISDICTION_NOT_FOUND');
    });
  });

  test('keeps public TRON deployments out of an ephemeral local mesh', () => {
    withJurisdictions(jurisdictionsDocument({
        localTron: stack('Tron', '/rpc2', '0x2200000000000000000000000000000000000000', '0x2300000000000000000000000000000000000000'),
        nile: stack('TRON Nile', 'https://nile.trongrid.io/jsonrpc', '0x3300000000000000000000000000000000000000', '0x3400000000000000000000000000000000000000'),
    }), () => {
      const secondary = resolveSecondaryJurisdictions('http://127.0.0.1:8545');

      expect(secondary.map((entry) => entry.name)).toEqual(['Tron']);
    });
  });

  test('builds a single-Entity mesh when the explicit RRS scope disables secondary jurisdictions', () => {
    const previous = process.env['XLN_MESH_PRIMARY_JURISDICTION_ONLY'];
    process.env['XLN_MESH_PRIMARY_JURISDICTION_ONLY'] = '1';
    try {
      withJurisdictions(jurisdictionsDocument({
        localTron: stack('Tron', '/rpc2', '0x2200000000000000000000000000000000000000', '0x2300000000000000000000000000000000000000'),
      }), () => expect(resolveSecondaryJurisdictions('http://127.0.0.1:8545')).toEqual([]));
    } finally {
      if (previous === undefined) delete process.env['XLN_MESH_PRIMARY_JURISDICTION_ONLY'];
      else process.env['XLN_MESH_PRIMARY_JURISDICTION_ONLY'] = previous;
    }
  });

  test('rejects a non-boolean primary marker instead of silently demoting it', () => {
    withJurisdictions(jurisdictionsDocument({
      base: stack(
        'Base Mainnet',
        'https://base.example.invalid',
        '0x3300000000000000000000000000000000000000',
        '0x3400000000000000000000000000000000000000',
        { primary: 'true' },
      ),
    }), () => {
      expect(() => resolveMeshJurisdictionConfig('')).toThrow('JURISDICTION_base_PRIMARY');
    });
  });
});

test('an unknown RPC cannot inherit a configured chain identity', () => {
  withJurisdictions(jurisdictionsDocument({
    primary: stack('Primary', 'https://known.invalid', `0x${'11'.repeat(20)}`, `0x${'22'.repeat(20)}`, { primary: true }),
  }), () => expect(() => resolveMeshJurisdictionConfig('https://unknown.invalid')).toThrow('MESH_RPC_OVERRIDE_UNMAPPED'));
});

test('hubs and the market maker walk every running network of the list, whatever its name', () => {
  withJurisdictions(jurisdictionsDocument({
    home: stack('Home', '/rpc', `0x${'11'.repeat(20)}`, `0x${'22'.repeat(20)}`),
    later: stack('Later', '/rpc3', `0x${'33'.repeat(20)}`, `0x${'44'.repeat(20)}`, { status: 'pending' }),
    ...Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`n${index}`,
      stack(`Network ${index}`, `/rpc${index + 4}`, `0x${'55'.repeat(20)}`, `0x${'66'.repeat(20)}`)])),
  }), () => expect(resolveSecondaryJurisdictions('http://127.0.0.1:8545').map(entry => entry.name))
    .toEqual(Array.from({ length: 20 }, (_, index) => `Network ${index}`)));
});

test('selected secondary jurisdiction must have the complete deployed stack', () => {
  withJurisdictions(jurisdictionsDocument({
    tron: stack('Tron', '/rpc2', `0x${'11'.repeat(20)}`, `0x${'22'.repeat(20)}`, {
      contracts: { depository: `0x${'11'.repeat(20)}`, entityRegistry: `0x${'22'.repeat(20)}` },
    }),
  }), () => expect(() => resolveSecondaryJurisdictions('/rpc')).toThrow('MESH_JURISDICTION_INCOMPLETE'));
});
