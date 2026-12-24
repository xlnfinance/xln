import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindHealthToCandidate } from '../../../scripts/release/candidate-health-binding';
import { isOperatorRequest } from '../../../node/orchestrator/hub/operator-access';

import {
  prodHealthRequestOptions,
  readProdHealthOperatorToken,
  buildProdHealthFailureSummary,
  buildTowerHealthUrl,
  checkPublicWallet,
  getBlockingOpenIncidents,
  getFatalDegradedReasons,
  getFatalHealthFailures,
  validateHubTopology,
  validateDeployedSource,
  parseExpectedChainIds,
  validateAttachedChains,
} from '../../../scripts/operations/production/prod-health-smoke';

test('a mainnet smoke accepts only the two chain ids the stack itself verified', () => {
  const expected = parseExpectedChainIds('1,728126428');
  expect(expected).toEqual([1, 728126428]);
  expect(validateAttachedChains({ attachedChainIds: [1, 728126428] }, expected!)).toEqual([]);
  for (const attachedChainIds of [undefined, [], [1], [728126428, 1], [31337, 31338], ['1', '728126428']]) {
    expect(validateAttachedChains({ attachedChainIds }, expected!)[0]).toContain('ATTACHED_CHAIN_IDS_MISMATCH:expected=1,728126428');
  }
  expect(validateAttachedChains(undefined, expected!)).toHaveLength(1);
  expect(() => parseExpectedChainIds('1,x')).toThrow('Invalid --expected-chain-ids');
  expect(parseExpectedChainIds(undefined)).toBeNull();
});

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

test('the smoke opens the public wallet and refuses the bundle of another build', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-public-wallet-'));
  const released = join(directory, 'runtime.js');
  writeFileSync(released, 'export const release = 1;');
  const files = new Map([
    ['/ui/', ['text/html', '<script type="module" src="/ui/assets/index-a1.js"></script>']],
    ['/ui/assets/index-a1.js', ['text/javascript', 'start();']],
    ['/ui/runtime.js', ['text/javascript', 'export const release = 0;']],
  ]);
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: request => {
      const [type, body] = files.get(new URL(request.url).pathname) ?? [];
      return body ? new Response(body, { headers: { 'content-type': type! } }) : new Response('', { status: 404 });
    },
  });
  const open = (runtime: string | null) => checkPublicWallet(`http://127.0.0.1:${server.port}`, runtime, 5_000);
  try {
    await expect(open(released)).rejects.toThrow('PUBLIC_WALLET_RUNTIME_MISMATCH');
    expect(await open(null)).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(released, 'export const release = 0;');
    expect(await open(released)).toBe(await open(null));
    files.delete('/ui/assets/index-a1.js');
    await expect(open(null)).rejects.toThrow('/ui/assets/index-a1.js HTTP 404');
    files.set('/ui/', ['text/html', '<h1>Landing</h1>']);
    await expect(open(null)).rejects.toThrow('names no script');
  } finally {
    await server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
});

const candidateSha = 'a'.repeat(40);
const smokeAgainst = async (source: Record<string, unknown>, expectedSha: string): Promise<string> => {
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: request => {
      const { pathname } = new URL(request.url);
      if (pathname === '/api/debug/incidents') return Response.json({ ok: true, incidents: [] });
      if (pathname === '/api/health') return Response.json({ coreOk: false, systemOk: false, source });
      return new Response('', { status: 200 });
    },
  });
  try {
    const run = Bun.spawn(
      ['sh', '-c', bindHealthToCandidate(`bun core/scripts/operations/production/prod-health-smoke.ts --url=http://127.0.0.1:${server.port}`, expectedSha)],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return `${out}${err}`;
  } finally {
    await server.stop(true);
  }
};

test('the mainnet preflight health command carries the exact candidate SHA and refuses a malformed one', () => {
  const command = bindHealthToCandidate('bun run prod:health:capped-testnet', candidateSha);
  expect(command).toBe(
    `XLN_EXPECTED_GIT_HEAD=${candidateSha} XLN_EXPECTED_CODE_HASH=${candidateSha} XLN_REQUIRE_SOURCE_MATCH=1 XLN_REQUIRE_CLEAN_SOURCE=1 bun run prod:health:capped-testnet`,
  );
  for (const bad of ['', 'main', 'abc123', `${candidateSha}0`, candidateSha.toUpperCase()]) {
    expect(() => bindHealthToCandidate('x', bad)).toThrow('MAINNET_PREFLIGHT_CANDIDATE_SHA_INVALID');
  }
});

test('the preflight plan binds its health step to the checked-out candidate commit', async () => {
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD']).stdout.toString().trim();
  const dir = mkdtempSync(join(tmpdir(), 'xln-preflight-plan-'));
  try {
    const plan = Bun.spawn(
      ['bun', 'core/scripts/release/run-mainnet-preflight-gate.ts', '--dry-run', '--allow-dirty', '--out', join(dir, 'plan.json')],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    const [out] = await Promise.all([new Response(plan.stdout).text(), plan.exited]);
    const health = out.split('\n').find(line => line.includes('prod:health:capped-testnet')) ?? '';
    expect(health).toContain(`XLN_EXPECTED_GIT_HEAD=${head}`);
    expect(health).toContain(`XLN_EXPECTED_CODE_HASH=${head}`);
    expect(health).toContain('XLN_REQUIRE_CLEAN_SOURCE=1');
    expect(health).toContain('XLN_REQUIRE_SOURCE_MATCH=1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('a healthy-looking stack on another or dirty checkout is refused by the bound health command', async () => {
  const stale = await smokeAgainst({ gitHead: 'b'.repeat(40), codeHash: 'b'.repeat(40), dirty: false }, candidateSha);
  expect(stale).toContain(`DEPLOYED_GIT_HEAD_MISMATCH:expected=${candidateSha}:actual=${'b'.repeat(40)}`);
  expect(stale).toContain('DEPLOYED_CODE_HASH_MISMATCH');
  const dirty = await smokeAgainst({ gitHead: candidateSha, codeHash: `${candidateSha}-dirty`, dirty: true }, candidateSha);
  expect(dirty).toContain('DEPLOYED_SOURCE_DIRTY:true');
  expect(dirty).toContain('DEPLOYED_CODE_HASH_MISMATCH');
  // The exact clean candidate passes the source stage and is then judged on health itself.
  const exact = await smokeAgainst({ gitHead: candidateSha, codeHash: candidateSha, dirty: false }, candidateSha);
  expect(exact).not.toContain('DEPLOYED_');
  expect(exact).toContain('health.coreOk is not true');
}, 60_000);
