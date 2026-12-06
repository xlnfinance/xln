import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { Level } from 'level';
import { keyFrame } from '../../node/storage/keys';
import { startStandaloneWatchtowerServer } from '../../node/watchtower/standalone-server';
import { createWatchtowerStore } from '../../node/watchtower/store';

const root = resolve(import.meta.dir, '../../..');
const runbookPath = 'docs/deployment/ops-runbook.md';
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const runbook = read(runbookPath);
const scripts: Record<string, string> = JSON.parse(read('package.json')).scripts;
const shellBlocks = [...runbook.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(match => match[1]!.trim());
const replayCommand =
  /^XLN_DB_PATH="\$WAL_COPY" bun -e '([\s\S]+)' "\$RUNTIME_ID" "\$CHECKPOINT_HEIGHT" "\$EXPECTED_HEIGHT" "\$EXPECTED_STATE_HASH" "\$RUNTIME_SEED_FILE"$/;
const inlineCode = [...runbook.matchAll(/`([^`\n]+)`/g)].map(match => match[1]!);
const towerSource = 'core/node/watchtower/standalone-server.ts';
const launcherSource = 'scripts/deployment/deploy-platform.sh';
const lookupKey = `0x${'42'.repeat(32)}`;
const towerPrivateKey = `0x${'24'.repeat(32)}`;

function repoPath(path: string, base = root): string {
  const resolved = relative(root, resolve(base, path));
  expect(resolved, path).not.toMatch(/^(?:\.\.\/|\.\.$)/);
  expect(existsSync(join(root, resolved)), path).toBe(true);
  return resolved;
}

const relativeLinks = [...runbook.matchAll(/\]\(([^)\s]+)\)/g)]
  .map(match => match[1]!)
  .filter(target => !/^(?:https?:\/\/|#)/.test(target));

test('runbook repository paths, CLI entrypoints, flags, environment keys and metrics resolve', () => {
  expect(shellBlocks.length).toBeGreaterThan(0);
  expect(relativeLinks.length).toBeGreaterThan(0);
  const linkedPaths = relativeLinks.map(link => repoPath(link.split('#')[0]!, join(root, dirname(runbookPath))));
  const linkedSources = linkedPaths
    .filter(path => /\.(?:ts|sh)$/.test(path) && !path.endsWith('.test.ts'))
    .map(read)
    .join('\n');
  for (const code of inlineCode) {
    if (/^(?:[\w.-]+\/)+[\w./-]+$|^[\w.-]+\.(?:ts|sh|json|md|sol)$/.test(code)) {
      repoPath(code);
    }
    const key = code.match(/^(XLN_[A-Z0-9_]+|xln_[a-z0-9_]+)(?:=\d+)?$/)?.[1];
    if (key) {
      expect(new RegExp(`\\b${key}\\b`).test(linkedSources), code).toBe(true);
    }
    if (code.startsWith('--enable-')) {
      checkCliFlags(read(towerSource), [code]);
    } else if (code.startsWith('--')) {
      expect(read(launcherSource).includes(code), code).toBe(true);
    }
  }
  for (const block of shellBlocks) checkShellBlock(block);
});

function checkShellBlock(block: string): void {
  const syntax = Bun.spawnSync(['bash', '-n'], { stdin: Buffer.from(block), stdout: 'pipe', stderr: 'pipe' });
  expect(syntax.exitCode, syntax.stderr.toString()).toBe(0);
  const replay = block.match(replayCommand);
  if (replay) {
    const imports = [...replay[1]!.matchAll(/from "(\.\/[^"]+)"/g)];
    expect(imports.length).toBeGreaterThan(0);
    for (const [, path] of imports) repoPath(path!);
    return;
  }
  for (const line of block.split('\n')) {
    const [binary, operation, target, ...args] = line.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [];
    if (binary !== 'bun') {
      checkOperatorCommand(
        [binary, operation, target, ...args].filter(value => value !== undefined),
        line,
      );
      continue;
    }
    if (operation === 'run') {
      expect(Object.hasOwn(scripts, target!), line).toBe(true);
      const script = scripts[target!]!;
      const entrypoints = [...script.matchAll(/\bbun (?:--[\w-]+ )*([\w./-]+\.ts)(?=\s|$)/g)].map(match =>
        repoPath(match[1]!),
      );
      if (args.length > 0) checkCliFlags(entrypoints.map(read).join('\n'), args);
    } else if (operation === 'test') {
      repoPath(target!);
      expect(args, line).toEqual([]);
    } else if (operation === '--version') {
      expect(target, line).toBeUndefined();
    } else {
      expect(operation, line).toMatch(/\.ts$/);
      checkCliFlags(read(repoPath(operation!)), [target!, ...args]);
    }
  }
}

function checkOperatorCommand([binary, ...args]: string[], line: string): void {
  const [first, ...rest] = args;
  switch (binary) {
    case 'curl': {
      expect(args.slice(0, 2), line).toEqual(['-fsS', '-o']);
      expect(args, line).toHaveLength(4);
      const url = new URL(args[3]!);
      expect(url.origin, line).toBe('http://localhost:8080');
      expect(inlineCode, line).toContain(`GET ${url.pathname}`);
      break;
    }
    case 'jq':
      expect(args, line).toHaveLength(2);
      expect(first, line).toMatch(/^'.+'$/);
      break;
    case 'pm2':
      if (first === 'status') {
        expect(rest, line).toEqual([]);
      } else {
        expect(first, line).toBe('logs');
        expect(rest, line).toHaveLength(4);
        expect(read(launcherSource), line).toContain(`--name ${rest[0]} `);
        expect(rest.slice(1), line).toEqual(['--lines', expect.stringMatching(/^[1-9]\d*$/), '--nostream']);
      }
      break;
    case 'tar':
      expect(first, line).toBe('-czf');
      expect(rest.length, line).toBeGreaterThan(1);
      break;
    case 'bash': {
      const source = read(repoPath(first!));
      expect(first, line).toMatch(/^scripts\/.*\.sh$/);
      expect(rest.length, line).toBeGreaterThan(0);
      const selectors = rest.filter((arg, index) => arg.startsWith('--') || (index === 0 && !arg.startsWith('"')));
      for (const selector of selectors) {
        expect(selector, line).toMatch(/^(?:--)?[a-z][a-z0-9-]*$/);
        expect(new RegExp(`^\\s*${selector}\\)`, 'm').test(source), line).toBe(true);
      }
      break;
    }
    default:
      throw new Error(`RUNBOOK_COMMAND_FORM_UNKNOWN:${line}`);
  }
}

function checkCliFlags(source: string, args: string[]): void {
  const flags = args.filter(word => word.startsWith('--')).map(word => word.split('=')[0]!);
  for (const flag of flags) {
    expect(flag).toMatch(/^--[a-z][a-z0-9-]*$/);
    expect(new RegExp(`(?:indexOf|includes|has|get)\\(['"]${flag}['"]\\)`).test(source), flag).toBe(true);
  }
}

test('documented HTTP routes dispatch to the expected handlers', async () => {
  const dir = mkdtempSync('/tmp/xln-ops-tower-');
  const tower = startStandaloneWatchtowerServer({
    host: '127.0.0.1',
    port: 0,
    dbPath: dir,
    towerPrivateKey,
    enableOperatorApi: true,
    operatorToken: 'drill-token',
  });
  const routes = [...runbook.matchAll(/`(GET|PUT|POST|DELETE|PATCH|HEAD|OPTIONS) (\/[^\s`]+)`/g)];
  const orchestrator = read('core/node/orchestrator/orchestrator.ts');
  const expectedRoutes = new Map<string, [number, string | null]>([
    ['GET /healthz', [200, null]],
    ['GET /api/tower/healthz', [200, null]],
    ['PUT /api/tower/appointment', [400, 'TOWER_ARCHIVE_PAIR_INVALID']],
    ['GET /api/tower/receipt/<lookup-key>', [404, 'TOWER_RECEIPT_NOT_FOUND']],
    ['POST /api/tower/restore', [404, 'TOWER_BUNDLE_NOT_FOUND']],
    ['PUT /api/push/register', [404, 'WATCHTOWER_PUSH_WAKE_DISABLED']],
    ['POST /api/push/unregister', [404, 'WATCHTOWER_PUSH_WAKE_DISABLED']],
    ['GET /api/watchtower/actions/<lookup-key>', [401, 'WATCHTOWER_OPERATOR_AUTH_REQUIRED']],
    ['POST /api/watchtower/sweep', [401, 'WATCHTOWER_OPERATOR_AUTH_REQUIRED']],
  ]);
  try {
    expect(routes.length).toBeGreaterThan(0);
    for (const [reference, method, path] of routes) {
      if (path === '/api/health' || path === '/api/metrics') {
        expect(method).toBe('GET');
        expect(orchestrator, reference).toContain(`pathname === '${path}'`);
        continue;
      }
      const result = expectedRoutes.get(`${method} ${path}`);
      if (!result) throw new Error(`RUNBOOK_HTTP_PROBE_REQUIRED:${reference}`);
      const body = path === '/api/tower/appointment' ? '[]' : `{"lookupKey":"${lookupKey}"}`;
      const response = await tower.server.fetch(
        new Request(`http://localhost${path!.replace('<lookup-key>', lookupKey)}`, {
          method: method!,
          ...(method === 'GET' ? {} : { body, headers: { 'content-type': 'application/json' } }),
        }),
      );
      expect(response.status, reference).toBe(result[0]);
      const payload = await response.json();
      if (result[1]) {
        expect(payload, reference).toMatchObject({ ok: false, error: result[1] });
      } else {
        expect(payload, reference).toMatchObject({
          ok: true,
          service: 'xln-watchtower',
          signerAddress: tower.store.signerAddress,
          sweep: { enabled: false, healthy: true },
          pushWake: { enabled: false, healthy: true },
          operatorApi: { enabled: true, auth: 'bearer' },
          stats: { lookupCount: 0, lastResortAppointmentCount: 0, actionReceiptCount: 0 },
        });
      }
    }
  } finally {
    await tower.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('operator health exposes tokenless loopback mode', async () => {
  const dir = mkdtempSync('/tmp/xln-ops-operator-');
  const tower = startStandaloneWatchtowerServer({
    host: '127.0.0.1',
    port: 0,
    dbPath: dir,
    towerPrivateKey,
    enableOperatorApi: true,
  });
  try {
    const health = await tower.server.fetch(new Request('http://localhost/healthz'));
    expect(await health.json()).toMatchObject({ operatorApi: { enabled: true, auth: 'local-only' } });
    const sweep = await tower.server.fetch(
      new Request('http://localhost/api/watchtower/sweep', { method: 'POST', body: '{}' }),
    );
    expect(sweep.status).toBe(200);
    expect(await sweep.json()).toMatchObject({ ok: true, scanned: 0, submitted: 0, errors: 0 });
  } finally {
    await tower.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watchtower retains a receipt across reopen and prunes it after the TTL', async () => {
  const dir = mkdtempSync('/tmp/xln-ops-prune-');
  let now = 1_000_000;
  const options = { dbPath: dir, towerPrivateKey, receiptTtlMs: 60_000, now: () => now };
  let store = createWatchtowerStore(options);
  const receipt = {
    id: 'drill',
    lookupKey,
    runtimeId: store.signerAddress,
    towerMode: 'delayed_last_resort',
    actionKind: 'counter_dispute_only',
    triggerHint: 'drill',
    appointmentSequence: 1,
    status: 'skipped',
    createdAt: now,
  } as const;
  try {
    await store.appendActionReceipt(receipt);
    await store.close();
    store = createWatchtowerStore(options);
    expect(await store.getStats()).toMatchObject({ actionReceiptCount: 1 });
    expect(await store.listActionReceipts(lookupKey)).toEqual([receipt]);
    expect(await store.pruneExpired()).toEqual({ deleted: 0 });
    now += 60_001;
    expect(await store.pruneExpired()).toEqual({ deleted: 1 });
    expect(await store.getStats()).toMatchObject({ actionReceiptCount: 0 });
    expect(await store.listActionReceipts(lookupKey)).toEqual([]);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function runBun(dbPath: string, args: string[]) {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd: root,
    env: { ...process.env, XLN_DB_PATH: dbPath },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 15_000,
  });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

type PersistenceFixture = {
  runtimeId: string;
  checkpointHeight: number;
  latestHeight: number;
  verifyFromGenesis: { expectedStateHash: string };
};

describe('WAL backup and recovery', () => {
  let dir: string;
  let fixture: PersistenceFixture;

  beforeAll(() => {
    dir = mkdtempSync('/tmp/xln-ops-wal-');
    const result = runBun(join(dir, 'source'), ['core/scripts/operations/persistence/persistence-wal-smoke.ts']);
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const report = result.stdout.split('persistence-wal-smoke passed\n')[1];
    if (!report) throw new Error('PERSISTENCE_FIXTURE_REPORT_MISSING');
    fixture = JSON.parse(report);
    expect(fixture.latestHeight).toBeGreaterThan(fixture.checkpointHeight);
    expect(fixture.verifyFromGenesis.expectedStateHash).toMatch(/^0x[0-9a-f]{64}$/);
    writeFileSync(join(dir, 'fixture-seed'), 'persist-cli-seed alpha beta gamma delta epsilon zeta', { mode: 0o600 });
  }, 20_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const replay = (dbPath: string, expectedStateHash = fixture.verifyFromGenesis.expectedStateHash) => {
    const matches = shellBlocks.flatMap(block => block.match(replayCommand)?.[1] ?? []);
    expect(matches).toHaveLength(1);
    return runBun(dbPath, [
      '-e',
      matches[0]!,
      fixture.runtimeId,
      String(fixture.checkpointHeight),
      String(fixture.latestHeight),
      expectedStateHash,
      join(dir, 'fixture-seed'),
    ]);
  };

  test('a stopped LevelDB copy replays to the original committed height and hash', () => {
    const copy = join(dir, 'restored');
    cpSync(join(dir, 'source'), copy, { recursive: true });
    const result = replay(copy);
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const summary = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
    expect(summary).toMatchObject({
      ok: true,
      selectedSnapshotHeight: fixture.checkpointHeight,
      latestHeight: fixture.latestHeight,
      restoredHeight: fixture.latestHeight,
      expectedStateHash: fixture.verifyFromGenesis.expectedStateHash,
      actualStateHash: fixture.verifyFromGenesis.expectedStateHash,
      matchesCapturedHead: true,
    });
  }, 20_000);

  test('an internally valid WAL fails closed when its hash differs from the captured head', () => {
    const copy = join(dir, 'wrong-head');
    cpSync(join(dir, 'source'), copy, { recursive: true });
    const wrongHash = `0x${'0'.repeat(64)}`;
    const result = replay(copy, wrongHash);
    expect(result.exitCode, result.stdout + result.stderr).toBe(2);
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1)!)).toMatchObject({
      ok: true,
      restoredHeight: fixture.latestHeight,
      capturedStateHash: wrongHash,
      actualStateHash: fixture.verifyFromGenesis.expectedStateHash,
      matchesCapturedHead: false,
    });
  }, 20_000);

  test('a missing committed WAL frame fails closed at its exact height', async () => {
    const copy = join(dir, 'corrupt');
    cpSync(join(dir, 'source'), copy, { recursive: true });
    const missing = fixture.checkpointHeight + 1;
    const db = new Level<Buffer, Buffer>(join(copy, `${fixture.runtimeId}-wal`), {
      keyEncoding: 'binary',
      valueEncoding: 'buffer',
    });
    try {
      expect((await db.get(keyFrame(missing)))?.byteLength).toBeGreaterThan(0);
      await db.del(keyFrame(missing));
    } finally {
      await db.close();
    }
    const result = replay(copy);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(`REPLAY_INVARIANT_FAILED: missing persisted frame at height ${missing}`);
    expect(result.stdout).not.toContain('"ok":true');
  }, 20_000);
});
