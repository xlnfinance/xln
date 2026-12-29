import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from '../../tools/launch/global-launch-readiness.ts';
import {
  CORE_CONTRACTS,
  EIP170_MAX_BYTECODE_BYTES,
  MAX_RESPONSE_BYTES,
  canonicalJson,
  computeDeployedBytecodeBytes,
  normalizeBaseHttpUrl,
  runGlobalLaunchReadiness,
  runLiveReadinessChecks,
  runLocalReadinessChecks,
} from '../../tools/launch/readiness-checks.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const CLI_PATH = join(REPO_ROOT, 'tools/launch/global-launch-readiness.ts');
const DEP_ADDR = '0x1111111111111111111111111111111111111111';
const REG_ADDR = '0x2222222222222222222222222222222222222222';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const USDC_ADDR = '0x3333333333333333333333333333333333333333';
const HUB_ID = '0x0000000000000000000000000000000000000000000000000000000000000002';

const SEC_HEADERS: Record<string, string> = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'self'",
  'referrer-policy': 'strict-origin-when-cross-origin',
};

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  while (servers.length > 0) servers.pop()?.stop(true);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const startFixtureServer = (overrides: {
  health?: unknown;
  healthStatus?: number;
  jurisdictions?: unknown;
  hubs?: unknown;
  tokens?: unknown;
  uiHeaders?: Record<string, string>;
  uiStatus?: number;
  topupHeaders?: Record<string, string>;
  watchtowerBody?: unknown;
  watchtowerPath?: string;
  watchtowerStatus?: number;
  hangHealth?: boolean;
  oversizedHealth?: boolean;
  chunkedOversizedHealth?: boolean;
  redirectUi?: string;
} = {}) => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/health') {
        if (overrides.hangHealth) {
          await new Promise<void>(resolveSleep => {
            const timer = setTimeout(resolveSleep, 5_000);
            req.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              resolveSleep();
            }, { once: true });
          });
          return new Response('aborted', { status: 504 });
        }
        if (overrides.oversizedHealth) {
          return new Response('x'.repeat(MAX_RESPONSE_BYTES + 128), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (overrides.chunkedOversizedHealth) {
          const chunk = new Uint8Array(512 * 1024).fill(0x78);
          let sent = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent >= MAX_RESPONSE_BYTES + 512 * 1024) {
                controller.close();
                return;
              }
              sent += chunk.byteLength;
              controller.enqueue(chunk);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return Response.json(overrides.health ?? {
          coreOk: true,
          systemOk: true,
          hubMesh: { ok: true },
          marketMaker: { ok: true },
          custody: { ok: true },
        }, { status: overrides.healthStatus ?? 200 });
      }
      if (url.pathname === '/api/jurisdictions') {
        return Response.json(overrides.jurisdictions ?? {
          jurisdictions: {
            ethereum: {
              status: 'active',
              chainId: 31337,
              rpc: '/rpc',
              contracts: { depository: DEP_ADDR, entityRegistry: REG_ADDR },
            },
          },
        });
      }
      if (url.pathname === '/api/hubs') {
        return Response.json(overrides.hubs ?? {
          hubs: [
            {
              entityId: HUB_ID,
              online: true,
              metadata: {
                jurisdiction: {
                  chainId: 31337,
                  depositoryAddress: DEP_ADDR,
                  entityRegistryAddress: REG_ADDR,
                },
              },
            },
          ],
        });
      }
      if (url.pathname === '/api/tokens') {
        return Response.json(overrides.tokens ?? {
          tokens: [{ tokenId: 1, symbol: 'USDC', address: USDC_ADDR, decimals: 6 }],
        });
      }
      if (url.pathname === '/ui/') {
        if (overrides.redirectUi) {
          return new Response(null, { status: 302, headers: { location: overrides.redirectUi } });
        }
        return new Response('<html>ok</html>', {
          status: overrides.uiStatus ?? 200,
          headers: overrides.uiHeaders ?? SEC_HEADERS,
        });
      }
      if (url.pathname === '/topup/') {
        return new Response('<html>topup</html>', {
          status: 200,
          headers: overrides.topupHeaders ?? SEC_HEADERS,
        });
      }
      if (url.pathname === (overrides.watchtowerPath ?? '/healthz')) {
        return Response.json(overrides.watchtowerBody ?? { ok: true, service: 'xln-watchtower' }, {
          status: overrides.watchtowerStatus ?? 200,
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  servers.push(server);
  return server.url.origin;
};

const createTempRepoFixture = (opts: {
  bytecodeBytes?: number;
  abiDrift?: boolean;
  emptyAbi?: boolean;
  tamperBoard?: boolean;
  manifest?: unknown;
} = {}): string => {
  const root = mkdtempSync(join(tmpdir(), 'xln-launch-readiness-'));
  tempDirs.push(root);
  const byteCount = opts.bytecodeBytes ?? 1_000;
  const deployedBytecode = `0x${'ab'.repeat(byteCount)}`;
  const abi = opts.emptyAbi ? [] : [{ type: 'function', name: 'ping', inputs: [], outputs: [] }];
  const feAbi = opts.abiDrift ? [{ type: 'function', name: 'pong', inputs: [], outputs: [] }] : abi;

  for (const name of CORE_CONTRACTS) {
    const solDir = join(root, 'jurisdictions', 'artifacts', 'solidity', `${name}.sol`);
    const feDir = join(root, 'frontend', 'static', 'contracts');
    mkdirSync(solDir, { recursive: true });
    mkdirSync(feDir, { recursive: true });
    writeFileSync(join(solDir, `${name}.json`), JSON.stringify({ abi, deployedBytecode }));
    writeFileSync(join(feDir, `${name}.json`), JSON.stringify({ abi: feAbi, deployedBytecode }));
  }

  const realBoard = JSON.parse(readFileSync(join(REPO_ROOT, 'foundation-release-board.json'), 'utf8')) as Record<string, unknown>;
  if (opts.tamperBoard) realBoard['threshold'] = 99;
  writeFileSync(join(root, 'foundation-release-board.json'), JSON.stringify(realBoard));

  const releasesDir = join(root, 'docs', 'releases');
  mkdirSync(releasesDir, { recursive: true });
  writeFileSync(
    join(releasesDir, 'manifest.json'),
    JSON.stringify(opts.manifest ?? { schemaVersion: 1, latest: '0.1.31', releases: [{ version: '0.1.31' }] }),
  );
  return root;
};

const runCli = async (args: readonly string[]) => {
  const proc = Bun.spawn(['bun', CLI_PATH, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
};

describe('pure helpers', () => {
  test('computeDeployedBytecodeBytes handles prefixes, multiple placeholders, exact boundaries, and invalid input', () => {
    expect(computeDeployedBytecodeBytes('0x60016002')).toBe(4);
    expect(computeDeployedBytecodeBytes('60016002')).toBe(4);
    const placeholder = `__$${'a'.repeat(34)}$__`;
    expect(computeDeployedBytecodeBytes(`0x60${placeholder}${placeholder}00`)).toBe(42);
    expect(computeDeployedBytecodeBytes(`0x${'ab'.repeat(EIP170_MAX_BYTECODE_BYTES)}`)).toBe(EIP170_MAX_BYTECODE_BYTES);
    expect(() => computeDeployedBytecodeBytes('0x')).toThrow('INVALID_DEPLOYED_BYTECODE_LENGTH');
    expect(() => computeDeployedBytecodeBytes('0x123')).toThrow('INVALID_DEPLOYED_BYTECODE_LENGTH');
    expect(() => computeDeployedBytecodeBytes('0xzzzz')).toThrow('INVALID_DEPLOYED_BYTECODE_HEX');
  });

  test('canonicalJson sorts object keys recursively, distinguishes nested diffs, and handles undefined', () => {
    expect(canonicalJson({ b: 1, a: [{ z: 2, y: 3 }] })).toBe(canonicalJson({ a: [{ y: 3, z: 2 }], b: 1 }));
    expect(canonicalJson({ a: [{ x: 1 }] })).not.toBe(canonicalJson({ a: [{ x: 2 }] }));
    expect(canonicalJson({ a: undefined, b: [1, undefined, 2] })).toBe('{"b":[1,null,2]}');
    expect(canonicalJson(undefined)).toBe('null');
  });

  test('normalizeBaseHttpUrl rejects query, hash, credentials, whitespace, and non-HTTP schemes', () => {
    expect(normalizeBaseHttpUrl('https://xln.finance///', 'SITE_URL')).toBe('https://xln.finance');
    expect(() => normalizeBaseHttpUrl('https://xln.finance?a=1', 'SITE_URL')).toThrow('DISALLOWED_URL_PARTS');
    expect(() => normalizeBaseHttpUrl('https://xln.finance?', 'SITE_URL')).toThrow('DISALLOWED_URL_PARTS');
    expect(() => normalizeBaseHttpUrl('https://xln.finance#', 'SITE_URL')).toThrow('DISALLOWED_URL_PARTS');
    expect(() => normalizeBaseHttpUrl('https://xln.finance#frag', 'SITE_URL')).toThrow('DISALLOWED_URL_PARTS');
    expect(() => normalizeBaseHttpUrl('https://u:p@xln.finance', 'SITE_URL')).toThrow('DISALLOWED_URL_PARTS');
    expect(() => normalizeBaseHttpUrl('ftp://xln.finance', 'SITE_URL')).toThrow('UNSUPPORTED_PROTOCOL');
    expect(() => normalizeBaseHttpUrl(' https://xln.finance', 'SITE_URL')).toThrow('INVALID_URL');
    expect(() => normalizeBaseHttpUrl('https://xln.finance/a b', 'SITE_URL')).toThrow('INVALID_URL');
  });
});

describe('runLiveReadinessChecks', () => {
  for (const [input, expected] of [
    ['/api/tower/healthz', '/api/tower/healthz'],
    ['/api/tower/', '/api/tower/healthz'],
    ['/api/watchtower-proxy/', '/api/watchtower-proxy'],
    ['/healthz/', '/healthz'],
    ['/tenant/tower', '/tenant/tower/healthz'],
  ] as const) {
    test(`uses the configured Watchtower endpoint ${input}`, async () => {
      const origin = startFixtureServer({ watchtowerPath: expected });
      const checks = await runLiveReadinessChecks({
        siteUrl: origin,
        topupUrl: `${origin}/topup`,
        watchtowerUrl: `${origin}${input}`,
      });
      const tower = checks.find(check => check.id === 'watchtower-health');
      expect(tower?.status).toBe('pass');
      expect(tower?.summary).toContain(`${origin}${expected} healthy`);
    });
  }

  test('all live checks pass against healthy fixture server incl. watchtower /healthz', async () => {
    const origin = startFixtureServer();
    const checks = await runLiveReadinessChecks({
      siteUrl: origin,
      topupUrl: `${origin}/topup`,
      watchtowerUrl: origin,
      timeoutMs: 2_000,
    });
    expect(checks.length).toBe(7);
    expect(checks.every(c => c.status === 'pass')).toBe(true);
  });

  test('fails closed on invalid jurisdictions, zero addresses, missing registry match, invalid tokens, weak headers, redirects, oversized body, unhealthy watchtower, and timeout', async () => {
    const origin = startFixtureServer({
      health: { coreOk: false, systemOk: true, hubMesh: { ok: true }, marketMaker: { ok: true }, custody: { ok: true } },
      jurisdictions: {
        jurisdictions: {
          broken: {
            status: 'active',
            chainId: 0,
            rpc: 'not-a-url',
            contracts: { depository: ZERO_ADDR, entityRegistry: REG_ADDR },
          },
        },
      },
      hubs: {
        hubs: [{ entityId: HUB_ID, online: true, metadata: { jurisdiction: { chainId: 31337, depositoryAddress: DEP_ADDR, entityRegistryAddress: ZERO_ADDR } } }],
      },
      tokens: { tokens: [{ symbol: 'BAD', address: ZERO_ADDR, decimals: 6 }] },
      uiHeaders: {
        'strict-transport-security': 'max-age=0',
        'x-content-type-options': 'sniff',
        'content-security-policy': 'default-src *',
        'referrer-policy': 'bogus-policy',
      },
      topupHeaders: { 'strict-transport-security': 'max-age=31536000', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' },
      watchtowerBody: { ok: false, service: 'xln-watchtower' },
    });
    const checks = await runLiveReadinessChecks({
      siteUrl: origin,
      topupUrl: `${origin}/topup`,
      watchtowerUrl: origin,
      timeoutMs: 2_000,
    });
    const byId = new Map(checks.map(c => [c.id, c]));
    expect(byId.get('site-health')?.status).toBe('fail');
    expect(byId.get('site-jurisdictions')?.status).toBe('fail');
    expect(byId.get('site-jurisdictions')?.summary).toContain('Invalid active jurisdiction config');
    expect(byId.get('site-hubs')?.status).toBe('fail');
    expect(byId.get('site-hubs')?.summary).toContain('no valid active jurisdictions');
    expect(byId.get('site-hub-tokens')?.status).toBe('fail');
    expect(byId.get('site-ui-headers')?.status).toBe('fail');
    expect(byId.get('site-ui-headers')?.summary).toContain('weak=');
    expect(byId.get('topup-headers')?.status).toBe('fail');
    expect(byId.get('topup-headers')?.summary).toContain('content-security-policy');
    expect(byId.get('watchtower-health')?.status).toBe('fail');

    // Warn when tokens are valid but omit USDC/USDT; fail on redirect and entityRegistry mismatch.
    const warnOrigin = startFixtureServer({
      hubs: {
        hubs: [{ entityId: HUB_ID, online: true, metadata: { jurisdiction: { chainId: 31337, depositoryAddress: DEP_ADDR, entityRegistryAddress: '0x9999999999999999999999999999999999999999' } } }],
      },
      tokens: { tokens: [{ symbol: 'WBTC', address: USDC_ADDR, decimals: 8 }] },
      redirectUi: 'https://evil.example/ui/',
    });
    const warnChecks = await runLiveReadinessChecks({
      siteUrl: warnOrigin,
      topupUrl: `${warnOrigin}/topup`,
      timeoutMs: 2_000,
    });
    const wById = new Map(warnChecks.map(c => [c.id, c.status]));
    expect(wById.get('site-hubs')).toBe('fail');
    expect(wById.get('site-hub-tokens')).toBe('warn');
    expect(wById.get('site-ui-headers')).toBe('fail');

    const statusOrigin = startFixtureServer({ uiStatus: 500, oversizedHealth: true });
    const statusChecks = await runLiveReadinessChecks({
      siteUrl: statusOrigin,
      topupUrl: `${statusOrigin}/topup`,
      timeoutMs: 2_000,
    });
    expect(statusChecks.find(c => c.id === 'site-health')?.summary).toContain('RESPONSE_TOO_LARGE');
    expect(statusChecks.find(c => c.id === 'site-ui-headers')?.status).toBe('fail');

    const chunkedOrigin = startFixtureServer({
      chunkedOversizedHealth: true,
      tokens: { tokens: [{ symbol: 'BAD', address: ZERO_ADDR, decimals: 6 }] },
      uiHeaders: { ...SEC_HEADERS, 'content-security-policy': "default-src 'self' *" },
      topupHeaders: { ...SEC_HEADERS, 'content-security-policy': "default-src  ; script-src 'self'" },
      watchtowerBody: { ok: true, service: 'other' },
    });
    const chunkedChecks = await runLiveReadinessChecks({
      siteUrl: chunkedOrigin,
      topupUrl: `${chunkedOrigin}/topup`,
      watchtowerUrl: chunkedOrigin,
      timeoutMs: 2_000,
    });
    const cById = new Map(chunkedChecks.map(c => [c.id, c]));
    expect(cById.get('site-health')?.summary).toContain('RESPONSE_TOO_LARGE');
    expect(cById.get('site-hub-tokens')?.summary).toContain('token[0]:invalid-entry');
    expect(cById.get('site-ui-headers')?.summary).toContain('content-security-policy');
    expect(cById.get('topup-headers')?.summary).toContain('content-security-policy');
    expect(cById.get('watchtower-health')?.summary).toContain('service=other');

    const badTokensOrigin = startFixtureServer({ tokens: { tokens: [null] } });
    const badTokensChecks = await runLiveReadinessChecks({
      siteUrl: badTokensOrigin,
      topupUrl: `${badTokensOrigin}/topup`,
      watchtowerUrl: badTokensOrigin,
      timeoutMs: 2_000,
    });
    expect(badTokensChecks.find(c => c.id === 'site-hub-tokens')?.summary).toContain('not-an-object');

    const emptyTokensOrigin = startFixtureServer({ tokens: { tokens: [] } });
    const emptyTokensChecks = await runLiveReadinessChecks({
      siteUrl: emptyTokensOrigin,
      topupUrl: `${emptyTokensOrigin}/topup`,
      timeoutMs: 2_000,
    });
    expect(emptyTokensChecks.find(c => c.id === 'site-hub-tokens')?.summary).toContain(':empty');

    const missingServiceOrigin = startFixtureServer({ watchtowerBody: { ok: true } });
    const missingServiceChecks = await runLiveReadinessChecks({
      siteUrl: missingServiceOrigin,
      topupUrl: `${missingServiceOrigin}/topup`,
      watchtowerUrl: missingServiceOrigin,
      timeoutMs: 2_000,
    });
    expect(missingServiceChecks.find(c => c.id === 'watchtower-health')?.status).toBe('fail');
    expect(missingServiceChecks.find(c => c.id === 'watchtower-health')?.summary).toContain('service=undefined');

    const hangOrigin = startFixtureServer({ hangHealth: true });
    const timeoutChecks = await runLiveReadinessChecks({
      siteUrl: hangOrigin,
      topupUrl: `${hangOrigin}/topup`,
      timeoutMs: 120,
    });
    expect(timeoutChecks.find(c => c.id === 'site-health')?.status).toBe('fail');
  });
});

describe('runLocalReadinessChecks', () => {
  test('checks the fixture without requiring a build of the checkout', () => {
    const cleanFixture = createTempRepoFixture();
    const fixtureChecks = runLocalReadinessChecks({ repoRoot: cleanFixture });
    expect(fixtureChecks.length).toBe(4);
    expect(fixtureChecks.every(c => c.status === 'pass')).toBe(true);
  });

  test('the checkout prepared by bun run env:build has zero local diagnostic failures', () => {
    const repoChecks = runLocalReadinessChecks({ repoRoot: REPO_ROOT });
    expect(repoChecks.length).toBe(4);
    expect(repoChecks.every(c => c.status !== 'fail')).toBe(true);
  });

  test('fails on oversized EIP-170 bytecode, ABI drift, empty ABI, tampered board, and invalid manifests; warns below 5% headroom', () => {
    const oversized = createTempRepoFixture({
      bytecodeBytes: EIP170_MAX_BYTECODE_BYTES + 1,
      abiDrift: true,
      tamperBoard: true,
      manifest: { schemaVersion: 1, latest: '9.9.9', releases: [{ version: '0.1.31' }] },
    });
    expect(runLocalReadinessChecks({ repoRoot: oversized }).every(c => c.status === 'fail')).toBe(true);

    const badManifestEntry = createTempRepoFixture({
      emptyAbi: true,
      manifest: { schemaVersion: 1, latest: '0.1.31', releases: [null] },
    });
    const badChecks = runLocalReadinessChecks({ repoRoot: badManifestEntry });
    expect(badChecks.find(c => c.id === 'frontend-contract-abi-parity')?.status).toBe('fail');
    expect(badChecks.find(c => c.id === 'release-manifest')?.status).toBe('fail');

    const lowHeadroom = createTempRepoFixture({ bytecodeBytes: 23_500 });
    expect(runLocalReadinessChecks({ repoRoot: lowHeadroom }).find(c => c.id === 'contract-bytecode-sizes')?.status).toBe('warn');
  });
});

describe('global-launch-readiness CLI & API', () => {
  test('local diagnostics never select HTTP without an explicit live mode', async () => {
    expect(parseArgs([]).options.live).toBeUndefined();
    expect(parseArgs(['--site-url=https://example.org']).options.live).toBeUndefined();
    const local = await runCli(['--json', `--repo=${createTempRepoFixture()}`]);
    expect(local.exitCode).toBe(0);
    expect(JSON.parse(local.stdout)).toMatchObject({
      purpose: 'diagnostic',
      scope: { local: 'checked', live: 'skipped', watchtower: 'skipped' },
      releaseDecision: 'not-evaluated',
      failOnWarn: false,
      ok: true,
      passCount: 4,
    });
  });

  test('a local build and a responding test network do not decide release approval', async () => {
    const origin = startFixtureServer({ watchtowerPath: '/api/tower/healthz' });
    const both = await runCli([
      '--live', '--json', `--repo=${createTempRepoFixture()}`, `--site-url=${origin}`,
      `--topup-url=${origin}/topup`, `--watchtower-url=${origin}/api/tower/healthz`,
    ]);
    expect(both.exitCode).toBe(0);
    expect(JSON.parse(both.stdout)).toMatchObject({
      purpose: 'diagnostic',
      scope: { local: 'checked', live: 'checked', watchtower: 'checked' },
      releaseDecision: 'not-evaluated',
      ok: true,
      passCount: 11,
    });
  });

  test('explicit local mode preserves the warning policy and exit codes', async () => {
    const cleanRepo = createTempRepoFixture();
    const okRun = await runCli(['--local-only', '--json', `--repo=${cleanRepo}`]);
    expect(okRun.exitCode).toBe(0);
    expect((JSON.parse(okRun.stdout) as { ok: boolean; passCount: number }).passCount).toBe(4);

    const warnRepo = createTempRepoFixture({ bytecodeBytes: 23_500 });
    const warn = await runCli(['--local-only', `--repo=${warnRepo}`]);
    expect(warn.exitCode).toBe(0);
    expect(warn.stdout).toContain('failOnWarn=false');
    const warnFail = await runCli(['--local-only', '--fail-on-warn', `--repo=${warnRepo}`]);
    expect(warnFail.exitCode).toBe(1);
    expect(warnFail.stdout).toContain('failOnWarn=true');
    expect(warnFail.stdout).toContain('SUMMARY: ok=false');
  });

  test('live-only reports skipped local and optional tower checks', async () => {
    const origin = startFixtureServer();
    const liveOk = await runCli(['--live-only', `--site-url=${origin}`, `--topup-url=${origin}/topup`]);
    expect(liveOk.exitCode).toBe(0);
    expect(liveOk.stdout).toContain('DIAGNOSTIC local=skipped live=checked watchtower=skipped releaseDecision=not-evaluated');
    expect(liveOk.stdout).toContain('SUMMARY: ok=true');
  });

  test('help describes explicit network access and invalid flags exit 2', async () => {
    const helpRun = await runCli(['--help']);
    expect(helpRun.exitCode).toBe(0);
    expect(helpRun.stdout).toContain('--fail-on-warn');
    expect(helpRun.stdout).toContain('HTTP requests require --live or --live-only');

    for (const badArgs of [
      ['--bogus'],
      ['--live-only', '--local-only'],
      ['--live', '--local-only'],
      ['--live-only', '--live'],
      ['--site-url=https://xln.finance?foo=1'],
      ['--timeout-ms=10'],
      ['--timeout-ms=1e2'],
      ['--timeout-ms=50.0'],
    ]) {
      const bad = await runCli(badArgs);
      expect(bad.exitCode).toBe(2);
      expect(bad.stderr.length).toBeGreaterThan(0);
    }

    await expect(runGlobalLaunchReadiness({})).rejects.toThrow('LAUNCH_READINESS_NO_SCOPE_SELECTED');
  });
});
