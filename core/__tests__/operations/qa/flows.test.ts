import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogProblems, FLOW_GROUPS, FLOWS, OTHER_SPECS, SVELTE_SPECS } from '../../../qa/flow/catalog';
import { exposedTests, flowCommands, flowIds } from '../../../qa/flow/control';
import { decodeFlowIndex, decodeFlowRun, decodeFlowTest, EVIDENCE_PATH } from '../../../qa/flow/evidence';
import { describeLastWalk } from '../../../qa/flow/last-walk';
import { createQaServer } from '../../../qa/flow/serve';
import { safeStringify } from '../../../protocol/serialization';
import { publishWalk, walkRecord } from '../../../../scripts/qa/live-walk';
import { describeMachines } from '../../../../tests/utils/flow/recorder.mts';
import { lockUntilExit } from '../../../../tools/stand/metadata';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const undo of cleanup.splice(0)) undo(); });

const specs = [...FLOWS.flatMap(flow => flow.tests), ...Object.keys(OTHER_SPECS), ...SVELTE_SPECS];
const files = [...new Set(specs.map(spec => spec.split('::')[0] ?? ''))];
const titled = specs.filter(spec => spec.includes('::')).map(spec => {
  const [file = '', title = ''] = spec.split('::');
  return { file, title };
});

test('a spec outside every flow, a missing spec and a forgotten title are all reported', () => {
  expect(catalogProblems(files, titled)).toEqual([]);
  expect(catalogProblems([...files, 'ui/tests/e2e-new.spec.ts'], titled)).toEqual(['FLOW_MISSING_FOR_SPEC:ui/tests/e2e-new.spec.ts']);
  const [removed = ''] = Object.keys(OTHER_SPECS);
  expect(catalogProblems(files.filter(file => file !== removed), titled)).toEqual([`FLOW_SPEC_MISSING:${removed}`]);
  // A renamed test of the switched-off wallet would otherwise slip back into every run.
  const [renamed = ''] = SVELTE_SPECS.filter(spec => spec.includes('::'));
  expect(catalogProblems(files, titled.filter(({ file, title }) => `${file}::${title}` !== renamed))).toEqual([`FLOW_SPEC_MISSING:${renamed}`]);
  const company = 'ui/tests/e2e-tutorial-company.spec.ts';
  expect(catalogProblems(files, [...titled, { file: company, title: 'a new one' }])).toEqual([`FLOW_MISSING_FOR_TEST:${company}::a new one`]);
});

test('a flow, a group and everything become flows to run, and an unknown one is refused', () => {
  expect(flowIds('pay')).toEqual(['pay']);
  expect(flowIds('payments')).toContain('faucet');
  expect(flowIds('all')).toEqual(FLOWS.map(flow => flow.id));
  expect(() => flowIds('nothing')).toThrow('FLOW_UNKNOWN');
});

test('every flow has commands that name each of its specs once', () => {
  for (const flow of FLOWS) {
    const commands = flowCommands(flow.id, '/work', false);
    const named = commands.flatMap(command => [
      ...(command.env['XLN_LOCAL_PROD_SMOKE_WALLET_TESTS']?.split(',') ?? [])
        .map(file => ['ui/tests/' + file, command.env['XLN_LOCAL_PROD_SMOKE_WALLET_EXACT']].filter(Boolean).join('::')),
      ...command.argv.filter(arg => arg.startsWith('--pw-files=')).flatMap(arg => JSON.parse(arg.slice('--pw-files='.length)) as string[]),
    ]);
    expect(named.sort()).toEqual([...flow.tests].sort());
  }
  expect(FLOW_GROUPS.length).toBe(10);
});

test('evidence paths and records cannot leave the run directory', () => {
  for (const path of ['index.json', 'walk.json', 'runs/pay-1/run.json', 'runs/pay-1/test-1-0/step-1.jpg']) expect(EVIDENCE_PATH.test(path)).toBe(true);
  for (const path of ['../index.json', 'runs/../run.json', 'runs/pay-1/test/../../x.jpg', 'runs/pay-1/test.json', 'index.json?x']) {
    expect(EVIDENCE_PATH.test(path)).toBe(false);
  }
  const record = { file: 'ui/tests/e2e-payment.spec.ts', hidden: false, title: 'Pay', startedAt: 1, durationMs: 2, status: 'passed', steps: [], videos: [{ file: '../video.webm', startMs: 0 }] };
  expect(() => decodeFlowTest(record)).toThrow('FLOW_EVIDENCE_INVALID');
  expect(() => decodeFlowTest({ ...record, videos: [], file: 'ui/tests/../../secret.spec.ts' })).toThrow('FLOW_EVIDENCE_INVALID');
  expect(() => decodeFlowIndex({ runs: [{ id: 'x' }] })).toThrow();
});

test('a picture of a test that switched its video off is found, whatever its record says', () => {
  const repo = mkdtempSync(join(tmpdir(), 'xln-hidden-'));
  cleanup.push(() => rmSync(repo, { recursive: true }));
  const run = join(repo, 'run');
  const step = {
    title: 'Type the password', startMs: 0, durationMs: 1, status: 'passed',
    pictures: [] as string[], machines: [], consoleErrors: [] as string[], gaps: [], error: '',
  };
  const record = (name: string, file: string, hidden: boolean, shown: Partial<typeof step> = {}) => {
    mkdirSync(join(run, name), { recursive: true });
    writeFileSync(join(run, name, 'test.json'), safeStringify({
      file, title: name, hidden, startedAt: 1, durationMs: 1, status: 'passed', videos: [], steps: [{ ...step, ...shown }],
    }));
  };
  mkdirSync(join(repo, 'ui/tests'), { recursive: true });
  writeFileSync(join(repo, 'ui/tests/open.spec.ts'), "test.use({ trace: 'off' });");
  writeFileSync(join(repo, 'ui/tests/closed.spec.ts'), "test.use({ trace: 'off', video: 'off' });");
  record('test-1-0', 'ui/tests/open.spec.ts', false, { pictures: ['test-1-0/a.jpg'] });
  record('test-2-0', 'ui/tests/closed.spec.ts', true);
  expect(exposedTests(repo, run)).toEqual([]);
  record('test-3-0', 'ui/tests/closed.spec.ts', false, { pictures: ['test-3-0/a.jpg'] });
  record('test-4-0', 'ui/tests/closed.spec.ts', true, { consoleErrors: ['secret'] });
  writeFileSync(join(run, 'test-2-0/step-1-page-1.jpg'), 'picture');
  expect(exposedTests(repo, run).sort()).toEqual(['test-2-0', 'test-3-0', 'test-4-0']);
});

test('machine lines count equal events and say when frames are left out', () => {
  const frame = (height: number) => ({
    height, timestamp: 1_700_000_000_000 + height, hash: '0xabc', runtimeTxs: 0, entityInputs: 1, entityTxs: 2, jInputs: 0,
    touchedAccounts: 1, touchedEntities: 1,
  });
  const event = { chain: false, title: 'Payment sent', height: 9, facts: 'USDC' };
  const lines = describeMachines({ runtime: 'a', after: 5, height: 9, frames: [8, 9].map(frame), events: [event, event] }, 1);
  expect(lines.map(line => `${line.machine}: ${line.text}`)).toEqual([
    'Runtime: Committed 4 frames, 6 to 9', 'Entity: Ran 4 Entity transactions', 'Account: Changed Accounts 2 times',
    'Account: Payment sent ×2',
  ]);
  expect(lines[0]?.details[0]).toBe('Only the newest 2 frames are described.');
  expect(describeMachines({ runtime: 'a', after: 9, height: 9, frames: [], events: [] }, 1)).toEqual([]);
});

/** One raw request, because fetch does not let a caller choose Host and Sec-Fetch-Site. */
const request = (port: number, method: string, path: string, headers: Record<string, string>, body = '') =>
  new Promise<string>((done, fail) => {
    let answer = '';
    const socket = connect(port, '127.0.0.1', () => {
      const all = { Host: `127.0.0.1:${port}`, Connection: 'close', 'Content-Length': String(body.length), ...headers };
      socket.end(`${method} ${path} HTTP/1.1\r\n${Object.entries(all).map(([key, value]) => `${key}: ${value}\r\n`).join('')}\r\n${body}`);
    });
    socket.on('data', chunk => { answer += String(chunk); });
    socket.once('error', fail);
    socket.once('close', () => done(answer));
  });

test('the local server answers only its own page and refuses an unknown flow before anything starts', async () => {
  const root = join(mkdtempSync(join(tmpdir(), 'xln-flows-')), 'flows');
  cleanup.push(() => rmSync(join(root, '..'), { recursive: true }));
  mkdirSync(join(root, 'runs/interrupted-1'), { recursive: true });
  writeFileSync(join(root, 'runs/interrupted-1/run.json'), '{}');
  const server = createServer();
  await new Promise<void>(done => { server.listen(0, '127.0.0.1', done); });
  cleanup.push(() => { server.close(); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('PORT_MISSING');
  const { port } = address;
  const handle = createQaServer(process.cwd(), port, root);
  server.on('request', (req, res) => { void handle(req, res).then(done => { if (!done) res.writeHead(418).end(); }); });
  const own = { 'Sec-Fetch-Site': 'same-origin' };

  expect(readdirSync(join(root, 'runs'))).toEqual([]);
  expect(await request(port, 'GET', '/qa-evidence/index.json', own)).toContain('{"runs":[]}');
  expect(await request(port, 'GET', '/qa', own)).toStartWith('HTTP/1.1 418');
  const order = safeStringify({ flows: ['pay'], watch: false });
  for (const headers of [{}, { 'Sec-Fetch-Site': 'cross-site' }, { ...own, Host: 'qa.example' }]) {
    expect(await request(port, 'POST', '/__qa/run', headers, order)).toStartWith('HTTP/1.1 403');
  }
  expect(await request(port, 'POST', '/__qa/run', own, '{"flows":["../x"],"watch":false}')).toContain('FLOW_ORDER_INVALID');
  expect(readFileSync(join(root, 'index.json'), 'utf8')).toBe('{"runs":[]}');
});

const HOUR = 60 * 60_000;
const walkSource = { commit: 'abc', dirty: false, startedAt: Date.UTC(2026, 0, 2, 13, 5) };
const temporary = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-walk-'));
  cleanup.push(() => rmSync(directory, { recursive: true }));
  return directory;
};
/** What the recorder leaves of a walk that got as far as its payment. */
const recordedWalk = (directory: string, status: 'running' | 'passed' | 'failed', error = ''): string => {
  const step = { startMs: 0, durationMs: 1, pictures: [], machines: [], consoleErrors: [], gaps: [] };
  mkdirSync(join(directory, 'test-1-0'), { recursive: true });
  writeFileSync(join(directory, 'test-1-0/test.json'), safeStringify({
    file: 'ui/tests/e2e-live-walk.spec.ts', title: 'Walk', hidden: false, startedAt: 1, durationMs: 2, status, videos: [],
    steps: [{ ...step, title: 'Open the wallet.', status: 'passed', error: '' }, { ...step, title: 'Pay a friend.', status, error }],
  }));
  return directory;
};

test('a walk that passed, failed, was cut off or never opened a browser leaves a record that says so', () => {
  const root = temporary();
  const said = 'The last walk of a new person through the wallet, 2026-01-02 13:05 UTC, ';
  const now = walkSource.startedAt;

  const passed = walkRecord(recordedWalk(join(root, 'passed'), 'passed'), walkSource, { exitCode: 0, log: '1 passed' });
  expect(passed).toMatchObject({ id: `walk-${now}`, flow: 'live-walk', wallet: 'react', status: 'passed', step: '' });
  expect(describeLastWalk(passed, now + 2 * HOUR)).toEqual({ ok: true, text: `${said}passed.` });
  // A good record that nobody replaces is no good news.
  expect(describeLastWalk(passed, now + 2 * HOUR + 1)).toEqual({ ok: false, text: `No new walk for more than two hours. ${said}passed.` });
  expect(walkRecord(join(root, 'passed'), walkSource, { exitCode: 1, log: '' })).toMatchObject({ status: 'failed', step: 'Close the browser.' });

  const failed = walkRecord(recordedWalk(join(root, 'failed'), 'failed', 'Error: The wallet refused.\nOn the screen: No route to a friend\nat ui/tests/a.ts:1'),
    walkSource, { exitCode: 1, log: '1 failed' });
  expect(describeLastWalk(failed, now)).toEqual({ ok: false, text: `${said}failed at “Pay a friend.” with these words: No route to a friend` });

  const cutOff = walkRecord(recordedWalk(join(root, 'cut-off'), 'running'), walkSource, { exitCode: 124, log: 'The walk was stopped after 10 minutes.' });
  expect(cutOff).toMatchObject({ status: 'failed', step: 'Pay a friend.', log: 'The walk was stopped after 10 minutes.' });
  expect(cutOff.tests[0]?.steps.map(step => step.status)).toEqual(['passed', 'failed']);
  expect(decodeFlowRun(JSON.parse(safeStringify(cutOff)))).toEqual(cutOff);

  mkdirSync(join(root, 'closed'));
  const closed = walkRecord(join(root, 'closed'), walkSource, { exitCode: 1, log: 'Running 1 test\n    Error: No browser here\n  1 failed' });
  expect(describeLastWalk(closed, now).text).toBe(`${said}failed at “Open the browser.” with these words: Error: No browser here`);
  expect(describeLastWalk(null, now).ok).toBe(false);
});

test('a new walk replaces the last one at once and touches no other run', () => {
  const root = join(temporary(), 'flows');
  const publish = (startedAt: number): void => {
    const directory = recordedWalk(`${root}-walk`, 'passed');
    publishWalk(root, directory, walkRecord(directory, { ...walkSource, startedAt }, { exitCode: 0, log: '' }));
  };
  const last = (): string => decodeFlowRun(JSON.parse(readFileSync(join(root, 'walk.json'), 'utf8'))).id;
  mkdirSync(join(root, 'runs/pay-react-1'), { recursive: true });
  publish(1);
  publish(2);
  expect(last()).toBe('walk-2');
  expect(readdirSync(join(root, 'runs')).sort()).toEqual(['pay-react-1', 'walk-2']);
  // Whatever stops the next one before its last step, readers keep a whole record.
  writeFileSync(join(root, 'runs/walk-3'), 'in the way');
  expect(() => publish(3)).toThrow();
  expect(last()).toBe('walk-2');
  expect(readdirSync(join(root, 'runs/walk-2')).sort()).toEqual(['run.json', 'test-1-0']);
});

test('a second walk ends at once and leaves the record of the first alone', () => {
  const evidence = temporary();
  mkdirSync(join(evidence, 'qa/flows-walk/record'), { recursive: true });
  expect(lockUntilExit(join(evidence, 'qa/flows-walk.lock'))).toBe(true);
  // A file, because Bun can lose the captured output of a nested Bun.
  const log = openSync(join(evidence, 'second.log'), 'w');
  const second = spawnSync(process.execPath, ['scripts/qa/live-walk.ts', 'http://127.0.0.1:9/ui/'], {
    env: { ...process.env, QA_EVIDENCE_ROOT: evidence }, stdio: ['ignore', log, log],
  });
  closeSync(log);
  expect(readFileSync(join(evidence, 'second.log'), 'utf8')).toContain('LIVE_WALK_ALREADY_RUNNING');
  expect(second.status).toBe(1);
  expect(readdirSync(join(evidence, 'qa/flows'))).toEqual([]);
  expect(readdirSync(join(evidence, 'qa/flows-walk'))).toEqual(['record']);
});

test('the hourly service runs the same command with the pinned Bun', () => {
  const { packageManager, scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as { packageManager: string; scripts: Record<string, string> };
  expect(readFileSync('scripts/operations/xln-live-walk.service', 'utf8'))
    .toContain(`/toolchains/bun-${packageManager.slice('bun@'.length)}/${scripts['qa:walk']} https://`);
});
