import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isOperatorRequest } from '../../../node/orchestrator/hub/operator-access';

import {
  prodHealthRequestOptions,
  readProdHealthOperatorToken,
  buildProdHealthFailureSummary,
  buildTowerHealthUrl,
  getBlockingOpenIncidents,
  getFatalDegradedReasons,
  getFatalHealthFailures,
  validateHubTopology,
  validateDeployedSource,
} from '../../../scripts/operations/production/prod-health-smoke';

test('prod health smoke ignores advisory bootstrap reserve target drift', () => {
  expect(getFatalDegradedReasons(['bootstrapReserveTargets'])).toEqual([]);
});

test('prod health smoke still fails on real degraded subsystems', () => {
  expect(getFatalDegradedReasons(['storage', 'bootstrapReserveTargets', 'hubMesh'])).toEqual(['storage', 'hubMesh']);
});

test('prod health smoke treats typed fatal failures as authoritative', () => {
  expect(getFatalHealthFailures([
    { category: 'TransientRace', code: 'HUBS_NOT_READY', retryable: true, fatal: false, message: 'internal retry' },
    { category: 'Contradiction', code: 'STORAGE_CORRUPT', retryable: false, fatal: true, message: 'secret path' },
  ])).toEqual([{
    category: 'Contradiction',
    code: 'STORAGE_CORRUPT',
    retryable: false,
    fatal: true,
  }]);
});

test('prod health smoke blocks every unresolved incident without leaking messages', () => {
  const incidents = getBlockingOpenIncidents([
    {
      code: 'H2_UNEXPECTED_EXIT',
      count: 2,
      fingerprint: 'h2_unexpected_exit-deadbeef',
      runtimeId: '0x1234',
      state: 'acknowledged',
      message: 'private filesystem path',
      sample: { secret: 'never expose' },
    },
    {
      code: 'OLD',
      fingerprint: 'old-resolved',
      state: 'resolved',
    },
  ]);
  expect(incidents).toEqual([{
    code: 'H2_UNEXPECTED_EXIT',
    count: 2,
    fingerprint: 'h2_unexpected_exit-deadbeef',
    runtimeId: '0x1234',
    state: 'acknowledged',
  }]);
  expect(JSON.stringify(incidents)).not.toContain('private filesystem path');
  expect(JSON.stringify(incidents)).not.toContain('never expose');
});

test('prod health smoke queries unresolved incidents before ordinary health', () => {
  const source = readFileSync('core/scripts/operations/production/prod-health-smoke.ts', 'utf8');
  const incidentQuery = source.indexOf("`${args.baseUrl}/api/debug/incidents?state=open&limit=1000`");
  const healthQuery = source.indexOf("`${args.baseUrl}/api/health`");
  expect(incidentQuery).toBeGreaterThan(0);
  expect(healthQuery).toBeGreaterThan(incidentQuery);
  expect(source).toContain('OPEN_DEBUG_INCIDENTS_BLOCK_RELEASE');
});

test('prod health smoke reports hub relay-presence diagnostics', () => {
  const summary = JSON.parse(buildProdHealthFailureSummary({
    coreOk: false,
    systemOk: false,
    degraded: ['hubs'],
    failures: [{
      category: 'Contradiction',
      code: 'STORAGE_CORRUPT',
      retryable: false,
      fatal: true,
      message: 'internal secret path',
    }],
    relay: { clientCount: 0 },
    hubMesh: { ok: true },
    marketMaker: { ok: true, startupPhase: 'offers-ready' },
    hubs: [
      { name: 'H1', online: true, selfRelayPresence: false },
      { name: 'H2', online: true, selfRelayPresence: false },
    ],
  }, [
    'xln_core_ok 0',
    'xln_child_online{role="hub",name="H1"} 1',
    'xln_hub_self_relay_presence{name="H1"} 0',
    'irrelevant_metric 123',
  ].join('\n'))) as {
    degraded: string[];
    failures: Array<{ category: string; code: string; retryable: boolean; fatal: boolean }>;
    relayClientCount: number;
    hubs: Array<{ name: string; online: boolean; selfRelayPresence: boolean }>;
    diagnosticMetrics: string[];
  };

  expect(summary.degraded).toEqual(['hubs']);
  expect(summary.failures).toEqual([{
    category: 'Contradiction',
    code: 'STORAGE_CORRUPT',
    retryable: false,
    fatal: true,
  }]);
  expect(summary.relayClientCount).toBe(0);
  expect(summary.hubs[0]).toEqual({ name: 'H1', online: true, selfRelayPresence: false });
  expect(summary.diagnosticMetrics).toContain('xln_child_online{role="hub",name="H1"} 1');
  expect(summary.diagnosticMetrics).not.toContain('irrelevant_metric 123');
  expect(JSON.stringify(summary)).not.toContain('internal secret path');
});

test('prod health smoke validates exact capped-testnet hub topology', () => {
  const health = {
    hubs: [
      { name: 'H1', online: true, selfRelayPresence: true },
      { name: 'H2', online: true, selfRelayPresence: true },
      { name: 'H3', online: true, selfRelayPresence: true },
    ],
  };

  expect(validateHubTopology(health, { expectedHubs: 3, requireHubSelfRelay: true })).toEqual([]);
  expect(validateHubTopology(health, { expectedHubs: 2, requireHubSelfRelay: true }))
    .toContain('EXPECTED_HUB_COUNT_MISMATCH: expected=2 actual=3');
});

test('prod health smoke builds tower health URLs without guessing proxy query shape', () => {
  expect(buildTowerHealthUrl('https://tower.example.com')).toBe('https://tower.example.com/api/tower/healthz');
  expect(buildTowerHealthUrl('https://tower.example.com/api/tower/healthz')).toBe('https://tower.example.com/api/tower/healthz');
  expect(buildTowerHealthUrl('https://xln.finance/api/watchtower-proxy?target=http://127.0.0.1:9100&path=/api/tower/healthz'))
    .toBe('https://xln.finance/api/watchtower-proxy?target=http://127.0.0.1:9100&path=/api/tower/healthz');
});

test('release health is bound to the exact clean deployed candidate', () => {
  expect(validateDeployedSource(
    { gitHead: 'abc', codeHash: 'code-abc', dirty: false },
    { gitHead: 'abc', codeHash: 'code-abc', requireClean: true },
  )).toEqual([]);
  expect(validateDeployedSource(
    { gitHead: 'old', codeHash: 'old-code', dirty: true },
    { gitHead: 'abc', codeHash: 'code-abc', requireClean: true },
  )).toEqual([
    'DEPLOYED_GIT_HEAD_MISMATCH:expected=abc:actual=old',
    'DEPLOYED_CODE_HASH_MISMATCH:expected=code-abc:actual=old-code',
    'DEPLOYED_SOURCE_DIRTY:true',
  ]);
});


test('health capability authenticates the real operator boundary and refuses redirect or plaintext forwarding', () => {
  const token = 'a'.repeat(64);
  const url = 'https://xln.finance/api/debug/incidents?state=open&limit=1000';
  expect(isOperatorRequest(new Request(url), '203.0.113.5', token)).toBe(false);
  const options = prodHealthRequestOptions(url, token);
  expect(isOperatorRequest(new Request(url, options), '203.0.113.5', token)).toBe(true);
  expect(isOperatorRequest(new Request(url, options), '203.0.113.5', 'b'.repeat(64))).toBe(false);
  expect(options.redirect).toBe('error');
  expect(prodHealthRequestOptions(url, null)).toEqual({});
  for (const target of [
    'http://xln.finance/api/health',
    'https://user:password@xln.finance/api/health',
    'ftp://localhost/api/health',
  ]) {
    expect(() => prodHealthRequestOptions(target, token)).toThrow(
      'PROD_HEALTH_OPERATOR_TRANSPORT_REQUIRES_TLS_OR_LOOPBACK',
    );
  }
  expect(prodHealthRequestOptions('http://127.0.0.1:8082/api/health', token).redirect).toBe('error');
});

test('health capability file is read without creating, changing or accepting malformed credentials', () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-health-capability-'));
  const path = join(directory, 'operator-token');
  try {
    expect(readProdHealthOperatorToken(null)).toBeNull();
    expect(() => readProdHealthOperatorToken(path)).toThrow();
    const token = 'c'.repeat(64);
    writeFileSync(path, `${token}\n`, { mode: 0o600 });
    expect(readProdHealthOperatorToken(path)).toBe(token);
    expect(readFileSync(path, 'utf8')).toBe(`${token}\n`);
    for (const value of ['', 'short', `${token}\ninjected`, `${token}\0`]) {
      writeFileSync(path, value);
      expect(() => readProdHealthOperatorToken(path)).toThrow('PROD_HEALTH_OPERATOR_TOKEN_INVALID');
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
