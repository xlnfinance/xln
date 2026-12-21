import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const worker = readFileSync(new URL('../../../frontend/static/push-wake-sw.js', import.meta.url), 'utf8');

for (const root of ['/app', '/ui/', '/ui2/']) {
  test(`only a generic wake may focus an unfinished draft in ${root}`, () => {
    const location = new URL('https://wallet.test/push-wake-sw.js');
    if (root !== '/app') location.searchParams.set('wallet', root);
    const wallet = location.origin + root;
    const draft = { url: wallet.replace(/\/$/, '') + '/pay?draft=1' };
    const other = { url: location.origin + (root === '/ui/' ? '/ui2/' : '/ui/') };
    const choose = runInNewContext(worker + '\nwakeTarget', { URL, self: { location, addEventListener() {} } });
    const tabs = [other, draft];

    expect(choose(tabs).client).toBe(draft);
    expect(choose(tabs, 'https://other.test/').client).toBe(draft);
    expect(choose(tabs, draft.url).client).toBe(draft);
    expect(choose(tabs, root)).toEqual({ client: undefined, href: wallet });
    const home = { url: wallet };
    expect(choose([...tabs, home], root).client).toBe(home);
  });
}
