import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { selectCliJurisdiction } from '../../../jurisdiction/adapter/kernel/cli-jurisdiction';

const payload = {
  jurisdictions: {
    stale: {
      name: 'Stale',
      primary: true,
      status: 'pending',
      rpc: 'http://127.0.0.1:9999',
      chainId: 1,
      contracts: {
        depository: `0x${'11'.repeat(20)}`,
        entityRegistry: `0x${'12'.repeat(20)}`,
      },
    },
    base: {
      name: 'Base',
      status: 'active',
      rpc: '/rpc',
      chainId: 8453,
      contracts: {
        account: `0x${'21'.repeat(20)}`,
        depository: `0x${'22'.repeat(20)}`,
        entityRegistry: `0x${'23'.repeat(20)}`,
        clauseEvaluator: `0x${'24'.repeat(20)}`,
      },
    },
  },
};

describe('CLI jurisdiction selection', () => {
  // Selection and activation must use the same positive, safe integer from the catalog.
  test('rejects an invalid chain ID before matching by key or RPC', () => {
    const rpcUrl = 'https://xln.finance/rpc';
    for (const chainId of ['2050', 2050.5, Number.MAX_SAFE_INTEGER + 1, 0, -1, null, undefined, true]) {
      const xlnc = { ...payload.jurisdictions.base, chainId, status: 'pending' };
      const catalog = { jurisdictions: { xlnc } };
      const error = 'CLI_JURISDICTION_CHAIN_ID_INVALID:xlnc';
      expect(() => selectCliJurisdiction(catalog, { rpcUrl, jurisdictionKey: 'xlnc' })).toThrow(error);
      expect(() => selectCliJurisdiction(catalog, { rpcUrl })).toThrow(error);
    }
  });

  test('an announcement without an ID cannot match or block a different CLI network', () => {
    const rpcUrl = 'https://xln.finance/rpc';
    const options = { rpcUrl, jurisdictionKey: 'xlnc' };
    for (const status of [' Pending ', 'disabled']) {
      const xlnc = { status, rpc: rpcUrl };
      const catalog = { jurisdictions: { xlnc, base: payload.jurisdictions.base } };
      expect(selectCliJurisdiction(catalog, { rpcUrl }).chainId).toBe(8453);
      expect(selectCliJurisdiction(catalog, { rpcUrl, jurisdictionKey: 'base' }).chainId).toBe(8453);
      expect(() => selectCliJurisdiction(catalog, options)).toThrow('CLI_JURISDICTION_NOT_FOUND:xlnc');
    }
    for (const entry of [{}, { status: 'active' }, { status: 'disabled', chainId: 0 }]) {
      const catalog = { jurisdictions: { xlnc: entry, base: payload.jurisdictions.base } };
      expect(() => selectCliJurisdiction(catalog, { rpcUrl })).toThrow('CLI_JURISDICTION_CHAIN_ID_INVALID:xlnc');
    }
  });

  test('automatic matching never promotes a pending or disabled network even at its RPC', () => {
    const rpcUrl = payload.jurisdictions.stale.rpc;
    expect(selectCliJurisdiction(payload, { rpcUrl }).key).toBe('base');
    for (const status of ['pending', 'disabled']) {
      const stale = { ...payload.jurisdictions.stale, status };
      const catalog = { jurisdictions: { stale } };
      expect(() => selectCliJurisdiction(catalog, { rpcUrl })).toThrow('CLI_JURISDICTIONS_EMPTY');
    }
    // Operator selection by key remains explicit, subject to the 2050 rule below.
    expect(selectCliJurisdiction(payload, { rpcUrl, jurisdictionKey: 'stale' }).key).toBe('stale');
  });

  test('XLNC requires explicit activation even with a matching key and RPC', () => {
    const rpcUrl = 'https://xln.finance/rpc';
    const options = { rpcUrl, jurisdictionKey: 'xlnc' };
    const row = { ...payload.jurisdictions.base, chainId: 2050 };
    for (const status of [undefined, null, 'pending', 'disabled']) {
      const catalog = { jurisdictions: { xlnc: { ...row, status } } };
      expect(() => selectCliJurisdiction(catalog, options)).toThrow('CLI_JURISDICTION_NOT_FOUND:xlnc');
      expect(() => selectCliJurisdiction(catalog, { rpcUrl })).toThrow('CLI_JURISDICTIONS_EMPTY');
    }
    const active = { jurisdictions: { xlnc: { ...row, status: ' Active ' } } };
    expect(selectCliJurisdiction(active, options).chainId).toBe(2050);
    expect(selectCliJurisdiction(active, { rpcUrl }).chainId).toBe(2050);
  });

  test('resolves current contracts from jurisdiction config instead of embedded constants', () => {
    const selected = selectCliJurisdiction(payload, { rpcUrl: 'https://xln.finance/rpc' });
    expect(selected.key).toBe('base');
    expect(selected.rpcUrl).toBe('https://xln.finance/rpc');
    expect(selected.chainId).toBe(8453);
    expect(selected.contracts.depository).toBe(`0x${'22'.repeat(20)}`);
    expect(selected.contracts.entityRegistry).toBe(`0x${'23'.repeat(20)}`);
  });

  test('honors explicit jurisdiction key and rejects incomplete contract entries', () => {
    expect(() => selectCliJurisdiction({
      jurisdictions: {
        broken: {
          name: 'Broken',
          chainId: 31337,
          rpc: '/rpc',
          contracts: { depository: `0x${'33'.repeat(20)}` },
        },
      },
    }, { rpcUrl: 'https://xln.finance/rpc', jurisdictionKey: 'broken' })).toThrow('CLI_JURISDICTION_CONTRACTS_INCOMPLETE:broken');

    const selected = selectCliJurisdiction(payload, {
      rpcUrl: 'http://localhost:8545',
      jurisdictionKey: 'base',
    });
    expect(selected.key).toBe('base');
  });

  test('rejects a malformed network document before selecting a jurisdiction', () => {
    expect(() => selectCliJurisdiction({ jurisdictions: { base: [] } }, {
      rpcUrl: 'https://xln.finance/rpc',
    })).toThrow('CLI_JURISDICTION_ENTRY_INVALID:base');
  });

  test('CLI source does not contain stale deployed contract constants', () => {
    const source = readFileSync(join(process.cwd(), 'core/node/api/server/cli.ts'), 'utf8');
    expect(source).not.toContain('0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9');
    expect(source).not.toContain('0x5FC8d32690cc91D4c39d9d3abcBD16989F875707');
    expect(source).not.toContain('0x0165878A594ca255338adfa4d48449f69242Eb8F');
    expect(source).not.toContain('deployed 2025-01-29');
  });
});
