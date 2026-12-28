import { expect, test } from 'bun:test';

// `isBrowser` is read once per process, so the browser side of the loader runs in its own.
const probe = `
  globalThis.window = { location: { origin: 'http://127.0.0.1' } };
  const { loadJurisdictionsAsync } = await import('./core/jurisdiction/adapter/kernel/jurisdiction-loader.ts');
  const { isTransientJAdapterStartupError } = await import('./core/jurisdiction/adapter/kernel/retry.ts');
  const cut = () => new ReadableStream({
    start(stream) { stream.enqueue(new TextEncoder().encode('{"version":')); },
    pull(stream) { stream.error(new Error('socket closed')); },
  });
  const outcomes = [];
  for (const body of [cut(), '{"version":', '{}']) {
    globalThis.fetch = async () => new Response(body, { status: 200 });
    const error = await loadJurisdictionsAsync().then(() => null, reason => reason);
    outcomes.push([error?.message.split(':')[0], isTransientJAdapterStartupError(error)]);
  }
  console.log('OUTCOMES ' + JSON.stringify(outcomes));
`;

test('a cut answer of /api/jurisdictions is an outage, a complete malformed one stays an invalid config', () => {
  const run = Bun.spawnSync({ cmd: [process.execPath, '-e', probe], cwd: `${import.meta.dir}/../../../..`, stdout: 'pipe', stderr: 'pipe' });
  const line = run.stdout.toString().split('\n').find(entry => entry.startsWith('OUTCOMES '));
  if (!line) throw new Error(`TEST_PROBE_FAILED:${run.stderr.toString()}`);
  expect(JSON.parse(line.slice('OUTCOMES '.length))).toEqual([
    ['JURISDICTIONS_BROWSER_FETCH_FAILED', true],
    ['JURISDICTIONS_BROWSER_CONFIG_INVALID', false],
    ['JURISDICTIONS_BROWSER_CONFIG_INVALID', false],
  ]);
});
