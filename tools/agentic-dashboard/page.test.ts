import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = (path: string): string => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const html = read('frontend/static/agentic/index.html');
const script = html.split('<script>')[1]!.split('</script>')[0]!;
// Only the pure part of the page runs here: everything below `const vote` builds or loads the page.
const { healthReading, split } = runInNewContext(script.slice(0, script.indexOf('const vote')) + '\n({ healthReading, split })');

type Release = {
  title: string;
  date: string;
  changes: { text: string; commit: string | null }[];
  votes: { question: string; outcome: string; record: string; seats: { model: string; quote: string }[] }[];
  problems: { text: string; link: string }[];
};
const { releases } = JSON.parse(read('docs/agentic/releases.json')) as { releases: Release[] };

test('the page runs only its own script and style, and network text never becomes markup', () => {
  for (const tag of ['script', 'style']) {
    const bytes = html.split(`<${tag}>`)[1]!.split(`</${tag}>`)[0]!;
    expect(html).toContain(`${tag}-src 'sha256-${createHash('sha256').update(bytes).digest('base64')}'`);
  }
  expect(html).not.toMatch(/innerHTML|insertAdjacentHTML|unsafe-inline/);
});

test('an old, future or incomplete health answer is no answer', () => {
  const now = 1_800_000_000_000;
  const body = { timestamp: now, source: { gitHead: 'a'.repeat(40) }, coreOk: true, systemOk: true, hubs: [{ online: true }] };
  expect(healthReading(body, now)).toMatchObject({ ok: true, hubs: 1 });
  for (const change of [{ coreOk: false }, { systemOk: undefined }, { hubs: [] }, { hubs: [{ online: true }, {}] }])
    expect(healthReading({ ...body, ...change }, now).ok).toBe(false);
  for (const change of [{ timestamp: now - 90_000 }, { timestamp: now + 30_001 }, { source: {} }, { hubs: undefined }])
    expect(healthReading({ ...body, ...change }, now)).toBeNull();
  expect(healthReading(null, now)).toBeNull();
});

test('a release is live only when the running commit contains its record', () => {
  const [first, second] = [{ title: 'new' }, { title: 'old' }];
  expect(split([first, second], [second])).toEqual({ next: [first], shipped: [second] });
  expect(split([first, second], undefined)).toEqual({ next: [first, second], shipped: [] });
});

test('every recorded claim has evidence and every quote is word for word', () => {
  expect(new Set(releases.map(release => release.title)).size).toBe(releases.length);
  for (const release of releases) {
    expect(Number.isNaN(Date.parse(release.date))).toBe(false);
    for (const { commit } of release.changes) if (commit !== null) expect(commit).toMatch(/^[a-f0-9]{40}$/);
    for (const { link } of release.problems) expect(link).toStartWith('https://github.com/xlnfinance/xln/');
    for (const { record, seats } of release.votes) {
      const answers = read(record);
      for (const { model, quote } of seats) {
        const answer = answers.split(`\n## ${model}\n`)[1]?.split('\n## ')[0];
        expect(answer).toContain(quote);
      }
    }
  }
});
