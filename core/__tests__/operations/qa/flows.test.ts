import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogProblems, FLOW_GROUPS, FLOWS, OTHER_SPECS } from '../../../qa/flow/catalog';
import { exposedTests, flowCommands, flowOrders } from '../../../qa/flow/control';
import { decodeFlowIndex, decodeFlowTest, EVIDENCE_PATH } from '../../../qa/flow/evidence';
import { createQaServer } from '../../../qa/flow/serve';
import { safeStringify } from '../../../protocol/serialization';
import { describeMachines } from '../../../../tests/utils/flow/recorder.mts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const undo of cleanup.splice(0)) undo(); });

const specs = [...FLOWS.flatMap(flow => [...flow.react, ...flow.svelte]), ...Object.keys(OTHER_SPECS)];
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
  const company = 'ui/tests/e2e-tutorial-company.spec.ts';
  expect(catalogProblems(files, [...titled, { file: company, title: 'a new one' }])).toEqual([`FLOW_MISSING_FOR_TEST:${company}::a new one`]);
});

test('a flow, a group and everything become orders, and a gap cannot be run', () => {
  expect(flowOrders('pay')).toEqual([{ flow: 'pay', wallet: 'react' }, { flow: 'pay', wallet: 'svelte' }]);
  expect(flowOrders('pay', 'svelte')).toEqual([{ flow: 'pay', wallet: 'svelte' }]);
  expect(flowOrders('payments').length).toBeGreaterThan(flowOrders('pay').length);
  expect(new Set(flowOrders('all').map(order => order.flow)).size).toBe(FLOWS.filter(flow => flow.react.length + flow.svelte.length > 0).length);
  expect(() => flowOrders('board-replace', 'svelte')).toThrow('FLOW_NOT_COVERED');
  expect(() => flowOrders('nothing')).toThrow('FLOW_NOT_COVERED');
});

test('every covered flow has commands that name each of its specs once', () => {
  for (const order of flowOrders('all')) {
    const commands = flowCommands(order, '/work', false);
    const named = commands.flatMap(command => [
      ...(command.env['XLN_LOCAL_PROD_SMOKE_WALLET_TESTS']?.split(',') ?? [])
        .map(file => ['ui/tests/' + file, command.env['XLN_LOCAL_PROD_SMOKE_WALLET_EXACT']].filter(Boolean).join('::')),
      ...command.argv.filter(arg => arg.startsWith('--pw-files=')).flatMap(arg => JSON.parse(arg.slice('--pw-files='.length)) as string[]),
    ]);
    expect(named.sort()).toEqual([...FLOWS.find(flow => flow.id === order.flow)![order.wallet]].sort());
  }
  expect(FLOW_GROUPS.length).toBe(10);
});

test('evidence paths and records cannot leave the run directory', () => {
  for (const path of ['index.json', 'runs/pay-react-1/run.json', 'runs/pay-react-1/test-1-0/step-1.jpg']) expect(EVIDENCE_PATH.test(path)).toBe(true);
  for (const path of ['../index.json', 'runs/../run.json', 'runs/pay-react-1/test/../../x.jpg', 'runs/pay-react-1/test.json', 'index.json?x']) {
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

test('the local server answers only its own page and refuses a gap before anything starts', async () => {
  const root = join(mkdtempSync(join(tmpdir(), 'xln-flows-')), 'flows');
  cleanup.push(() => rmSync(join(root, '..'), { recursive: true }));
  mkdirSync(join(root, 'runs/interrupted-react-1'), { recursive: true });
  writeFileSync(join(root, 'runs/interrupted-react-1/run.json'), '{}');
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
  const order = safeStringify({ orders: [{ flow: 'pay', wallet: 'react' }], watch: false });
  for (const headers of [{}, { 'Sec-Fetch-Site': 'cross-site' }, { ...own, Host: 'qa.example' }]) {
    expect(await request(port, 'POST', '/__qa/run', headers, order)).toStartWith('HTTP/1.1 403');
  }
  const gap = safeStringify({ orders: [{ flow: 'board-replace', wallet: 'svelte' }], watch: false });
  expect(await request(port, 'POST', '/__qa/run', own, gap)).toContain('FLOW_NOT_COVERED:board-replace:svelte');
  expect(await request(port, 'POST', '/__qa/run', own, '{"orders":[{"flow":"../x","wallet":"react"}],"watch":false}')).toContain('FLOW_ORDER_INVALID');
  expect(readFileSync(join(root, 'index.json'), 'utf8')).toBe('{"runs":[]}');
});
